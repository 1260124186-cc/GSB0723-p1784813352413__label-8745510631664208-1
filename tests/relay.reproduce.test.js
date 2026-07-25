/**
 * 弱网/竞态问题「确定性复现」测试。
 *
 * 运行： node tests/relay.reproduce.test.js
 *
 * 该文件不依赖任何测试框架，用最小断言器输出结果，便于在纯 Node 下运行。
 * 通过虚拟时钟 + 可播种随机数，把「网络延迟、随机丢包、倒计时」全部变成可控，
 * 从而稳定复现用户反馈的三类错乱。
 *
 * 说明：修复前这些用例会命中 BUG 分支并打印 [BUG] / 断言失败；
 * 修复后同一批场景应当全部通过（见 relay.fix.test.js 的验证目标）。
 */

'use strict'

const { execSync } = require('child_process')
const { VirtualClock, makeSeededRandom, makeWx, makePageEnv, loadModuleFromSource } = require('./harness')

// 从 git 基线读取「含 BUG 的历史源码」，保证文件被修复后仍能复现旧问题。
const BASELINE = 'cf4d36d'
function gitShow(relPath) {
  return execSync(`git show ${BASELINE}:${relPath}`, {
    cwd: require('path').resolve(__dirname, '..'),
    encoding: 'utf8'
  })
}
const RELAY_SRC = gitShow('miniprogram/pages/relay/relay.js')
const MQTT_SRC = gitShow('miniprogram/utils/mqttService.js')

// --- 极简断言器 -----------------------------------------------------------
let passed = 0
let failed = 0
function assert(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`) }
  else { failed++; console.log(`  ✗ ${msg}`) }
}
function section(title) { console.log(`\n=== ${title} ===`) }

// --- 环境装配 --------------------------------------------------------------
/**
 * 以「全新模块缓存 + 注入的全局」加载页面实例。
 * @param {object} opts { seed }
 * @returns {{page, mqtt, clock, wx, restore}}
 */
function bootstrap(opts = {}) {
  const clock = new VirtualClock()
  const random = makeSeededRandom(opts.seed || 1)
  const wx = makeWx()
  const { Page, getInstance } = makePageEnv()

  // 备份并注入全局（供沙箱内代码使用）
  const saved = { mathRandom: Math.random }
  Math.random = random

  const sandbox = {
    wx,
    Page,
    setTimeout: (cb, d) => clock.setTimeout(cb, d),
    setInterval: (cb, d) => clock.setInterval(cb, d),
    clearTimeout: id => clock.clearTimeout(id),
    clearInterval: id => clock.clearInterval(id),
    console
  }

  // 先加载 mqttService（基线源码），供 relay.js 的 require 解析
  const mqttExports = loadModuleFromSource(MQTT_SRC, sandbox, () => { throw new Error('mqtt 不应 require 其它模块') })
  const requireFn = (request) => {
    if (request.includes('mqttService')) return mqttExports
    throw new Error('未知依赖: ' + request)
  }
  loadModuleFromSource(RELAY_SRC, sandbox, requireFn) // 触发 Page({...})

  const page = getInstance()
  const mqttService = mqttExports.mqttService

  function restore() {
    Math.random = saved.mathRandom
  }

  return { page, mqtt: mqttService, clock, wx, restore }
}

/** 完成一次连接握手（connect 1000ms + 初始状态 500ms）。 */
async function connect(env) {
  const p = env.page.onLoad()
  env.clock.tick(1100)
  await flush()
  env.clock.tick(600) // 初始状态上报
  await flush()
  return p
}

function flush() { return new Promise(r => setImmediate(r)) }

// ===========================================================================
// Bug1：定时结束但真实状态没切回（弱网下定时到点指令失败且无重试）
// ===========================================================================
async function reproBug1() {
  section('Bug1 复现：倒计时结束，UI 清零但真实开关没切换')
  // 用能让「到点那一刻的 publishControl」命中失败分支的种子
  let env
  let seed = 1
  // 先找一个种子，使定时到点时的那次发布落入 5% 失败分支
  for (; seed < 50; seed++) {
    env = bootstrap({ seed })
    await connect(env)
    // 先手动开启继电器1（作为初始态），再定时关闭
    env.mqtt._simulatedState.RelaySwitch_1 = 1
    env.page.updateRelayStates({ RelaySwitch_1: 1 })

    // 定时关闭：3 秒后关
    env.page.data.relays[0].inputSeconds = 3
    env.page.handleTimerControl({ currentTarget: { dataset: { relayId: 1, action: '0' } } })
    // 推进到倒计时结束并触发发布 + 其网络延迟
    env.clock.tick(3000) // 倒计时归零，触发 publishControl
    await flush()
    env.clock.tick(1000) // 覆盖 200-500ms 网络延迟
    await flush()

    const uiCountdownGone = env.page.data.relays[0].countdown === 0
    const realState = env.mqtt._simulatedState.RelaySwitch_1
    if (uiCountdownGone && realState === 1) {
      // 命中 BUG：倒计时结束了，但真实状态仍为「开」（关闭指令丢了且没重试）
      assert(true, `种子 ${seed}: 倒计时结束但真实状态仍为开(=1)，关闭指令丢失且无重试 —— 稳定复现`)
      env.restore()
      return
    }
    env.restore()
  }
  assert(false, '未能复现 Bug1（种子扫描内未命中失败分支）')
}

// ===========================================================================
// Bug2：离线恢复 / 重进页面后，旧状态把新状态写回
// ===========================================================================
async function reproBug2() {
  section('Bug2 复现：乱序/重放状态上报把新状态覆盖回旧值')
  const env = bootstrap({ seed: 7 })
  await connect(env)

  // 场景：设备真实已开启继电器2（新状态）
  env.mqtt._simulatedState.RelaySwitch_2 = 1
  env.page.updateRelayStates({ RelaySwitch_2: 1, Online: true })
  assert(env.page.data.relays[1].isOn === true, '前置：继电器2 当前为开')

  // 断网期间产生了一条「旧的关闭」状态消息，稍后乱序到达（重连重放/延迟投递）
  // 现有 updateRelayStates 无任何序号校验，会无条件回写
  const staleReport = { RelaySwitch_2: 0, Online: true } // 旧快照：关
  env.page.updateRelayStates(staleReport)

  const overwritten = env.page.data.relays[1].isOn === false
  assert(overwritten, '旧的关闭上报把「开」覆盖为「关」—— 状态不一致，稳定复现')
  env.restore()
}

// ===========================================================================
// Bug3：定时 / 批量 / 单路互相覆盖
// ===========================================================================
async function reproBug3() {
  section('Bug3 复现：挂起的定时关闭覆盖了之后的批量开启')
  const env = bootstrap({ seed: 3 })
  await connect(env)

  // 继电器1 当前为开
  env.mqtt._simulatedState.RelaySwitch_1 = 1
  env.page.updateRelayStates({ RelaySwitch_1: 1 })

  // 用户设置「5 秒后定时关闭」继电器1
  env.page.data.relays[0].inputSeconds = 5
  env.page.handleTimerControl({ currentTarget: { dataset: { relayId: 1, action: '0' } } })
  assert(env.page.data.relays[0].countdown > 0, '前置：继电器1 存在待执行的定时关闭')

  // 2 秒后用户点「全部开启」（批量操作，期望最终全部为开）
  env.clock.tick(2000)
  await flush()
  const pAll = env.page.turnAllOn()
  env.clock.tick(1000) // 批量网络延迟
  await flush()
  await pAll
  assert(env.mqtt._simulatedState.RelaySwitch_1 === 1, '批量开启后继电器1为开')

  // 继续推进，让原来的「定时关闭」到点触发
  env.clock.tick(4000) // 到达倒计时终点
  await flush()
  env.clock.tick(1000) // 定时发布的网络延迟
  await flush()

  const clobbered = env.mqtt._simulatedState.RelaySwitch_1 === 0
  assert(clobbered, '过期的定时关闭把批量开启的结果覆盖为关 —— 相互覆盖，稳定复现')
  env.restore()
}

// --- 运行 ------------------------------------------------------------------
;(async () => {
  console.log('# 弱网/竞态问题复现测试（修复前应命中 BUG 分支）')
  await reproBug1()
  await reproBug2()
  await reproBug3()
  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  // 复现脚本里「命中 BUG」即视为成功，因此正常应全部通过
  process.exit(failed === 0 ? 0 : 1)
})()
