/**
 * 首屏假状态链路「确定性复现」测试（对 git 基线，证明问题真实且早已存在）。
 *
 * 运行： node tests/relay.firstframe.test.js
 *
 * 与 relay.reproduce.test.js 一致：从 git 基线 cf4d36d 加载「含 BUG 的历史源码」，
 * 因此即便当前代码已修复，本测试仍能稳定复现旧行为。
 *
 * 盯住「重进页面」这条首屏链路：
 *   - 退出页面后立刻重进：页面 data.relays 默认全关，onLoad 后立即渲染；
 *   - 弱网下连接已恢复但首包（设备快照）未到：基线在 onConnectionChange(true)
 *     里直接把 isOnline 置真，却仍显示 isOn=false → 「在线但全关」的假状态；
 *   - 旧上报晚到：基线 updateRelayStates 无条件采纳，落在首屏窗口内被当成真相。
 */

'use strict'

const { execSync } = require('child_process')
const path = require('path')
const { VirtualClock, makeSeededRandom, makeWx, makePageEnv, loadModuleFromSource } = require('./harness')

// 从 git 基线读取「含 BUG 的历史源码」
const BASELINE = 'cf4d36d'
function gitShow(relPath) {
  return execSync(`git show ${BASELINE}:${relPath}`, {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8'
  })
}
const RELAY_SRC = gitShow('miniprogram/pages/relay/relay.js')
const MQTT_SRC = gitShow('miniprogram/utils/mqttService.js')

// --- 极简断言器 ---
let passed = 0, failed = 0
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`) }
  else { failed++; console.log(`  ✗ ${msg}`) }
}
function section(t) { console.log(`\n=== ${t} ===`) }
function flush() { return new Promise(r => setImmediate(r)) }
async function advance(env, ms, step = 100) {
  let elapsed = 0
  while (elapsed < ms) { env.clock.tick(step); await flush(); elapsed += step }
}

/** 用基线源码「全新」加载一次页面进入。 */
function enterPage(opts = {}) {
  const clock = new VirtualClock()
  const random = makeSeededRandom(opts.seed || 1)
  const wx = makeWx()
  const { Page, getInstance } = makePageEnv()

  const saved = { mathRandom: Math.random }
  Math.random = random

  const sandbox = {
    wx, Page, console,
    setTimeout: (cb, d) => clock.setTimeout(cb, d),
    setInterval: (cb, d) => clock.setInterval(cb, d),
    clearTimeout: id => clock.clearTimeout(id),
    clearInterval: id => clock.clearInterval(id)
  }
  const mqttExports = loadModuleFromSource(MQTT_SRC, sandbox, () => { throw new Error('mqtt 不应 require') })
  const requireFn = (req) => {
    if (req.includes('mqttService')) return mqttExports
    throw new Error('未知依赖: ' + req)
  }
  loadModuleFromSource(RELAY_SRC, sandbox, requireFn)

  const page = getInstance()
  const mqtt = mqttExports.mqttService
  function restore() { Math.random = saved.mathRandom }
  return { page, mqtt, clock, wx, restore }
}

/**
 * 判断「页面正把某路继电器当成真相渲染为关」。
 * 基线没有任何「同步中」门控，所以只要 data.relays 里显示为关即视为已渲染。
 */
function shownOff(page, id) {
  const r = page.data.relays.find(x => x.id === id)
  return r && r.isOn === false
}

// ===========================================================================
// 首屏复现：重进页面 → 连接恢复但首包未到 → 渲染「在线但全关」假状态
// ===========================================================================
async function reproFirstFrame() {
  section('首屏复现：连接恢复但首包未到，渲染在线但全关的假状态')
  const env = enterPage({ seed: 1 })

  // 设备真实：继电器1、3 为开
  env.mqtt._simulatedState.RelaySwitch_1 = 1
  env.mqtt._simulatedState.RelaySwitch_3 = 1

  env.page.onLoad()

  // 首帧：默认全关立即渲染
  assert(shownOff(env.page, 1) && shownOff(env.page, 3), '首帧默认全关立即渲染（无任何权威数据）')

  // 推进到「连接建立、快照首包（500ms 后）尚未到达」的窗口
  await advance(env, 1000)
  const onlineButFake = env.page.data.relays[0].isOnline === true &&
    shownOff(env.page, 1) && shownOff(env.page, 3)
  assert(onlineButFake,
    '连接已恢复但首包未到：页面显示「在线」却把 1/3 号渲染为关 —— 假状态，稳定复现')

  // 快照到达后才对齐
  await advance(env, 600)
  const aligned = env.page.data.relays[0].isOn === true && env.page.data.relays[2].isOn === true
  assert(aligned, '快照到达后才与真实状态一致（1/3 号为开）')

  env.restore()
}

// ===========================================================================
// 首屏复现：旧上报晚到，落在首屏窗口内被无条件采纳
// ===========================================================================
async function reproStaleOnFirstFrame() {
  section('首屏复现：旧上报晚到，落在首屏窗口内被采纳')
  const env = enterPage({ seed: 2 })

  env.mqtt._simulatedState.RelaySwitch_2 = 1 // 设备真实：2 号开
  env.page.onLoad()
  await advance(env, 1000) // 连接完成，快照未到

  // 上个会话遗留的旧上报晚到（2 号=关）。基线无门控 → 直接采纳渲染。
  env.mqtt.onStatusChange?.({ RelaySwitch_2: 0, Online: true })
  await flush()

  assert(shownOff(env.page, 2), '旧上报（关）被首屏采纳并渲染，与真实（开）不一致 —— 稳定复现')
  env.restore()
}

;(async () => {
  console.log('# 首屏假状态链路复现测试（对 git 基线，应命中 BUG）')
  await reproFirstFrame()
  await reproStaleOnFirstFrame()
  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
})()
