/**
 * 定时器管理层（TimerManager）
 *
 * 职责单一：只负责「本地倒计时」的调度与生命周期，
 * 不发布 MQTT 指令、不读写页面 data、不做任何渲染。
 *
 * 与状态同步彻底解耦：到点后仅通过 onExpire 回调把「该执行什么动作」交回上层，
 * 由上层（relayController）决定如何发布、如何与单路/批量操作仲裁。
 */

'use strict'

class TimerManager {
  constructor() {
    /**
     * @type {Map<number, {intervalId:any, remaining:number, total:number, action:number}>}
     * key = relayId
     */
    this._timers = new Map()
  }

  /** 该继电器是否有正在进行的定时。 */
  has(relayId) {
    return this._timers.has(relayId)
  }

  /** 读取某个定时器的快照（用于渲染），无则返回 null。 */
  snapshot(relayId) {
    const t = this._timers.get(relayId)
    if (!t) return null
    return { remaining: t.remaining, total: t.total, action: t.action }
  }

  /**
   * 启动一个倒计时。若同一继电器已有定时，会先清除旧的（同一路只保留最新意图）。
   * @param {object} opts
   * @param {number} opts.relayId 继电器编号
   * @param {number} opts.action 到点后要执行的动作（1=开,0=关）
   * @param {number} opts.seconds 倒计时秒数
   * @param {(remaining:number, total:number, action:number)=>void} opts.onTick 每秒回调
   * @param {(relayId:number, action:number)=>void} opts.onExpire 到点回调（上层据此发布指令）
   */
  start({ relayId, action, seconds, onTick, onExpire }) {
    this.clear(relayId)

    const entry = { intervalId: null, remaining: seconds, total: seconds, action }
    this._timers.set(relayId, entry)

    // 立即给一次初始 tick，便于 UI 首帧显示
    onTick && onTick(entry.remaining, entry.total, action)

    entry.intervalId = setInterval(() => {
      entry.remaining -= 1
      if (entry.remaining > 0) {
        onTick && onTick(entry.remaining, entry.total, action)
      } else {
        // 到点：先清理自身，再回调，避免 onExpire 里再操作时状态不一致
        this.clear(relayId)
        onExpire && onExpire(relayId, action)
      }
    }, 1000)
  }

  /** 清除某个继电器的定时器。 */
  clear(relayId) {
    const t = this._timers.get(relayId)
    if (t) {
      clearInterval(t.intervalId)
      this._timers.delete(relayId)
    }
  }

  /** 清除全部定时器。 */
  clearAll() {
    for (const relayId of Array.from(this._timers.keys())) {
      this.clear(relayId)
    }
  }
}

module.exports = { TimerManager }
