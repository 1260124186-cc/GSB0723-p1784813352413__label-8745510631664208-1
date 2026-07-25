/**
 * 测试脚手架：在纯 Node 环境下模拟微信小程序运行时。
 *
 * 目标：让 relay.js（Page 逻辑）与 mqttService.js（MQTT 模拟链路）可以在
 * 没有微信开发者工具的情况下被加载、驱动，并对弱网/乱序/竞态问题做「确定性」复现。
 *
 * 关键能力：
 * 1. 虚拟时钟（VirtualClock）：接管 setTimeout/setInterval/clearXxx/Date.now，
 *    时间只在 clock.tick() 时推进，从而让「网络延迟 + 倒计时」完全可控、可重放。
 * 2. 可播种随机数（seedRandom）：接管 Math.random，让 mqttService 里的
 *    「随机延迟 / 随机失败率」变成确定行为，便于稳定复现弱网丢包。
 * 3. wx / Page 垫片：提供 relay.js 依赖的最小 wx API 与 Page 注册器。
 *
 * 用法见 tests/relay.reproduce.test.js。
 */

'use strict'

// ---------------------------------------------------------------------------
// 虚拟时钟
// ---------------------------------------------------------------------------
class VirtualClock {
  constructor() {
    this.now = 0
    this._seq = 0
    /** @type {Map<number, {cb:Function, time:number, interval:number|null}>} */
    this._timers = new Map()
  }

  setTimeout(cb, delay = 0) {
    const id = ++this._seq
    this._timers.set(id, { cb, time: this.now + delay, interval: null })
    return id
  }

  setInterval(cb, delay = 0) {
    const id = ++this._seq
    this._timers.set(id, { cb, time: this.now + delay, interval: delay })
    return id
  }

  clearTimeout(id) {
    this._timers.delete(id)
  }

  clearInterval(id) {
    this._timers.delete(id)
  }

  /**
   * 推进虚拟时间 ms 毫秒，按到期顺序触发回调（含 setInterval 的重复触发）。
   * 会正确处理回调内部再注册的定时器。
   */
  tick(ms) {
    const target = this.now + ms
    // 循环处理直到没有在目标时间之前到期的定时器
    while (true) {
      let next = null
      for (const [id, t] of this._timers) {
        if (t.time <= target && (next === null || t.time < next.time || (t.time === next.time && id < next.id))) {
          next = { id, time: t.time, timer: t }
        }
      }
      if (!next) break
      this.now = next.time
      const timer = next.timer
      if (timer.interval === null) {
        this._timers.delete(next.id)
      } else {
        timer.time = this.now + timer.interval
      }
      timer.cb()
    }
    this.now = target
  }

  /** 反复推进直到没有到期定时器或达到上限，用于「跑完所有异步」。 */
  async drain(maxMs = 60000, step = 100) {
    let elapsed = 0
    while (elapsed < maxMs) {
      // 先让已 resolve 的 Promise 微任务跑完
      await flushMicrotasks()
      if (this._timers.size === 0) break
      this.tick(step)
      elapsed += step
    }
    await flushMicrotasks()
  }
}

/** 清空微任务队列（等待所有已就绪的 Promise 回调执行）。 */
function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve))
}

// ---------------------------------------------------------------------------
// 可播种随机数（线性同余，够用即可）
// ---------------------------------------------------------------------------
function makeSeededRandom(seed = 1) {
  let state = seed >>> 0
  return function random() {
    // xorshift32
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0xffffffff
  }
}

// ---------------------------------------------------------------------------
// wx 垫片
// ---------------------------------------------------------------------------
function makeWx() {
  const toasts = []
  return {
    _toasts: toasts,
    showToast(opts) { toasts.push({ type: 'toast', ...opts }) },
    showModal(opts) { toasts.push({ type: 'modal', ...opts }); return Promise.resolve() },
    hideToast() {},
    // 真实对接分支里可能用到的 socket API，模拟模式下用不到，留空实现
    connectSocket() {}, onSocketOpen() {}, onSocketMessage() {},
    onSocketClose() {}, onSocketError() {}, sendSocketMessage() {}, closeSocket() {}
  }
}

// ---------------------------------------------------------------------------
// Page 垫片：返回一个「页面实例」，setData 做浅路径写入
// ---------------------------------------------------------------------------
function makePageEnv() {
  let instance = null
  function Page(options) {
    instance = Object.assign({}, options)
    instance.setData = function (patch) {
      for (const key of Object.keys(patch)) {
        assignByPath(instance.data, key, patch[key])
      }
    }
    return instance
  }
  return { Page, getInstance: () => instance }
}

/** 支持 setData 的 'relays[2].isOn' 这种路径写入。 */
function assignByPath(root, path, value) {
  const tokens = []
  path.replace(/[^.[\]]+/g, m => tokens.push(m))
  let obj = root
  for (let i = 0; i < tokens.length - 1; i++) {
    obj = obj[tokens[i]]
  }
  obj[tokens[tokens.length - 1]] = value
}

module.exports = {
  VirtualClock,
  makeSeededRandom,
  makeWx,
  makePageEnv,
  flushMicrotasks,
  loadModuleFromSource
}

/**
 * 用给定的全局环境把一段模块源码作为 CommonJS 模块求值。
 * 用于加载「历史基线（含 BUG）」的源码字符串（来自 git show），
 * 从而在文件已被修复后仍能稳定复现旧问题。
 * @param {string} source 模块源码
 * @param {object} sandbox 注入到模块作用域的全局（wx/Page/setTimeout...）
 * @param {(request:string)=>any} requireFn 该模块内部 require 的解析函数
 * @returns {any} module.exports
 */
function loadModuleFromSource(source, sandbox, requireFn) {
  const module = { exports: {} }
  const params = ['module', 'exports', 'require', ...Object.keys(sandbox)]
  const args = [module, module.exports, requireFn, ...Object.keys(sandbox).map(k => sandbox[k])]
  // eslint-disable-next-line no-new-func
  const fn = new Function(...params, source)
  fn(...args)
  return module.exports
}
