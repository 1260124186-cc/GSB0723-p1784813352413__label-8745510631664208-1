/**
 * 继电器控制协调层（RelayController）
 *
 * 把三件事编排到一起，但彼此边界清晰：
 * - RelayStateMachine：权威状态 + 序号仲裁（谁说了算）
 * - TimerManager：本地倒计时（什么时候触发）
 * - mqttService：真正的指令下发与状态上报（怎么发/收）
 *
 * 本层不含任何渲染或 wx API：只通过 onChange 回调把「最新视图模型」交给页面，
 * 通过 onNotify 回调把用户提示交给页面。页面只管把它们渲染出来。
 *
 * 解决的核心问题：
 * - Bug1 定时到点指令在弱网下失败且无重试 → 指令带重试；仍失败则进入待发队列，
 *   连接恢复后自动补发，保证「倒计时结束后真实状态最终会切过去」。
 * - Bug3 定时/批量/单路互相覆盖 → 任何单路或批量操作都会取消受影响继电器的
 *   待执行定时与待发指令（新意图作废旧意图），过期定时不再回来覆盖当前状态。
 */

'use strict'

const { RelayStateMachine } = require('./relayStateMachine')
const { TimerManager } = require('./timerManager')

const DEFAULT_MAX_RETRY = 2 // 首次 + 2 次重试 = 最多 3 次尝试

class RelayController {
  /**
   * @param {object} opts
   * @param {object} opts.mqtt mqttService 单例
   * @param {(vm:object)=>void} [opts.onChange] 视图模型变更回调
   * @param {(msg:{level:string,text:string})=>void} [opts.onNotify] 用户提示回调
   * @param {number} [opts.maxRetry] 单条指令最大重试次数
   */
  constructor({ mqtt, onChange, onNotify, maxRetry = DEFAULT_MAX_RETRY }) {
    this.mqtt = mqtt
    this.onChange = onChange || (() => {})
    this.onNotify = onNotify || (() => {})
    this.maxRetry = maxRetry

    this.sm = new RelayStateMachine()
    this.timers = new TimerManager()
    this.connected = false

    /**
     * @type {Map<number, number>} 待发指令队列：relayId -> action。
     * 弱网/离线导致发送失败的指令暂存于此，连接恢复后按「最新意图」补发。
     */
    this._pending = new Map()

    this._wireMqtt()
  }

  // ---- MQTT 回调接线 -----------------------------------------------------
  _wireMqtt() {
    this.mqtt.onConnectionChange = (connected) => {
      this.connected = connected
      this.sm.setOnline(connected)
      if (!connected) {
        this.onNotify({ level: 'warn', text: '设备连接已断开' })
      } else {
        // 连接建立/恢复：进入「等待权威快照」态，并补发弱网期间攒下的指令。
        // 在快照到达前，视图模型的 synced=false，页面据此显示「同步中」而非假状态。
        this.sm.beginSync()
        this._flushPending()
      }
      this._emit()
    }

    this.mqtt.onStatusChange = (report) => {
      // 交给状态机做序号仲裁：旧消息会被丢弃，不会把新状态写回
      const accepted = this.sm.applyReport(report)
      if (accepted) this._emit()
    }

    this.mqtt.onError = (msg) => {
      this.onNotify({ level: 'error', text: `连接错误: ${msg}` })
    }
  }

  async connect() {
    await this.mqtt.connect()
  }

  destroy() {
    this.timers.clearAll()
    this._pending.clear()
    this.mqtt.disconnect()
  }

  // ---- 对外操作 ----------------------------------------------------------

  /**
   * 单路即时控制。
   * 会作废该路的待执行定时与待发指令（新意图覆盖旧意图 → 修复 Bug3）。
   */
  async controlRelay(relayId, action) {
    this.timers.clear(relayId)
    this._pending.delete(relayId)
    this._emit()

    if (!this.connected) {
      this.onNotify({ level: 'warn', text: '设备未连接' })
      return false
    }
    return this._deliver(relayId, action, {
      okText: `继电器 ${relayId} 已${action === 1 ? '开启' : '关闭'}`
    })
  }

  /**
   * 批量控制。会作废所有路的定时与待发指令（修复 Bug3 的批量场景）。
   */
  async batchControl(action) {
    this.timers.clearAll()
    this._pending.clear()
    this._emit()

    if (!this.connected) {
      this.onNotify({ level: 'warn', text: '设备未连接' })
      return false
    }

    const ok = await this._retry(() => this.mqtt.publishBatchControl(action))
    if (ok) {
      this.onNotify({ level: 'success', text: `全部继电器已${action === 1 ? '开启' : '关闭'}` })
      return true
    }
    // 批量失败：拆成逐路待发指令，等连接恢复后补发
    for (let id = 1; id <= this.sm.count; id++) this._pending.set(id, action)
    this.onNotify({ level: 'error', text: '批量操作失败，将在恢复后重试' })
    this._emit()
    return false
  }

  /**
   * 启动定时（本地倒计时，到点后再下发指令）。
   * 新的定时意图会覆盖该路旧的定时与待发指令。
   * @returns {string|null} 校验失败时返回错误文案，成功返回 null
   */
  startTimer(relayId, action, seconds) {
    if (!this.connected) return '设备未连接'
    if (!seconds || seconds <= 0) return '请输入有效的定时时长'
    if (seconds > 86400) return '定时时长不能超过24小时'

    this._pending.delete(relayId)

    this.timers.start({
      relayId,
      action,
      seconds,
      onTick: () => this._emit(),
      onExpire: (rid, act) => this._onTimerExpire(rid, act)
    })
    this._emit()
    return null
  }

  /** 取消某路定时。 */
  cancelTimer(relayId) {
    this.timers.clear(relayId)
    this._emit()
  }

  // ---- 内部 --------------------------------------------------------------

  /**
   * 定时到点：下发指令。带重试；仍失败则进入待发队列，
   * 保证「倒计时结束后真实状态最终会切过去」（修复 Bug1）。
   */
  async _onTimerExpire(relayId, action) {
    this._emit() // 倒计时已清零，先刷新 UI
    if (!this.connected) {
      this._pending.set(relayId, action)
      this.onNotify({ level: 'warn', text: `继电器 ${relayId} 定时指令待网络恢复后执行` })
      return
    }
    await this._deliver(relayId, action, {
      okText: `继电器 ${relayId} 定时${action === 1 ? '开启' : '关闭'}已执行`,
      queueOnFail: true
    })
  }

  /**
   * 下发单路指令：重试 → 成功提示 / 失败按需入队。
   */
  async _deliver(relayId, action, { okText, queueOnFail = true } = {}) {
    const ok = await this._retry(() => this.mqtt.publishControl(relayId, action))
    if (ok) {
      if (okText) this.onNotify({ level: 'success', text: okText })
      return true
    }
    if (queueOnFail) {
      this._pending.set(relayId, action)
      this.onNotify({ level: 'error', text: `继电器 ${relayId} 操作失败，将在恢复后重试` })
      this._emit()
    } else {
      this.onNotify({ level: 'error', text: `继电器 ${relayId} 操作失败` })
    }
    return false
  }

  /** 通用重试：最多 maxRetry+1 次尝试。 */
  async _retry(fn) {
    let attempt = 0
    while (attempt <= this.maxRetry) {
      try {
        await fn()
        return true
      } catch (e) {
        attempt++
      }
    }
    return false
  }

  /**
   * 连接恢复后补发待发指令。补发前先快照并清空队列，
   * 若补发再次失败会重新入队，避免边补发边被自身修改。
   */
  async _flushPending() {
    if (this._pending.size === 0) return
    const items = Array.from(this._pending.entries())
    this._pending.clear()
    for (const [relayId, action] of items) {
      if (!this.connected) { this._pending.set(relayId, action); continue }
      const ok = await this._retry(() => this.mqtt.publishControl(relayId, action))
      if (!ok) this._pending.set(relayId, action)
    }
    this._emit()
  }

  // ---- 视图模型 ----------------------------------------------------------

  /** 组装渲染层需要的纯数据视图模型。 */
  getViewModel() {
    const snap = this.sm.snapshot()
    // 是否已拿到设备权威快照。未同步时页面不应渲染继电器的开关真伪。
    const synced = snap.hydrated
    const relays = snap.relays.map(r => {
      const t = this.timers.snapshot(r.id)
      const countdown = t ? t.remaining : 0
      const total = t ? t.total : 0
      return {
        id: r.id,
        isOn: r.isOn,
        isOnline: snap.online,
        countdown,
        timerSeconds: total,
        timerType: t ? (t.action === 1 ? 'on' : 'off') : null,
        formattedCountdown: formatCountdown(countdown)
      }
    })
    return {
      isConnected: this.connected,
      online: snap.online,
      // 首屏门控：synced=false 表示「尚未拿到设备权威快照」，
      // awaitingSnapshot=true 表示「已连接但首包未到」，页面据此显示同步中。
      synced,
      awaitingSnapshot: snap.awaitingSnapshot,
      relays,
      onlineCount: relays.filter(r => r.isOnline).length,
      activeCount: relays.filter(r => r.isOn).length,
      allOn: synced && relays.every(r => r.isOn),
      allOff: !synced || relays.every(r => !r.isOn)
    }
  }

  _emit() {
    this.onChange(this.getViewModel())
  }
}

/** 秒 → MM:SS。 */
function formatCountdown(seconds) {
  if (!seconds || seconds <= 0) return '00:00'
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

module.exports = { RelayController, formatCountdown }
