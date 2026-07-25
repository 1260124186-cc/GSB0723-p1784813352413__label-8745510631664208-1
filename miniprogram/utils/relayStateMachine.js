/**
 * 继电器状态机 v5 — 每路最新意图模型
 *
 * 最终规则：
 *
 * 1. 每路维护两组状态：
 *    - deviceState/deviceVersion：设备真值（仅设备回包可写）
 *    - desiredState：用户意图（仅用户操作可写）
 *
 * 2. 断线作废所有意图：
 *    - setConnected(false) 清所有 desiredState，保留定时器倒计时
 *    - 断线期间定时到点：只清定时器，不设 desiredState（设备离线旧意图作废）
 *    - 重连后全量上报为准，不自动补发断线前意图
 *
 * 3. 弱网丢包（连接未断）自动重试：
 *    - notifyCommandFailed 在 isConnected=true 时 800ms 后 reconcile 重试
 *
 * 4. 调和（reconcile）驱动指令下发：
 *    - desiredState !== deviceState && 无匹配在途指令 → 发指令
 *    - 在途指令目标 !== desiredState → 作废旧在途，发新指令
 *
 * 5. 旧 seq 回包拦截：deviceVersion 比较，旧包不覆盖
 */

const RELAY_COUNT = 5

function createDefaultRelay(id) {
  return {
    id,
    name: `继电器 ${id}`,
    deviceState: false,
    deviceVersion: -1,
    desiredState: undefined,
    pendingCmdSeq: 0,
    pendingAction: null,
    isOnline: false,
    timerFireAt: 0,
    timerAction: null,
    timerSeconds: 0,
    countdown: 0,
    timerType: null,
    inputSeconds: 30,
    formattedCountdown: '00:00'
  }
}

class RelayStateMachine {
  constructor() {
    this._relays = new Map()
    for (let i = 1; i <= RELAY_COUNT; i++) {
      this._relays.set(i, createDefaultRelay(i))
    }
    this._cmdSeq = 0
    this._isConnected = false
    this._awaitFullSync = true
    this._fullSyncTimer = null
    this._timerHandles = new Map()
    this._countdownHandles = new Map()
    this._listeners = { stateChange: [], outgoingCommand: [] }
  }

  /* ==================== 订阅 ==================== */

  onStateChange(fn) {
    this._listeners.stateChange.push(fn)
    fn(this.getSnapshot())
    return () => {
      this._listeners.stateChange = this._listeners.stateChange.filter(f => f !== fn)
    }
  }

  onOutgoingCommand(fn) {
    const hadListeners = this._listeners.outgoingCommand.length > 0
    this._listeners.outgoingCommand.push(fn)
    if (!hadListeners && this._isConnected && !this._awaitFullSync) {
      this._reconcile()
    }
    return () => {
      this._listeners.outgoingCommand = this._listeners.outgoingCommand.filter(f => f !== fn)
    }
  }

  _emit() {
    const snap = this.getSnapshot()
    for (const fn of this._listeners.stateChange) fn(snap)
  }

  _send(cmd) {
    if (this._listeners.outgoingCommand.length === 0) {
      this._resetPendingForCmd(cmd)
      return false
    }
    for (const fn of this._listeners.outgoingCommand) fn(cmd)
    return true
  }

  _resetPendingForCmd(cmd) {
    const targets = cmd.type === 'single' ? [cmd.relayId]
      : Array.from({ length: RELAY_COUNT }, (_, i) => i + 1)
    for (const id of targets) {
      const r = this._relays.get(id)
      if (r && r.pendingCmdSeq === cmd.seq) {
        r.pendingCmdSeq = 0
        r.pendingAction = null
      }
    }
  }

  /* ==================== 查询 ==================== */

  getRelay(id) { return this._relays.get(id) }
  getAllRelays() { return Array.from(this._relays.values()) }

  getSnapshot() {
    const relays = this.getAllRelays()
    const onlineCount = relays.filter(r => r.isOnline).length
    const activeCount = relays.filter(r => this._isOn(r)).length
    const allOn = relays.every(r => this._isOn(r))
    const allOff = relays.every(r => !this._isOn(r))
    return { relays: relays.map(r => this._viewOf(r)), onlineCount, activeCount, allOn, allOff }
  }

  _isOn(r) {
    if (!this._isConnected) return r.deviceState
    if (r.desiredState !== undefined) return r.desiredState
    return r.deviceState
  }

  _isLoading(r) {
    return r.pendingCmdSeq > 0 && r.desiredState !== undefined
  }

  _viewOf(r) {
    return {
      id: r.id,
      name: r.name,
      isOn: this._isOn(r),
      isOnline: r.isOnline,
      loading: this._isLoading(r),
      loadingAction: r.desiredState === true ? 1 : (r.desiredState === false ? 0 : null),
      timerSeconds: r.timerSeconds,
      countdown: r.countdown,
      timerType: r.timerType,
      inputSeconds: r.inputSeconds,
      formattedCountdown: r.formattedCountdown
    }
  }

  /* ==================== 页面生命周期 ==================== */

  syncForNewView() {
    for (const r of this._relays.values()) {
      r.pendingCmdSeq = 0
      r.pendingAction = null
    }
    this._awaitFullSync = true
    if (this._fullSyncTimer) clearTimeout(this._fullSyncTimer)
    this._fullSyncTimer = setTimeout(() => {
      if (this._awaitFullSync) { this._awaitFullSync = false; this._reconcile() }
    }, 5000)
    this._emit()
  }

  /* ==================== 连接状态 ==================== */

  setConnected(connected) {
    this._isConnected = connected
    if (!connected) {
      this._awaitFullSync = false
      if (this._fullSyncTimer) { clearTimeout(this._fullSyncTimer); this._fullSyncTimer = null }
      for (const r of this._relays.values()) {
        r.isOnline = false
        r.desiredState = undefined
        r.pendingCmdSeq = 0
        r.pendingAction = null
      }
    } else {
      this._awaitFullSync = true
      if (this._fullSyncTimer) clearTimeout(this._fullSyncTimer)
      this._fullSyncTimer = setTimeout(() => {
        if (this._awaitFullSync) { this._awaitFullSync = false; this._reconcile() }
      }, 5000)
      for (const r of this._relays.values()) {
        r.isOnline = true
        r.desiredState = undefined
        r.pendingCmdSeq = 0
        r.pendingAction = null
      }
    }
    this._emit()
  }

  /* ==================== 设备回包 ==================== */

  handleDeviceReport(report) {
    if (!report || typeof report !== 'object') return
    const deviceSeq = typeof report._seq === 'number' ? report._seq : 0
    const isFull = report._full === true

    if (isFull) {
      this._awaitFullSync = false
      if (this._fullSyncTimer) { clearTimeout(this._fullSyncTimer); this._fullSyncTimer = null }
    }

    for (const r of this._relays.values()) {
      const key = `RelaySwitch_${r.id}`
      if (key in report) {
        const reportedOn = report[key] === 1
        const seqOk = isFull ? deviceSeq >= r.deviceVersion : deviceSeq > r.deviceVersion
        if (seqOk) {
          r.deviceVersion = deviceSeq
          r.deviceState = reportedOn
          if (r.pendingCmdSeq > 0 && r.desiredState === reportedOn) {
            r.pendingCmdSeq = 0
            r.pendingAction = null
          }
        }
      }
      if ('Online' in report) r.isOnline = report.Online
    }

    if (!this._awaitFullSync) this._reconcile()
    this._emit()
  }

  /* ==================== 指令回调 ==================== */

  notifyCommandFailed(cmd) {
    let anyPending = false
    for (const r of this._relays.values()) {
      if (r.pendingCmdSeq === cmd.seq) {
        r.pendingCmdSeq = 0
        r.pendingAction = null
        anyPending = true
      }
    }
    if (anyPending && this._isConnected && !this._awaitFullSync) {
      setTimeout(() => { if (this._isConnected && !this._awaitFullSync) this._reconcile() }, 800)
    }
    this._emit()
  }

  /* ==================== 用户操作 ==================== */

  controlImmediate(relayId, action) {
    const r = this._relays.get(relayId)
    if (!r) return { success: false }
    this._cancelRelayTimer(relayId)
    r.desiredState = action === 1
    this._emit()
    this._reconcile()
    return { success: true }
  }

  controlTimed(relayId, action, seconds) {
    const r = this._relays.get(relayId)
    if (!r) return { success: false, reason: 'not_found' }
    if (!seconds || seconds <= 0) return { success: false, reason: 'invalid_seconds' }
    if (seconds > 86400) return { success: false, reason: 'too_long' }
    this._cancelRelayTimer(relayId)

    r.timerSeconds = seconds
    r.countdown = seconds
    r.timerType = action === 1 ? 'on' : 'off'
    r.timerAction = action
    r.formattedCountdown = this._fmt(seconds)
    r.timerFireAt = Date.now() + seconds * 1000

    const h = setTimeout(() => this._onTimerFire(relayId), seconds * 1000)
    this._timerHandles.set(relayId, h)
    this._startCountdown(relayId)
    this._emit()
    return { success: true }
  }

  cancelTimer(relayId) {
    this._cancelRelayTimer(relayId)
    this._emit()
  }

  setInputSeconds(relayId, v) {
    const r = this._relays.get(relayId)
    if (r) { r.inputSeconds = v; this._emit() }
  }

  controlBatch(action) {
    const targetOn = action === 1
    for (let i = 1; i <= RELAY_COUNT; i++) {
      const r = this._relays.get(i)
      this._cancelRelayTimer(i)
      r.desiredState = targetOn
    }
    this._emit()
    this._reconcile()
    return { success: true }
  }

  /* ==================== 调和 ==================== */

  _reconcile() {
    if (this._awaitFullSync) return
    if (!this._isConnected) return

    const needSingle = []
    let needBatchOn = true, needBatchOff = true

    for (let i = 1; i <= RELAY_COUNT; i++) {
      const r = this._relays.get(i)
      if (r.desiredState === undefined) {
        needBatchOn = false
        needBatchOff = false
        continue
      }

      const targetOn = r.desiredState === true
      const stateMatches = r.desiredState === r.deviceState
      const pendingMatches = r.pendingAction === r.desiredState
      const needsNew = !pendingMatches && (!stateMatches || r.pendingCmdSeq > 0)

      if (needsNew) {
        if (r.pendingCmdSeq > 0) {
          r.pendingCmdSeq = 0
          r.pendingAction = null
        }
        needSingle.push({ id: i, action: r.desiredState ? 1 : 0 })
      }
      if (!targetOn) needBatchOn = false
      if (targetOn) needBatchOff = false
    }

    if (needSingle.length === 0) return

    if (needSingle.length === RELAY_COUNT && (needBatchOn || needBatchOff)) {
      const action = needBatchOn ? 1 : 0
      const seq = ++this._cmdSeq
      for (let i = 1; i <= RELAY_COUNT; i++) {
        const r = this._relays.get(i)
        r.pendingCmdSeq = seq
        r.pendingAction = action === 1
      }
      this._send({ type: 'batch', action, seq })
    } else {
      for (const { id, action } of needSingle) {
        const r = this._relays.get(id)
        const seq = ++this._cmdSeq
        r.pendingCmdSeq = seq
        r.pendingAction = action === 1
        this._send({ type: 'single', relayId: id, action, seq })
      }
    }
  }

  /* ==================== 定时 ==================== */

  _onTimerFire(relayId) {
    const r = this._relays.get(relayId)
    if (!r) return
    const action = r.timerAction
    this._cancelRelayTimer(relayId)
    // 断线期间定时到点：不设 desiredState，不执行动作
    // 设备已离线，旧意图不应在重连后自动写回
    if (!this._isConnected) return
    this.controlImmediate(relayId, action)
  }

  _startCountdown(relayId) {
    if (this._countdownHandles.has(relayId)) clearInterval(this._countdownHandles.get(relayId))
    const h = setInterval(() => {
      const r = this._relays.get(relayId)
      if (!r || r.countdown <= 0) { clearInterval(h); this._countdownHandles.delete(relayId); return }
      r.countdown = Math.max(0, r.countdown - 1)
      r.formattedCountdown = this._fmt(r.countdown)
      if (r.countdown === 0) { clearInterval(h); this._countdownHandles.delete(relayId) }
      this._emit()
    }, 1000)
    this._countdownHandles.set(relayId, h)
  }

  _cancelRelayTimer(relayId) {
    const th = this._timerHandles.get(relayId)
    if (th) { clearTimeout(th); this._timerHandles.delete(relayId) }
    const ch = this._countdownHandles.get(relayId)
    if (ch) { clearInterval(ch); this._countdownHandles.delete(relayId) }
    const r = this._relays.get(relayId)
    if (r) {
      r.timerFireAt = 0
      r.timerAction = null
      r.timerSeconds = 0
      r.countdown = 0
      r.timerType = null
      r.formattedCountdown = '00:00'
    }
  }

  _fmt(s) {
    if (s <= 0) return '00:00'
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }

  /* ==================== 销毁 ==================== */

  destroy() {
    if (this._fullSyncTimer) clearTimeout(this._fullSyncTimer)
    for (const h of this._timerHandles.values()) clearTimeout(h)
    for (const h of this._countdownHandles.values()) clearInterval(h)
    this._timerHandles.clear()
    this._countdownHandles.clear()
    this._listeners.stateChange = []
    this._listeners.outgoingCommand = []
  }
}

let _instance = null
function getStateMachine() {
  if (!_instance) _instance = new RelayStateMachine()
  return _instance
}
function resetStateMachine() {
  if (_instance) { _instance.destroy(); _instance = null }
  return getStateMachine()
}

module.exports = { RelayStateMachine, getStateMachine, resetStateMachine, RELAY_COUNT }
