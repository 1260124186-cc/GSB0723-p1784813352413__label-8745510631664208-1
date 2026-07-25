/**
 * 继电器状态机（RelayStateMachine）
 *
 * 唯一职责：维护 5 路继电器「权威状态」的唯一真相源，并对状态来源做仲裁。
 * 不做任何渲染、不启动定时器、不直接调用 MQTT。
 *
 * 解决的核心问题：
 * - 乱序 / 重放的状态上报会把新状态写回旧值（Bug2）。
 *   对策：每条来自设备的上报都带单调递增的 seq，本机只接受 seq 更大的上报；
 *         对更旧或相等的 seq 一律丢弃。
 * - 本地「乐观更新」与设备回执之间的先后关系：本地下发指令后可先乐观置位，
 *   设备回执（更大 seq）到达时再对齐，旧回执则被丢弃。
 * - 重进页面 / 弱网首屏：在拿到设备「权威快照」前，本机没有可信状态，
 *   绝不能把默认全关或旧上报当成真相渲染出去（首屏假状态）。
 *   对策：hydrated 表示「是否已经拿到过权威快照」；未 hydrated 前只接受
 *   带 isSnapshot 标记的快照，其余增量上报一律丢弃（可能是上个会话的残留）。
 */

'use strict'

const RELAY_COUNT = 5

class RelayStateMachine {
  constructor(count = RELAY_COUNT) {
    this.count = count
    /** @type {boolean} 整体在线状态 */
    this.online = false
    /**
     * @type {Map<number, {isOn:boolean}>} 每路继电器权威状态
     */
    this._relays = new Map()
    for (let id = 1; id <= count; id++) {
      this._relays.set(id, { isOn: false })
    }
    /**
     * @type {number} 已接受的最新上报序号。
     * 只接受严格大于它的设备上报，从而丢弃乱序/重放的旧消息。
     */
    this._lastSeq = 0
    /**
     * @type {boolean} 是否已拿到过设备权威快照。
     * false 时本机状态不可信，渲染层应显示「同步中」而非默认全关。
     */
    this.hydrated = false
    /**
     * @type {boolean} 是否正在等待一份新的权威快照（刚连接/重连后置真）。
     * 用于表达「首包未到」这一中间态，供渲染层提示。
     */
    this.awaitingSnapshot = false
  }

  /**
   * 开始一次同步：标记正在等待权威快照。
   * 在（重）连接建立、请求设备状态后调用。不清除已有的 hydrated 状态，
   * 避免短暂重连时把已知状态整屏抹掉造成闪烁。
   */
  beginSync() {
    this.awaitingSnapshot = true
  }

  /** 读取某路继电器的开关状态。 */
  isOn(relayId) {
    const r = this._relays.get(relayId)
    return r ? r.isOn : false
  }

  /** 导出全部状态快照（供渲染层使用，纯数据）。 */
  snapshot() {
    const relays = []
    for (let id = 1; id <= this.count; id++) {
      relays.push({ id, isOn: this._relays.get(id).isOn })
    }
    return {
      online: this.online,
      relays,
      hydrated: this.hydrated,
      awaitingSnapshot: this.awaitingSnapshot
    }
  }

  /**
   * 本地乐观更新：下发单路指令后立即置位，让 UI 即时响应。
   * 不改变 _lastSeq —— 设备后续回执（更大 seq）仍会覆盖它。
   * @param {number} relayId
   * @param {number} action 1=开,0=关
   */
  applyLocal(relayId, action) {
    const r = this._relays.get(relayId)
    if (r) r.isOn = action === 1
  }

  /** 批量本地乐观更新。 */
  applyLocalBatch(action) {
    for (let id = 1; id <= this.count; id++) {
      this._relays.get(id).isOn = action === 1
    }
  }

  /**
   * 应用一条来自设备的状态上报，带序号仲裁 + 首屏快照门控。
   * @param {object} report 形如 { RelaySwitch_1:1, ..., Online:true, seq:N, isSnapshot:bool }
   * @returns {boolean} 是否被接受（true=已更新，false=作为旧/不可信消息丢弃）
   */
  applyReport(report) {
    if (!report) return false

    const isSnapshot = report.isSnapshot === true

    // 首屏门控：还没拿到过权威快照时，只认「快照」这一种上报。
    // 其余增量上报（可能是上个会话残留 / 弱网晚到的旧包）一律丢弃，
    // 避免在权威数据到达前把假状态渲染出去。
    if (!this.hydrated && !isSnapshot) {
      return false
    }

    // 无 seq 的上报视为「无法排序」，为安全起见按最新处理（真实环境应始终带版本）。
    const seq = typeof report.seq === 'number' ? report.seq : null
    if (seq !== null) {
      if (seq <= this._lastSeq) {
        // 乱序 / 重放的旧消息：直接丢弃，绝不回写。
        return false
      }
      this._lastSeq = seq
    }

    for (let id = 1; id <= this.count; id++) {
      const key = `RelaySwitch_${id}`
      if (key in report) {
        this._relays.get(id).isOn = report[key] === 1
      }
    }
    if ('Online' in report) {
      this.online = !!report.Online
    }

    // 收到权威快照即完成 hydrate，并结束「等待首包」状态。
    if (isSnapshot) {
      this.hydrated = true
      this.awaitingSnapshot = false
    }
    return true
  }

  /** 设置整体在线/离线（连接状态变化时使用）。 */
  setOnline(online) {
    this.online = !!online
  }
}

module.exports = { RelayStateMachine, RELAY_COUNT }
