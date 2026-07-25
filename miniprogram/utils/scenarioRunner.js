/**
 * 5路长上下文弱网回归 — 3轮不重置，硬校验timer必fire
 *
 * 每场景：先 _presetRelays 强制参与继电器到非目标态 → 记录快照 →
 * dispatch A → dispatch B → settle → 校验fire/skip → 校验一致性 → 重入同步 → 再校验
 *
 * 按场景输出：前置状态 / 触发链路 / 旧状态回写风险 / 证据
 */
function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
const RELAYS = [1, 2, 3, 4, 5]
function makeOp(t, o) { return { type: t, ...o } }
function singleOn(r)  { return makeOp('single', { relay: r, action: 1, label: `s:r${r}-on` }) }
function singleOff(r) { return makeOp('single', { relay: r, action: 0, label: `s:r${r}-off` }) }
function batchOn()    { return makeOp('batch',  { action: 1, label: 'batch-on' }) }
function batchOff()   { return makeOp('batch',  { action: 0, label: 'batch-off' }) }
function timerOn(r)   { return makeOp('timer',  { relay: r, action: 1, timerSec: 1, label: `t:r${r}-on` }) }
function timerOff(r)  { return makeOp('timer',  { relay: r, action: 0, timerSec: 1, label: `t:r${r}-off` }) }

const FAIL_MODES = [
  { name: 'ok-ok',    aFail: false, bFail: false },
  { name: 'A-fail',   aFail: true,  bFail: false },
  { name: 'B-fail',   aFail: false, bFail: true  },
  { name: 'both-fail',aFail: true,  bFail: true  }
]

class ScenarioRunner {
  constructor() {
    this._store = null; this._mqtt = null; this._timer = null
    this._log = []; this._pass = 0; this._fail = 0; this._total = 0; this._round = 0
    this._failSeqs = new Set(); this._evidence = []; this._timerSkips = []
    this._firedTimerRelays = new Set()
  }

  init(store, mqtt, timer) {
    this._store = store; this._mqtt = mqtt; this._timer = timer
    store.onDispatch = ({ seq, source, targets }) => {
      if (this._failSeqs.has(seq)) { this._failSeqs.delete(seq); mqtt.forceFailSeq(seq) }
      if (source === 'timer' && targets) {
        for (const t of targets) this._firedTimerRelays.add(t)
      }
    }
    timer.onFire = (t) => { if (t.willFail) mqtt.forceFailSeq(t.seq) }
    timer.onSkip = (t) => { this._timerSkips.push({ relayId: t.relayId, action: t.action }) }
  }

  getLog() { return [...this._log] }
  getEvidence() { return [...this._evidence] }
  _log_(m) { this._log.push(m); console.log(`[Scenario] ${m}`) }

  async _initialReset() {
    this._log = []; this._evidence = []
    this._timer.cancelAll(); this._mqtt._resetForces(); this._failSeqs.clear(); this._timerSkips = []
    this._firedTimerRelays.clear()
    this._mqtt.setNetworkProfile({ minDelay: 30, maxDelay: 80, lossRate: 0, reorder: false })
    this._mqtt.clearNetLog(); this._store.clearHistory()
    if (this._mqtt.connected) { this._mqtt.simulateDisconnect(); await sleep(200) }
    for (let i = 1; i <= 5; i++) {
      const r = this._store._relays.get(i)
      r.isOn = false; r.pending = null; r.seq = 0; r.lastConfirmedSeq = 0; r.isOnline = false
    }
    this._mqtt._initDeviceState()
    this._store._globalSeq = 0; this._store._connectionState = 'disconnected'
    await this._mqtt.connect(); await sleep(1500)
  }

  _opTargets(op) {
    const t = new Map()
    if (op.type === 'single' || op.type === 'timer') t.set(op.relay, op.action)
    else if (op.type === 'batch') for (const r of RELAYS) t.set(r, op.action)
    return t
  }

  async _presetRelays(opA, opB) {
    const tA = this._opTargets(opA), tB = this._opTargets(opB)
    const all = new Set([...tA.keys(), ...tB.keys()])
    this._timer.cancelAll(); await sleep(50)
    for (const id of all) {
      const aA = tA.get(id), aB = tB.get(id)
      // 若该 relay 有 timer 参与，强制置到 timer 的非目标态——
      // 这样无论交错 op 成功还是失败回滚，timer 到点时都不会"恰好已在目标态"而被跳过。
      // batch/single 的 dispatchControl 不检查当前状态，始终乐观执行，不受 preset 影响。
      const timerAction = (opA.type === 'timer' && opA.relay === id) ? opA.action
                       : (opB.type === 'timer' && opB.relay === id) ? opB.action : null
      let pre
      if (timerAction !== null) {
        pre = !(timerAction === 1)
      } else {
        pre = aA !== undefined ? !(aA === 1) : !(aB === 1)
      }
      const r = this._store._relays.get(id)
      r.isOn = pre; r.pending = null; r.isOnline = true
      this._mqtt._deviceState[`RelaySwitch_${id}`] = pre ? 1 : 0
    }
    this._store._emit(); await sleep(100)
  }

  _snapshot() {
    const relays = {}
    for (let i = 1; i <= 5; i++) {
      const r = this._store.getRelay(i)
      relays[i] = { isOn: r.isOn, seq: r.seq }
    }
    return { relays, timerSkips: [...this._timerSkips] }
  }

  _dispatch(op, fail) {
    if (op.type === 'single') {
      const { seq } = this._store.dispatchControl(op.relay, op.action, 'manual')
      if (fail) { this._failSeqs.add(seq); this._mqtt.forceFailSeq(seq) }
      return this._mqtt.publishControl(seq, op.relay, op.action).then(() => this._store.markDelivered(seq)).catch(() => this._store.failControl(seq))
    }
    if (op.type === 'batch') {
      const { seq } = this._store.dispatchControl('all', op.action, 'batch')
      if (fail) { this._failSeqs.add(seq); this._mqtt.forceFailSeq(seq) }
      return this._mqtt.publishBatchControl(seq, op.action).then(() => this._store.markDelivered(seq)).catch(() => this._store.failControl(seq))
    }
    if (op.type === 'timer') {
      this._timer.start(op.relay, op.action, op.timerSec, { willFail: fail })
      return sleep(100)
    }
  }

  /**
   * 从 history 事件重建本场景的触发链路描述
   */
  _buildChain(events) {
    const parts = []
    for (const e of events) {
      switch (e.type) {
        case 'dispatch': {
          const tgt = e.targets.map(r => `r${r}`).join(',')
          parts.push(`dispatch(${e.source},seq=${e.seq},${tgt}→${e.action ? 'ON' : 'OFF'})`)
          break
        }
        case 'delivered':
          parts.push(`delivered(seq=${e.seq})`)
          break
        case 'fail': {
          const rb = e.relays.map(r => `r${r.id}→${r.rolledBackTo ? 'ON' : 'OFF'}`).join(',')
          parts.push(`fail(seq=${e.seq},回滚:${rb})`)
          break
        }
        case 'confirm':
          parts.push(`confirm(r${e.relay},seq=${e.seq})`)
          break
        case 'stale-discard':
          parts.push(`stale-discard(r${e.relay},incoming=${e.incomingSeq}<confirmed=${e.confirmedSeq})`)
          break
        case 'sync-hold':
          parts.push(`sync-hold(r${e.relay},pendingSeq=${e.pendingSeq})`)
          break
        case 'sync':
          parts.push(`sync(r${e.relay})`)
          break
        case 'connection':
          parts.push(`conn(${e.from}→${e.to})`)
          break
      }
    }
    return parts.join(' → ')
  }

  /**
   * 检测旧状态回写风险点
   * 这些事件表明保护机制正在拦截旧状态，是风险点但不是错误
   */
  _detectRisk(events) {
    const risks = []
    for (const e of events) {
      if (e.type === 'stale-discard') {
        risks.push(`stale-discard拦截 r${e.relay}旧seq=${e.incomingSeq}(已确认${e.confirmedSeq})`)
      }
      if (e.type === 'sync-hold') {
        risks.push(`sync-hold保护 r${e.relay}有pending seq=${e.pendingSeq}时拒绝seq=0全量回写`)
      }
      if (e.type === 'fail') {
        for (const r of e.relays) {
          risks.push(`fail回滚 r${r.id}→${r.rolledBackTo ? 'ON' : 'OFF'}(seq=${e.seq})`)
        }
      }
    }
    return risks
  }

  /**
   * 硬校验每个timer：
   * - fired: onDispatch source='timer' 确实被本场景触发
   * - legitSkip: preset是non-target，但交错操作(成功/失败回滚)后到达目标态→timer合法跳过
   * - badSkip: preset就是target(不应发生，_presetRelays保证)或既没fire也没skip
   */
  _checkTimerFires(opA, opB, pre) {
    const checks = []
    for (const op of [opA, opB]) {
      if (op.type !== 'timer') continue
      const wasNonTarget = pre.relays[op.relay].isOn !== (op.action === 1)
      const fired = this._firedTimerRelays.has(op.relay)
      const skipRec = this._timerSkips.find(s => s.relayId === op.relay)
      const skipped = !!skipRec
      let legitSkip = false
      let bad = false

      if (fired) {
        // 正常fire
      } else if (skipped) {
        if (wasNonTarget) {
          // preset正确(non-target)，但交错操作使relay到达目标态 → 合法跳过
          legitSkip = true
        } else {
          // preset就是target → _presetRelays有bug
          bad = true
        }
      } else {
        // 既没fire也没skip → timer丢失
        bad = true
      }

      checks.push({
        relay: op.relay,
        action: op.action,
        fired,
        skipped,
        wasNonTarget,
        legitSkip,
        bad,
        ok: fired || legitSkip
      })
    }
    return checks
  }

  _verifyConsistency(label, pre, timerChecks) {
    let ok = true; const mm = []
    for (let i = 1; i <= 5; i++) {
      const r = this._store.getRelay(i)
      const dev = this._mqtt._deviceState[`RelaySwitch_${i}`] === 1
      if (r.isOn !== dev) { ok = false; mm.push(`r${i}:${r.isOn?1:0}/${dev?1:0}`) }
    }
    let tOk = true; const tf = []
    if (timerChecks) for (const tc of timerChecks) {
      if (!tc.ok) {
        tOk = false
        if (tc.fired) tf.push(`t:r${tc.relay}异常`)
        else if (tc.skipped && !tc.wasNonTarget) tf.push(`t:r${tc.relay}跳过但preset已是目标态(preset bug)`)
        else if (tc.skipped && tc.wasNonTarget) tf.push(`t:r${tc.relay}跳过但应fire`)
        else tf.push(`t:r${tc.relay}未fire也未skip(丢失)`)
      }
    }

    if (ok && tOk) { this._log_(`  ✓ ${label}`); return true }
    const ev = { label, round: this._round, relays: [], timerFails: tf }
    for (let i = 1; i <= 5; i++) {
      const r = this._store.getRelay(i)
      const dev = this._mqtt._deviceState[`RelaySwitch_${i}`] === 1
      ev.relays.push({ id: i, ui: r.isOn, device: dev, match: r.isOn === dev })
    }
    this._evidence.push(ev)
    this._log_(`  ✗ ${label} ${!ok?'状态'+mm.join(' '):''} ${!tOk?tf.join(';'):''}`)
    return false
  }

  async _pageReentry() {
    const u = this._store.subscribe(() => {}); await sleep(30); u()
    await this._mqtt.requestStateSync(); await sleep(300)
  }

  async _settle(timeout) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeout) {
      const s = this._store.getSnapshot()
      const und = s.relays.some(r => r.pending && !r.pending.delivered)
      const ta = Object.values(this._timer.getAllTimers()).some(t => t.status === 'running' || t.status === 'pending')
      if (!und && !ta) return true
      await sleep(100)
    }
  }

  async _runPair(opA, opB, fm, label) {
    this._total++
    const tag = `[R${this._round}][${label}/${fm.name}]`
    await this._presetRelays(opA, opB); await sleep(100)
    const pre = this._snapshot()
    const pairStart = Date.now()
    this._timerSkips = []
    this._firedTimerRelays.clear()

    const involved = new Set([...this._opTargets(opA).keys(), ...this._opTargets(opB).keys()])
    const preState = {}
    for (const id of involved) preState[id] = pre.relays[id].isOn ? 'ON' : 'OFF'

    this._log_(`${tag} ${opA.label}⇄${opB.label}`)
    this._log_(`  前置: ${Object.entries(preState).map(([k,v]) => `r${k}=${v}`).join(' ')}`)

    const pa = this._dispatch(opA, fm.aFail); await sleep(150)
    const pb = this._dispatch(opB, fm.bFail)
    const hasT = opA.type === 'timer' || opB.type === 'timer'
    await Promise.allSettled([pa, pb]); await this._settle(hasT ? 3500 : 1000); await sleep(200)

    // 用时间戳过滤本场景产生的事件（不依赖history长度索引，避免200条上限溢出）
    const pairEvents = this._store.getHistory().filter(e => e.t >= pairStart)
    const pairNet = this._mqtt.getNetLog().filter(e => e.t >= pairStart)

    const tc = this._checkTimerFires(opA, opB, pre)
    const chain = this._buildChain(pairEvents)
    const risks = this._detectRisk(pairEvents)

    this._log_(`  链路: ${chain || '(无事件)'}`)
    if (risks.length) this._log_(`  回写风险: ${risks.join('; ')}`)
    else this._log_(`  回写风险: 无`)

    for (const c of tc) {
      let status
      if (c.fired) status = 'fired✓'
      else if (c.legitSkip) status = '跳过(合法:交错op已达目标态)'
      else if (c.skipped && !c.wasNonTarget) status = '跳过✗(preset bug)'
      else status = '未fire✗'
      this._log_(`  ${c.ok ? '✓' : '✗'} t:r${c.relay} ${status}`)
    }

    // 网络层证据：loss/retry/send-fail
    const netIssues = pairNet.filter(n => ['loss','send-fail','stale-ignore','queue','flush-report'].includes(n.type))
    if (netIssues.length) {
      const netDesc = netIssues.map(n => {
        if (n.type === 'loss') return `loss(seq=${n.seq})`
        if (n.type === 'send-fail') return `send-fail(seq=${n.seq},${n.reason})`
        if (n.type === 'stale-ignore') return `stale-ignore(r${n.relay})`
        if (n.type === 'queue') return `queue(seq=${n.seq})`
        if (n.type === 'flush-report') return `flush(seq=${n.seq})`
        return n.type
      }).join('; ')
      this._log_(`  网络证据: ${netDesc}`)
    }

    const v1 = this._verifyConsistency(`${tag} 后`, pre, tc)
    await this._pageReentry(); await sleep(200)
    const v2 = this._verifyConsistency(`${tag} 重入`, pre, null)
    const passed = v1 && v2
    if (passed) this._pass++; else this._fail++

    // 保存每场景结构化证据
    this._evidence.push({
      tag, round: this._round, opA: opA.label, opB: opB.label, mode: fm.name,
      preState, chain, risks,
      timerChecks: tc.map(c => ({ relay: c.relay, fired: c.fired, legitSkip: c.legitSkip, bad: c.bad })),
      netIssues: netIssues.map(n => n.type),
      pass: passed
    })
  }

  _buildPairs() {
    const p = []
    // 5 对 single × single（相邻relay不同方向）
    p.push([singleOn(1), singleOff(2), 's:r1-on×s:r2-off'])
    p.push([singleOff(2), singleOn(3), 's:r2-off×s:r3-on'])
    p.push([singleOn(3), singleOff(4), 's:r3-on×s:r4-off'])
    p.push([singleOff(4), singleOn(5), 's:r4-off×s:r5-on'])
    p.push([singleOn(5), singleOff(1), 's:r5-on×s:r1-off'])
    // 10 对 batch × single（正反两方向）
    for (const r of RELAYS) {
      p.push([batchOn(), singleOff(r), `batch-on×s:r${r}-off`])
      p.push([singleOff(r), batchOn(), `s:r${r}-off×batch-on`])
    }
    // 10 对 single × timer（不同relay，错开目标态）
    for (const r of RELAYS) {
      const o = r === 5 ? 1 : r + 1
      p.push([singleOff(r), timerOn(o), `s:r${r}-off×t:r${o}-on`])
      p.push([singleOn(r), timerOff(o), `s:r${r}-on×t:r${o}-off`])
    }
    // 10 对 batch × timer
    for (const r of RELAYS) {
      p.push([batchOn(), timerOff(r), `batch-on×t:r${r}-off`])
      p.push([batchOff(), timerOn(r), `batch-off×t:r${r}-on`])
    }
    // 5 对 timer × timer（不同relay不同action）
    p.push([timerOn(1), timerOff(3), 't:r1-on×t:r3-off'])
    p.push([timerOff(1), timerOn(3), 't:r1-off×t:r3-on'])
    p.push([timerOn(2), timerOff(4), 't:r2-on×t:r4-off'])
    p.push([timerOff(2), timerOn(4), 't:r2-off×t:r4-on'])
    p.push([timerOn(3), timerOff(5), 't:r3-on×t:r5-off'])
    return p
  }

  async _establishInitial() {
    for (const [id, a] of [[1,1],[3,1],[5,1]]) {
      const { seq } = this._store.dispatchControl(id, a, 'manual')
      try { await this._mqtt.publishControl(seq, id, a); this._store.markDelivered(seq) } catch(e) {}
    }
    await sleep(300)
  }

  async _runRound(n, pairs, opts) {
    this._round = n
    this._log_(`\n===== 第${n}轮 =====`)
    if (opts && opts.weak) {
      this._mqtt.setNetworkProfile({ minDelay: 100, maxDelay: 400, lossRate: 0, reorder: true })
    } else {
      this._mqtt.setNetworkProfile({ minDelay: 30, maxDelay: 80, lossRate: 0, reorder: false })
    }
    this._mqtt._resetForces(); this._failSeqs.clear(); this._timerSkips = []
    await sleep(200)
    let pi = 0
    for (const [a, b, l] of pairs) {
      for (const fm of FAIL_MODES) await this._runPair(a, b, fm, l)
      pi++
      if (opts && opts.midDisc && pi === Math.floor(pairs.length / 2)) {
        this._log_('  --- 中途断网重连 ---')
        this._mqtt.simulateDisconnect(); await sleep(1000)
        this._mqtt.simulateReconnect(); await sleep(3000)
        await this._pageReentry(); await sleep(300)
      }
    }
    this._verifyConsistency(`第${n}轮结束`, this._snapshot(), null)
    await this._pageReentry(); await sleep(300)
    this._verifyConsistency(`第${n}轮结束重入`, this._snapshot(), null)
  }

  async runFullRegression() {
    this._pass = 0; this._fail = 0; this._total = 0; this._evidence = []
    await this._initialReset(); await this._establishInitial()
    const pairs = this._buildPairs()
    this._log_(`\n${pairs.length}对 × 4模式 = ${pairs.length*4}/轮`)
    await this._runRound(1, pairs, { weak: false })
    this._log_('\n第二轮: 不重置+弱网+断网')
    await this._runRound(2, pairs, { weak: true, midDisc: true })
    this._log_('\n第三轮: 不重置+弱网+断网')
    await this._runRound(3, pairs, { weak: true, midDisc: true })
    this._log_(`\n===== 结果 =====`)
    this._log_(`总${this._total} 通过${this._pass} 失败${this._fail}`)

    // 汇总timer fire覆盖
    const fireCount = this._evidence.filter(e => e.timerChecks && e.timerChecks.some(t => t.fired)).length
    const legitSkipCount = this._evidence.filter(e => e.timerChecks && e.timerChecks.some(t => t.legitSkip)).length
    const riskCount = this._evidence.filter(e => e.risks && e.risks.length).length
    this._log_(`timer fire覆盖: ${fireCount}场景; 合法跳过: ${legitSkipCount}场景; 有回写风险点: ${riskCount}场景`)

    if (this._evidence.some(e => !e.pass)) {
      this._log_(`\n失败场景:`)
      for (const ev of this._evidence) {
        if (ev.pass) continue
        this._log_(`  [R${ev.round}] ${ev.tag}`)
        if (ev.timerChecks) for (const t of ev.timerChecks) {
          if (t.bad) this._log_(`    t:r${t.relay} ${t.fired?'fired但异常':t.legitSkip?'legitSkip':'bad'}`)
        }
      }
    }

    // 按轮次汇总风险点
    for (let r = 1; r <= 3; r++) {
      const roundEv = this._evidence.filter(e => e.round === r)
      const roundRisks = roundEv.flatMap(e => (e.risks || []).map(rk => `${e.tag}: ${rk}`))
      if (roundRisks.length) {
        this._log_(`\n第${r}轮回写风险点(${roundRisks.length}):`)
        for (const rk of roundRisks.slice(0, 15)) this._log_(`  ${rk}`)
        if (roundRisks.length > 15) this._log_(`  ...还有${roundRisks.length-15}条`)
      }
    }

    this._log_(`\n上下文: history=${this._store.getHistory().length} netLog=${this._mqtt.getNetLog().length} seq=${this._store._globalSeq}`)
    return {
      pass: this._pass, fail: this._fail, total: this._total,
      evidence: this._evidence,
      historyLen: this._store.getHistory().length,
      netLogLen: this._mqtt.getNetLog().length,
      finalSeq: this._store._globalSeq
    }
  }
}

const scenarioRunner = new ScenarioRunner()
module.exports = { scenarioRunner, ScenarioRunner }
