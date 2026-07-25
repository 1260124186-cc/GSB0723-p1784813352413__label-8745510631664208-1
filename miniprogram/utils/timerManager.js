/**
 * 定时器管理器
 *
 * 职责：
 * 1. 管理每路继电器的倒计时生命周期（start/cancel/fire/retry）
 * 2. 倒计时到点时校验：若当前状态已是目标状态则跳过，否则触发
 * 3. 弱网/离线时到点不丢指令——进入 pending 状态，乐观更新已生效
 * 4. 不在 Promise.then() 里判成功，只标记 delivered；真正完成由
 *    store 的设备状态回报驱动（监听 pending 被清除）
 * 5. 连接恢复后自动补发 pending 指令，用同一 seq 重发
 * 6. cancel 一个 pending 定时器时回滚乐观更新
 *
 * 与 relayStore 的协作：
 *   - 到点 → dispatchControl（乐观更新，pending.delivered=false）
 *   - publish resolve → markDelivered（pending.delivered=true）
 *   - 设备报告到达 → store 清 pending → timerManager 监听后 complete
 *   - publish reject → 保持 pending.delivered=false，重试循环补发
 *   - cancel → failControl 回滚
 */

const MAX_RETRY_INTERVAL = 800

class TimerManager {
  constructor() {
    this._timers = new Map()
    this._listeners = new Set()
    this._store = null
    this._mqtt = null
    this._retryTimer = null
    this._unsubscribeStore = null
    this.onFire = null
    this.onSkip = null
  }

  init(store, mqttService) {
    this._store = store
    this._mqtt = mqttService

    this._unsubscribeStore = store.subscribe(snapshot => {
      this._onStoreChange(snapshot)
    })
  }

  destroy() {
    if (this._unsubscribeStore) {
      this._unsubscribeStore()
      this._unsubscribeStore = null
    }
    this._timers.forEach(t => this._teardownTimer(t))
    this._timers.clear()
    this._clearRetryTimer()
  }

  getAllTimers() {
    const result = {}
    this._timers.forEach((t, id) => {
      result[id] = { ...t }
    })
    return result
  }

  getTimer(relayId) {
    const t = this._timers.get(relayId)
    return t ? { ...t } : null
  }

  subscribe(listener) {
    this._listeners.add(listener)
    listener(this.getAllTimers())
    return () => this._listeners.delete(listener)
  }

  _emit() {
    const snapshot = this.getAllTimers()
    this._listeners.forEach(fn => {
      try { fn(snapshot) } catch (e) { console.error('[TimerManager] listener error:', e) }
    })
  }

  start(relayId, action, seconds, opts) {
    this._teardownTimer(this._timers.get(relayId))

    const timer = {
      relayId,
      action,
      totalSeconds: seconds,
      remaining: seconds,
      status: 'running',
      seq: null,
      intervalId: null,
      retryCount: 0,
      willFail: !!(opts && opts.willFail)
    }

    timer.intervalId = setInterval(() => {
      this._tick(relayId)
    }, 1000)

    this._timers.set(relayId, timer)
    this._emit()
  }

  cancel(relayId) {
    const timer = this._timers.get(relayId)
    if (!timer) return

    if (timer.status === 'pending' && timer.seq != null) {
      this._store.failControl(timer.seq)
    }

    this._teardownTimer(timer)
    this._timers.delete(relayId)
    this._checkRetryLoop()
    this._emit()
  }

  cancelAll() {
    this._timers.forEach(timer => {
      if (timer.status === 'pending' && timer.seq != null) {
        this._store.failControl(timer.seq)
      }
      this._teardownTimer(timer)
    })
    this._timers.clear()
    this._clearRetryTimer()
    this._emit()
  }

  _teardownTimer(timer) {
    if (!timer) return
    if (timer.intervalId) {
      clearInterval(timer.intervalId)
      timer.intervalId = null
    }
  }

  _tick(relayId) {
    const timer = this._timers.get(relayId)
    if (!timer || timer.status !== 'running') return

    timer.remaining -= 1

    if (timer.remaining <= 0) {
      this._teardownTimer(timer)
      timer.remaining = 0
      this._fire(timer)
    }

    this._emit()
  }

  _fire(timer) {
    const { relayId, action } = timer

    if (!this._store) {
      this._complete(timer)
      return
    }

    const relay = this._store.getRelay(relayId)

    if (!relay) {
      this._complete(timer)
      return
    }

    if (relay.isOn === (action === 1) && !relay.pending) {
      console.log(`[TimerManager] relay=${relayId} 已处于目标状态，跳过触发`)
      try { this.onSkip?.(timer) } catch (e) {}
      this._complete(timer)
      return
    }

    timer.status = 'pending'

    const result = this._store.dispatchControl(relayId, action, 'timer')
    timer.seq = result.seq

    if (timer.willFail) {
      try { this.onFire?.(timer) } catch (e) {}
    }

    this._sendTimerCommand(timer)
  }

  /**
   * 发送定时指令。
   * - resolve: 只标记 delivered=true，不 complete——等设备报告回来
   * - reject:  delivered 保持 false，重试循环补发
   */
  _sendTimerCommand(timer) {
    const { relayId, action, seq } = timer

    const snapshot = this._store.getSnapshot()
    if (snapshot.connectionState !== 'connected') {
      console.log(`[TimerManager] relay=${relayId} seq=${seq} 未连接，等待重连后补发`)
      this._checkRetryLoop()
      this._emit()
      return
    }

    this._mqtt.publishControl(seq, relayId, action)
      .then(() => {
        const current = this._timers.get(relayId)
        if (!current || current.seq !== seq) return
        this._store.markDelivered(seq)
        console.log(`[TimerManager] relay=${relayId} seq=${seq} 已送达，等待设备确认`)
      })
      .catch(err => {
        const current = this._timers.get(relayId)
        if (!current || current.seq !== seq) return

        console.warn(`[TimerManager] relay=${relayId} seq=${seq} 发送失败: ${err.message}，等待重试`)
        timer.retryCount += 1
        this._checkRetryLoop()
        this._emit()
      })
  }

  /**
   * 监听 store 变化：当 pending 定时器对应的 store pending 被设备报告清除时，
   * 说明设备已确认执行，complete 该定时器。
   */
  _onStoreChange(snapshot) {
    this._timers.forEach((timer, relayId) => {
      if (timer.status !== 'pending' || timer.seq == null) return

      const relay = snapshot.relays.find(r => r.id === relayId)
      if (!relay) return

      if (!relay.pending && relay.isOn === (timer.action === 1)) {
        this._complete(timer)
      }
    })
  }

  _checkRetryLoop() {
    let hasPending = false
    this._timers.forEach(t => {
      if (t.status === 'pending') hasPending = true
    })

    if (hasPending && !this._retryTimer) {
      this._retryTimer = setInterval(() => this._retryPending(), MAX_RETRY_INTERVAL)
    } else if (!hasPending) {
      this._clearRetryTimer()
    }
  }

  _clearRetryTimer() {
    if (this._retryTimer) {
      clearInterval(this._retryTimer)
      this._retryTimer = null
    }
  }

  _retryPending() {
    const snapshot = this._store.getSnapshot()
    if (snapshot.connectionState !== 'connected') return

    this._timers.forEach(timer => {
      if (timer.status !== 'pending' || timer.seq == null) return

      const relay = this._store.getRelay(timer.relayId)

      if (relay && !relay.pending && relay.isOn === (timer.action === 1)) {
        this._complete(timer)
        return
      }

      if (relay && relay.pending && relay.pending.seq === timer.seq && relay.pending.delivered) {
        return
      }

      this._sendTimerCommand(timer)
    })
  }

  _complete(timer) {
    this._teardownTimer(timer)
    this._timers.delete(timer.relayId)
    this._checkRetryLoop()
    this._emit()
  }
}

const timerManager = new TimerManager()
module.exports = { timerManager, TimerManager }
