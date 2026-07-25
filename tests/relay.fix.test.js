/**
 * 修复验证测试。
 *
 * 运行： node tests/relay.fix.test.js
 *
 * 复用与复现脚本相同的确定性环境（虚拟时钟 + 可播种随机数），
 * 但加载的是「当前已修复」的模块（relayController / relayStateMachine / timerManager / mqttService）。
 * 三类问题在此均应被修复：
 * - Bug1：定时到点即使弱网失败，也会重试 / 待网络恢复后补发，真实状态最终切过去。
 * - Bug2：乱序 / 重放的旧上报被序号仲裁丢弃，不会把新状态写回。
 * - Bug3：单路 / 批量操作会作废受影响继电器的待执行定时，过期定时不再覆盖当前状态。
 */

'use strict'

const path = require('path')
const { VirtualClock, makeSeededRandom, makeWx } = require('./harness')

const ROOT = path.resolve(__dirname, '..')

// --- 极简断言器 ---
let passed = 0, failed = 0
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`) }
  else { failed++; console.log(`  ✗ ${msg}`) }
}
function section(t) { console.log(`\n=== ${t} ===`) }
function flush() { return new Promise(r => setImmediate(r)) }

/**
 * 推进虚拟时间 ms 毫秒，但以小步长反复 tick + flush，
 * 以便让「串行重试 / await 链」中在微任务里新注册的定时器也能被驱动。
 */
async function advance(env, ms, step = 100) {
  let elapsed = 0
  while (elapsed < ms) {
    env.clock.tick(step)
    await flush()
    elapsed += step
  }
}

/**
 * 装配「已修复」的控制层。直接用 require 加载当前模块，但注入受控的
 * 定时器 / 随机数到全局，让 mqttService 与 timerManager 走虚拟时钟。
 */
function bootstrap(opts = {}) {
  const clock = new VirtualClock()
  const random = makeSeededRandom(opts.seed || 1)
  const wx = makeWx()

  const saved = {
    setTimeout: global.setTimeout, setInterval: global.setInterval,
    clearTimeout: global.clearTimeout, clearInterval: global.clearInterval,
    mathRandom: Math.random, wx: global.wx
  }
  global.setTimeout = (cb, d) => clock.setTimeout(cb, d)
  global.setInterval = (cb, d) => clock.setInterval(cb, d)
  global.clearTimeout = id => clock.clearTimeout(id)
  global.clearInterval = id => clock.clearInterval(id)
  Math.random = random
  global.wx = wx

  // 用全新缓存加载已修复模块（每个用例独立单例）
  const mqttPath = require.resolve('../miniprogram/utils/mqttService')
  const ctrlPath = require.resolve('../miniprogram/utils/relayController')
  const smPath = require.resolve('../miniprogram/utils/relayStateMachine')
  const tmPath = require.resolve('../miniprogram/utils/timerManager')
  for (const p of [mqttPath, ctrlPath, smPath, tmPath]) delete require.cache[p]

  const { mqttService } = require(mqttPath)
  const { RelayController } = require(ctrlPath)

  let lastVm = null
  const notifies = []
  const controller = new RelayController({
    mqtt: mqttService,
    onChange: (vm) => { lastVm = vm },
    onNotify: (n) => notifies.push(n)
  })

  function restore() {
    Object.assign(global, {
      setTimeout: saved.setTimeout, setInterval: saved.setInterval,
      clearTimeout: saved.clearTimeout, clearInterval: saved.clearInterval,
      wx: saved.wx
    })
    Math.random = saved.mathRandom
  }

  return {
    controller, mqtt: mqttService, clock, notifies,
    vm: () => lastVm || controller.getViewModel(),
    restore
  }
}

async function connect(env) {
  const p = env.controller.connect()
  env.clock.tick(1100); await flush()
  env.clock.tick(600); await flush()
  await p
}

// ===========================================================================
// Bug1 修复：定时到点弱网失败 → 重试/补发，真实状态最终切换
// ===========================================================================
async function verifyBug1() {
  section('Bug1 修复：倒计时结束后真实状态最终会切过去')
  // 复用会命中失败分支的种子（复现脚本证明 seed=1 首发失败）
  const env = bootstrap({ seed: 1 })
  await connect(env)

  // 继电器1 初始为开
  env.mqtt._simulatedState.RelaySwitch_1 = 1
  env.mqtt._emitState()
  await flush()

  // 定时 3 秒后关闭
  env.controller.startTimer(1, 0, 3)
  await advance(env, 3000) // 倒计时走到 0 并触发下发
  await advance(env, 5000) // 覆盖多次重试的网络延迟

  assert(env.vm().relays[0].countdown === 0, '倒计时已结束')
  assert(env.mqtt._simulatedState.RelaySwitch_1 === 0, '重试后真实状态已切换为关(=0)')
  assert(env.vm().relays[0].isOn === false, '视图模型与真实状态一致（关）')
  env.restore()
}

// Bug1 补充：到点时离线 → 入队 → 恢复后补发
async function verifyBug1Offline() {
  section('Bug1 修复：到点时离线，联网恢复后自动补发')
  const env = bootstrap({ seed: 5 })
  await connect(env)
  env.mqtt._simulatedState.RelaySwitch_2 = 1
  env.mqtt._emitState(); await flush()

  env.controller.startTimer(2, 0, 3)
  // 到点前断网
  env.mqtt.simulateDisconnect(); await flush()
  env.clock.tick(3000); await flush() // 到点：离线 → 入队
  assert(env.mqtt._simulatedState.RelaySwitch_2 === 1, '离线期间真实状态未变（仍开）')

  // 恢复连接 → 自动补发
  env.mqtt.simulateReconnect()
  env.clock.tick(2000); await flush()
  env.clock.tick(3000); await flush()
  assert(env.mqtt._simulatedState.RelaySwitch_2 === 0, '恢复后补发使真实状态切换为关')
  env.restore()
}

// ===========================================================================
// Bug2 修复：乱序/重放旧上报被丢弃
// ===========================================================================
async function verifyBug2() {
  section('Bug2 修复：旧的乱序上报不会把新状态写回')
  const env = bootstrap({ seed: 7 })
  await connect(env)

  // 设备最新：继电器2 开（seq 递增）
  env.mqtt._simulatedState.RelaySwitch_2 = 1
  env.mqtt._emitState(); await flush()
  assert(env.vm().relays[1].isOn === true, '前置：继电器2 为开')

  // 手工投递一条「旧的」上报（seq 更小），模拟乱序/重放
  env.controller.sm.applyReport({ RelaySwitch_2: 0, Online: true, seq: 1 })
  assert(env.vm().relays[1].isOn === true, '旧上报被序号仲裁丢弃，仍为开 —— 已修复')

  // 更新的上报（seq 更大）应当被接受
  env.mqtt._simulatedState.RelaySwitch_2 = 0
  env.mqtt._emitState(); await flush()
  assert(env.vm().relays[1].isOn === false, '更新的上报被正常接受（关）')
  env.restore()
}

// Bug2 补充：重连重放对齐权威状态
async function verifyBug2Reconnect() {
  section('Bug2 修复：重连后以设备权威状态对齐')
  const env = bootstrap({ seed: 9 })
  await connect(env)
  // 设备侧真实：继电器3 开
  env.mqtt._simulatedState.RelaySwitch_3 = 1

  env.mqtt.simulateDisconnect(); await flush()
  env.mqtt.simulateReconnect()
  env.clock.tick(2000); await flush()
  assert(env.vm().relays[2].isOn === true, '重连后对齐到设备权威状态（开）')
  assert(env.vm().isConnected === true, '连接状态恢复')
  env.restore()
}

// ===========================================================================
// Bug3 修复：单路/批量作废待执行定时
// ===========================================================================
async function verifyBug3Batch() {
  section('Bug3 修复：批量开启后，过期定时关闭不再覆盖')
  const env = bootstrap({ seed: 3 })
  await connect(env)
  env.mqtt._simulatedState.RelaySwitch_1 = 1
  env.mqtt._emitState(); await flush()

  // 5 秒后定时关闭继电器1
  env.controller.startTimer(1, 0, 5)
  assert(env.vm().relays[0].countdown > 0, '前置：存在待执行定时关闭')

  // 2 秒后全部开启（应作废定时）
  env.clock.tick(2000); await flush()
  const p = env.controller.batchControl(1)
  env.clock.tick(2000); await flush(); await p
  assert(env.vm().relays[0].countdown === 0, '批量操作作废了待执行定时')
  assert(env.mqtt._simulatedState.RelaySwitch_1 === 1, '批量开启后为开')

  // 继续推进到原定时终点：不应再触发关闭
  env.clock.tick(5000); await flush()
  env.clock.tick(3000); await flush()
  assert(env.mqtt._simulatedState.RelaySwitch_1 === 1, '过期定时未触发，仍为开 —— 已修复')
  env.restore()
}

async function verifyBug3Single() {
  section('Bug3 修复：单路操作后，过期定时不再覆盖')
  const env = bootstrap({ seed: 11 })
  await connect(env)
  env.mqtt._simulatedState.RelaySwitch_4 = 1
  env.mqtt._emitState(); await flush()

  env.controller.startTimer(4, 0, 5) // 5 秒后关
  env.clock.tick(2000); await flush()
  const p = env.controller.controlRelay(4, 1) // 用户又手动开启
  env.clock.tick(2000); await flush(); await p
  assert(env.vm().relays[3].countdown === 0, '单路操作作废了该路定时')

  env.clock.tick(5000); await flush()
  env.clock.tick(2000); await flush()
  assert(env.mqtt._simulatedState.RelaySwitch_4 === 1, '过期定时未触发，仍为开 —— 已修复')
  env.restore()
}

;(async () => {
  console.log('# 修复验证测试（全部应通过）')
  await verifyBug1()
  await verifyBug1Offline()
  await verifyBug2()
  await verifyBug2Reconnect()
  await verifyBug3Batch()
  await verifyBug3Single()
  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  process.exit(failed === 0 ? 0 : 1)
})()
