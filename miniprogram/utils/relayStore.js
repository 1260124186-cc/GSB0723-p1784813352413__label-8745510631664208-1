/**
 * 继电器集中式状态机
 *
 * 核心机制：链式 fallback
 *   每个 pending 携带 prevIsOn —— 本次操作失败时回滚到的开关状态。
 *   新操作覆盖未送达的旧 pending 时，继承旧 pending 的 prevIsOn，
 *   形成回滚链：seq=6 fail → 回到 seq=5 的 fallback → seq=5 fail → 回到确认态。
 *   若旧 pending 已 delivered（设备已收到），则以当前 isOn 作为新 baseline。
 *
 * pending 三态：
 *   pending.delivered=false  指令已乐观生效，网络层未确认
 *   pending.delivered=true   网络层确认送达，等设备状态回报
 *   pending=null             设备已确认，或已回滚
 *
 * seq vs lastConfirmedSeq：
 *   seq               本 relay 已分发的最高指令 seq（版本号）
 *   lastConfirmedSeq  已被设备回报确认的最高 seq。stale 判定用此值而非 seq，
 *                     因为高 seq 操作覆盖低 seq pending 后若自身失败回滚，
 *                     仍在途的低 seq 回报只要 seq >= lastConfirmedSeq 就说明
 *                     它代表设备真实状态，必须接受。
 *
 * 操作历史：
 *   _history 记录每路继电器的 dispatch/delivered/fail/confirm/sync 事件，
 *   跨页面、跨轮次保留，最大 200 条，供页面展示和回归校验。
 */

const RELAY_COUNT = 5
const MAX_HISTORY = 200

function createInitialRelay(id) {
  return {
    id,
    name: `继电器 ${id}`,
    isOn: false,
    isOnline: false,
    seq: 0,
    lastConfirmedSeq: 0,
    pending: null
  }
}

class RelayStore {
  constructor() {
    this._relays = new Map()
    for (let i = 1; i <= RELAY_COUNT; i++) {
      this._relays.set(i, createInitialRelay(i))
    }
    this._connectionState = 'disconnected'
    this._listeners = new Set()
    this._globalSeq = 0
    this._history = []
    this._historyListeners = new Set()
    this.onDispatch = null
  }

  _nextSeq() {
    this._globalSeq += 1
    return this._globalSeq
  }

  _addHistory(entry) {
    entry.t = Date.now()
    this._history.push(entry)
    if (this._history.length > MAX_HISTORY) this._history.shift()
    this._historyListeners.forEach(fn => {
      try { fn([...this._history]) } catch (e) {}
    })
  }

  getHistory() { return [...this._history] }

  subscribeHistory(listener) {
    this._historyListeners.add(listener)
    listener([...this._history])
    return () => { this._historyListeners.delete(listener) }
  }

  clearHistory() {
    this._history = []
    this._historyListeners.forEach(fn => fn([]))
  }

  getSnapshot() {
    return {
      connectionState: this._connectionState,
      relays: Array.from(this._relays.values()).map(r => ({
        ...r,
        pending: r.pending ? { ...r.pending } : null
      }))
    }
  }

  getRelay(id) {
    const r = this._relays.get(id)
    if (!r) return null
    return { ...r, pending: r.pending ? { ...r.pending } : null }
  }

  subscribe(listener) {
    this._listeners.add(listener)
    listener(this.getSnapshot())
    return () => { this._listeners.delete(listener) }
  }

  _emit() {
    const snapshot = this.getSnapshot()
    this._listeners.forEach(fn => {
      try { fn(snapshot) } catch (e) { console.error('[RelayStore]', e) }
    })
  }

  setConnectionState(state) {
    if (this._connectionState === state) return
    const prev = this._connectionState
    this._connectionState = state
    if (state === 'disconnected') {
      this._relays.forEach(r => {
        r.isOnline = false
        if (r.pending) r.pending.delivered = false
      })
    }
    this._addHistory({ type: 'connection', from: prev, to: state })
    this._emit()
  }

  /**
   * 设备上报状态。
   * seq>0: 某次指令的设备回报，精确匹配 pending.seq
   * seq=0: 自发全量上报（重连/主动同步），只在无未送达 pending 时生效
   */
  applyDeviceReport(report) {
    const { seq, relays: relayUpdates, online } = report
    let changed = false
    const affected = []

    if (typeof online === 'boolean') {
      this._relays.forEach(r => {
        if (r.isOnline !== online) { r.isOnline = online; changed = true }
      })
    }

    if (relayUpdates) {
      Object.keys(relayUpdates).forEach(id => {
        const numId = Number(id)
        const relay = this._relays.get(numId)
        if (!relay) return

        const incomingIsOn = relayUpdates[numId].isOn

        if (seq && seq < relay.lastConfirmedSeq) {
          this._addHistory({ type: 'stale-discard', relay: numId, incomingSeq: seq, confirmedSeq: relay.lastConfirmedSeq })
          return
        }

        if (!seq && relay.pending && !relay.pending.delivered) {
          this._addHistory({ type: 'sync-hold', relay: numId, pendingSeq: relay.pending.seq })
          return
        }

        if (relay.isOn !== incomingIsOn) {
          relay.isOn = incomingIsOn
          changed = true
        }

        if (seq && seq >= relay.seq) {
          relay.seq = seq
        }

        if (seq && seq > relay.lastConfirmedSeq) {
          relay.lastConfirmedSeq = seq
        }

        if (relay.pending) {
          let clear = false
          if (seq && relay.pending.seq === seq) clear = true
          else if (!seq && relay.pending.delivered) clear = true
          else if (incomingIsOn === relay.pending.action) clear = true

          if (clear) {
            this._addHistory({ type: 'confirm', relay: numId, seq: relay.pending.seq, isOn: relay.isOn })
            relay.pending = null
            changed = true
          }
        } else if (seq === 0) {
          this._addHistory({ type: 'sync', relay: numId, isOn: relay.isOn })
        }

        affected.push(numId)
      })
    }

    if (changed) this._emit()
  }

  /**
   * 分发控制指令（乐观更新 + 链式 fallback）
   */
  dispatchControl(target, action, source) {
    const seq = this._nextSeq()
    const targets = target === 'all'
      ? Array.from({ length: RELAY_COUNT }, (_, i) => i + 1)
      : [Number(target)]

    targets.forEach(id => {
      const relay = this._relays.get(id)
      if (!relay) return

      let prevIsOn = relay.isOn
      if (relay.pending && !relay.pending.delivered) {
        prevIsOn = relay.pending.prevIsOn
      }

      relay.isOn = action === 1
      relay.seq = seq
      relay.pending = { action, seq, source, delivered: false, prevIsOn }
    })

    this._addHistory({ type: 'dispatch', seq, targets: [...targets], action, source })
    this._emit()
    try { this.onDispatch?.({ seq, targets: [...targets], action, source }) } catch (e) {}
    return { seq, targets, action, source }
  }

  markDelivered(seq) {
    let changed = false
    const relays = []
    this._relays.forEach(r => {
      if (r.pending && r.pending.seq === seq) {
        r.pending.delivered = true
        relays.push(r.id)
        changed = true
      }
    })
    if (changed) {
      this._addHistory({ type: 'delivered', seq, relays })
      this._emit()
    }
  }

  /**
   * 指令失败：用 pending 自带的 prevIsOn 回滚，不需要外部传入 fallback。
   *
   * 关键保护：回滚前检查 isOn 是否仍等于乐观目标值。
   * 如果 pending 存活期间有在途低 seq 设备回报到达并修改了 isOn，
   * 说明设备真实状态已非乐观值，此时不强行回滚到 prevIsOn，
   * 否则会用旧基线覆盖设备真实状态。
   */
  failControl(seq) {
    let changed = false
    const relays = []
    this._relays.forEach(r => {
      if (r.pending && r.pending.seq === seq) {
        const fallback = r.pending.prevIsOn
        const optimisticTarget = r.pending.action === 1
        relays.push({ id: r.id, rolledBackTo: fallback })
        r.pending = null
        if (r.isOn === optimisticTarget && r.isOn !== fallback) {
          r.isOn = fallback
        }
        changed = true
      }
    })
    if (changed) {
      this._addHistory({ type: 'fail', seq, relays })
      this._emit()
    }
  }

  hasUndeliveredPending() {
    let result = false
    this._relays.forEach(r => {
      if (r.pending && !r.pending.delivered) result = true
    })
    return result
  }
}

const relayStore = new RelayStore()
module.exports = { relayStore, RELAY_COUNT }
