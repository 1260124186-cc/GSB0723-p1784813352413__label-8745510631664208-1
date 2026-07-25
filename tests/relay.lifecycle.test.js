/**
 * 页面生命周期回归测试。
 *
 * 运行： node tests/relay.lifecycle.test.js
 *
 * 驱动「当前已修复」的页面（真实 onLoad/onUnload + 控制层），在确定性环境下
 * 验证首屏门控与一致性，并把定时、单路、批量、重连穿插起来一起卡住：
 *
 * A. 首屏门控：重进页面在拿到设备权威快照前不渲染开关真伪（synced=false）。
 * B. 首屏对齐：快照到达后与真实设备一致；连接恢复但首包未到时保持同步中。
 * C. 旧上报晚到：落在首屏窗口内被丢弃，不渲染假状态。
 * D. 穿插场景：定时 + 单路 + 批量 + 断线重连交织时，状态不串、不被旧意图覆盖。
 * E. 生命周期：onUnload 后重进（全新控制层）不残留上个会话状态、不复现假首屏。
 */

'use strict'

const { VirtualClock, makeSeededRandom, makeWx, makePageEnv } = require('./harness')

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

const PAGE = require.resolve('../miniprogram/pages/relay/relay')
const MQTT = require.resolve('../miniprogram/utils/mqttService')
const CTRL = require.resolve('../miniprogram/utils/relayController')
const SM = require.resolve('../miniprogram/utils/relayStateMachine')
const TM = require.resolve('../miniprogram/utils/timerManager')

/**
 * 进入页面：注入受控运行时并全新加载（模拟一次页面 onLoad）。
 * 返回的 env 暴露 restore() 还原全局，reenter() 模拟「退出后立刻重进」。
 */
function makeSession() {
  const saved = {
    setTimeout: global.setTimeout, setInterval: global.setInterval,
    clearTimeout: global.clearTimeout, clearInterval: global.clearInterval,
    mathRandom: Math.random, wx: global.wx, Page: global.Page
  }
  function restore() {
    Object.assign(global, {
      setTimeout: saved.setTimeout, setInterval: saved.setInterval,
      clearTimeout: saved.clearTimeout, clearInterval: saved.clearInterval,
      wx: saved.wx, Page: saved.Page
    })
    Math.random = saved.mathRandom
  }
  return { restore }
}

/**
 * 加载一次页面。preserveMqtt=true 时复用上一次的 mqttService 单例，
 * 用于模拟「同一设备会话内退出重进页面」——设备真实状态仍在，但页面/控制层重建。
 */
function enterPage(clock, seed, preserveMqtt) {
  const random = makeSeededRandom(seed || 1)
  const wx = makeWx()
  const { Page, getInstance } = makePageEnv()
  global.setTimeout = (cb, d) => clock.setTimeout(cb, d)
  global.setInterval = (cb, d) => clock.setInterval(cb, d)
  global.clearTimeout = id => clock.clearTimeout(id)
  global.clearInterval = id => clock.clearInterval(id)
  Math.random = random
  global.wx = wx
  global.Page = Page

  // 重建页面与控制层；mqttService 视 preserveMqtt 决定是否保留
  for (const p of [PAGE, CTRL, SM, TM]) delete require.cache[p]
  if (!preserveMqtt) delete require.cache[MQTT]
  require(PAGE)
  const page = getInstance()
  const { mqttService } = require(MQTT)
  return { page, mqtt: mqttService, wx }
}

// ===========================================================================
// A/B. 首屏门控 + 快照对齐
// ===========================================================================
async function verifyFirstFrameGate() {
  section('首屏门控：快照到达前不渲染开关真伪')
  const sess = makeSession()
  const clock = new VirtualClock()
  const env = { clock }
  const { page, mqtt } = enterPage(clock, 1, false)
  env.page = page; env.mqtt = mqtt

  mqtt._simulatedState.RelaySwitch_1 = 1
  mqtt._simulatedState.RelaySwitch_4 = 1

  page.onLoad()
  // 首帧：未同步
  assert(page.data.synced === false, '首帧 synced=false（不认默认全关为真相）')

  // 连接成功但快照首包未到
  await advance(env, 1000)
  assert(page.data.isConnected === true && page.data.synced === false,
    '连接已恢复但首包未到：synced 仍为 false（页面显示同步中占位）')
  assert(page.data.connectionText === '同步中...', '状态文案显示「同步中...」')

  // 快照到达 → 对齐
  await advance(env, 600)
  assert(page.data.synced === true, '快照到达后 synced=true')
  assert(page.data.relays[0].isOn === true && page.data.relays[3].isOn === true,
    '对齐到真实设备状态（1/4 号为开）')
  assert(page.data.relays[1].isOn === false, '未开的 2 号为关')

  sess.restore()
}

// ===========================================================================
// C. 旧上报晚到落在首屏窗口内被丢弃
// ===========================================================================
async function verifyStaleDroppedOnFirstFrame() {
  section('首屏门控：旧上报晚到被丢弃，不渲染假状态')
  const sess = makeSession()
  const clock = new VirtualClock()
  const env = { clock }
  const { page, mqtt } = enterPage(clock, 2, false)
  env.page = page; env.mqtt = mqtt

  mqtt._simulatedState.RelaySwitch_2 = 1 // 设备真实：2 号开
  page.onLoad()
  await advance(env, 1000) // 连接完成、快照未到

  // 上个会话遗留的旧增量上报晚到（无 isSnapshot），应被首屏门控丢弃
  mqtt.onStatusChange?.({ RelaySwitch_2: 0, Online: true, seq: 1 })
  await flush()
  assert(page.data.synced === false, '旧增量上报未能 hydrate（synced 仍 false）')

  // 真正的快照到达后才对齐到「开」
  await advance(env, 600)
  assert(page.data.synced === true && page.data.relays[1].isOn === true,
    '快照到达后与真实一致（2 号为开），旧上报未污染首屏')

  sess.restore()
}

// ===========================================================================
// D. 定时 + 单路 + 批量 + 重连 穿插
// ===========================================================================
async function verifyInterleaved() {
  section('穿插场景：定时/单路/批量/重连交织')
  const sess = makeSession()
  const clock = new VirtualClock()
  const env = { clock }
  const { page, mqtt } = enterPage(clock, 5, false)
  env.page = page; env.mqtt = mqtt

  // 初始设备真实：1 号开，其余关
  mqtt._simulatedState.RelaySwitch_1 = 1
  page.onLoad()
  await advance(env, 1700) // 连接 + 快照
  assert(page.data.synced === true, '前置：已同步')
  assert(page.data.relays[0].isOn === true, '前置：1 号为开')

  // (1) 对 1 号设「5 秒后定时关闭」
  page.handleTimerControl({ currentTarget: { dataset: { relayId: 1, action: '0' } } })
  assert(page.data.relays[0].countdown > 0, '1 号存在待执行定时关闭')

  // (2) 2 秒后单路开启 3 号（先发起，再推进虚拟时钟让发布完成，最后 await）
  await advance(env, 2000)
  const pCtrl = page.handleControl({ currentTarget: { dataset: { relayId: 3, action: '1' } } })
  await advance(env, 1000)
  await pCtrl
  assert(mqtt._simulatedState.RelaySwitch_3 === 1, '单路开启 3 号成功')

  // (3) 立刻「全部开启」——应作废 1 号的定时关闭
  const pAll = page.turnAllOn()
  await advance(env, 1500); await pAll
  assert(page.data.relays[0].countdown === 0, '批量操作作废了 1 号待执行定时')
  assert(mqtt._simulatedState.RelaySwitch_1 === 1, '批量后 1 号为开')

  // (4) 断线重连穿插：断开 → 重连（重连会发权威快照）
  mqtt.simulateDisconnect(); await flush()
  assert(page.data.isConnected === false, '断开后 isConnected=false')
  // 断线期间设备侧发生变化：2 号被别的端开启
  mqtt._simulatedState.RelaySwitch_2 = 1
  mqtt.simulateReconnect()
  await advance(env, 2000)
  assert(page.data.synced === true, '重连后仍处于已同步（快照对齐）')
  assert(page.data.relays[1].isOn === true, '重连快照带回设备侧变化（2 号为开）')

  // (5) 过了原定时终点也不应触发被作废的关闭
  await advance(env, 6000)
  assert(mqtt._simulatedState.RelaySwitch_1 === 1, '过期定时未触发，1 号仍为开')

  sess.restore()
}

// ===========================================================================
// E. onUnload 后重进不残留上个会话状态、不复现假首屏
// ===========================================================================
async function verifyReenterLifecycle() {
  section('生命周期：退出后重进不残留、不复现假首屏')
  const sess = makeSession()
  const clock = new VirtualClock()

  // 第一次进入：把 5 号开起来
  let env = { clock }
  let ctx = enterPage(clock, 7, false)
  env.page = ctx.page; env.mqtt = ctx.mqtt
  ctx.mqtt._simulatedState.RelaySwitch_5 = 1
  ctx.page.onLoad()
  await advance(env, 1700)
  assert(ctx.page.data.synced === true && ctx.page.data.relays[4].isOn === true, '首次进入：5 号为开')

  // 退出页面
  ctx.page.onUnload()
  await flush()

  // 立刻重进（保留同一设备 mqtt 会话：设备真实仍是 5 号开）——控制层/页面全新重建
  ctx = enterPage(clock, 7, true)
  env.page = ctx.page; env.mqtt = ctx.mqtt
  ctx.page.onLoad()

  // 重进首帧：必须是未同步占位，而不是把默认全关当真相
  assert(ctx.page.data.synced === false, '重进首帧 synced=false（不残留、不假状态）')

  // 断线态下重连拿快照完成对齐（disconnect 会清 connected；这里直接重连）
  await advance(env, 1700)
  assert(ctx.page.data.synced === true, '重进后拿到快照，synced=true')
  assert(ctx.page.data.relays[4].isOn === true, '重进对齐到设备真实（5 号仍为开）')

  ctx.page.onUnload()
  sess.restore()
}

;(async () => {
  console.log('# 页面生命周期回归测试（全部应通过）')
  await verifyFirstFrameGate()
  await verifyStaleDroppedOnFirstFrame()
  await verifyInterleaved()
  await verifyReenterLifecycle()
  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
})()
