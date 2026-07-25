/**
 * MQTT 服务层
 *
 * 职责：
 * 1. 模拟 MQTT 连接/断开/收发（保持现有模拟链路，不引入额外消息库）
 * 2. 模拟弱网环境：可配置延迟、丢包率、乱序，支持确定性 forceNextFail/forceDelay
 * 3. 所有出站指令携带 store 分配的 seq，入站状态回报也携带 seq
 * 4. Promise resolve 只代表"指令已送达设备侧并被执行"，resolve 后
 *    保证触发 onDeviceReport（断网时入队列，重连后立即补发）
 * 5. 重连时模拟设备重新上报真实物理状态，不回写本地缓存
 * 6. requestStateSync() 主动向设备查询当前全量状态
 * 7. _netLog 记录所有网络事件（发送/延迟/丢包/重连/同步），最大 200 条
 */

const CONFIG = {
  productKey: 'a1XXXXXX',
  deviceName: 'relay_device_01',
  deviceSecret: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  regionId: 'cn-shanghai',
  get brokerUrl() {
    return `wss://${this.productKey}.iot-as-mqtt.${this.regionId}.aliyuncs.com`
  },
  get topics() {
    return {
      propertyPost: `/${this.productKey}/${this.deviceName}/user/update`,
      propertySet: `/${this.productKey}/${this.deviceName}/user/set`,
      propertyGet: `/${this.productKey}/${this.deviceName}/user/get`
    }
  }
}

const DEFAULT_NETWORK_PROFILE = {
  minDelay: 200,
  maxDelay: 500,
  lossRate: 0.05,
  reorder: true
}

const MAX_NET_LOG = 200

class MqttService {
  constructor() {
    this.client = null
    this.connected = false
    this.simulationMode = true

    this.onConnectionChange = null
    this.onDeviceReport = null
    this.onError = null

    this._heartbeatTimer = null
    this._connectPromise = null
    this._queuedReports = []
    this._forceFailCount = 0
    this._forceDelay = 0
    this._forceFailSeqs = new Set()
    this._netLog = []
    this._netLogListeners = new Set()
    this._initDeviceState()
    this._networkProfile = { ...DEFAULT_NETWORK_PROFILE }
  }

  _initDeviceState() {
    this._deviceState = { RelaySwitch_1: 0, RelaySwitch_2: 0, RelaySwitch_3: 0, RelaySwitch_4: 0, RelaySwitch_5: 0 }
    this._deviceLastSeq = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  }

  _netLog_(type, detail) {
    const entry = { type, ...detail, t: Date.now() }
    this._netLog.push(entry)
    if (this._netLog.length > MAX_NET_LOG) this._netLog.shift()
    this._netLogListeners.forEach(fn => {
      try { fn([...this._netLog]) } catch (e) {}
    })
  }

  getNetLog() { return [...this._netLog] }

  subscribeNetLog(listener) {
    this._netLogListeners.add(listener)
    listener([...this._netLog])
    return () => { this._netLogListeners.delete(listener) }
  }

  clearNetLog() {
    this._netLog = []
    this._netLogListeners.forEach(fn => fn([]))
  }

  forceNextFail(count) {
    this._forceFailCount += count
  }

  forceFailSeq(seq) {
    this._forceFailSeqs.add(seq)
  }

  forceDelay(ms) {
    this._forceDelay = ms
  }

  _resetForces() {
    this._forceFailCount = 0
    this._forceDelay = 0
    this._forceFailSeqs.clear()
  }

  setNetworkProfile(profile) {
    this._networkProfile = { ...this._networkProfile, ...profile }
  }

  getNetworkProfile() { return { ...this._networkProfile } }

  connect() {
    if (this.connected) return Promise.resolve()
    if (this._connectPromise) return this._connectPromise
    if (this.simulationMode) {
      this._connectPromise = this._connectSimulation()
        .finally(() => { this._connectPromise = null })
      return this._connectPromise
    }
  }

  _connectSimulation() {
    this._netLog_('connecting', {})
    return new Promise(resolve => {
      setTimeout(() => {
        this.connected = true
        this.onConnectionChange?.(true)
        this._netLog_('connected', {})

        this._flushQueuedReports()

        setTimeout(() => {
          this._reportDeviceState(0)
        }, 500)

        this._heartbeatTimer = setInterval(() => {
          if (this.connected) {
            this._netLog_('heartbeat', {})
          }
        }, 30000)

        resolve()
      }, 1000)
    })
  }

  _reportDeviceState(seq) {
    if (!this.connected) {
      this._queuedReports.push({ seq, fullState: true })
      return
    }

    const relays = {}
    for (let i = 1; i <= 5; i++) {
      relays[i] = { isOn: this._deviceState[`RelaySwitch_${i}`] === 1 }
    }

    this._netLog_('report', { seq, fullState: true, relays: Object.fromEntries(Object.entries(relays).map(([k, v]) => [k, v.isOn])) })
    this.onDeviceReport?.({ seq, relays, online: true })
  }

  _dispatchReport(report) {
    if (this.connected) {
      const relayStates = {}
      if (report.relays) {
        Object.keys(report.relays).forEach(id => { relayStates[id] = report.relays[id].isOn })
      }
      this._netLog_('report', { seq: report.seq, relays: relayStates })
      this.onDeviceReport?.(report)
    } else {
      this._queuedReports.push(report)
      this._netLog_('queue', { seq: report.seq })
    }
  }

  _flushQueuedReports() {
    while (this._queuedReports.length > 0) {
      const report = this._queuedReports.shift()
      if (report.fullState) {
        const relays = {}
        for (let i = 1; i <= 5; i++) {
          relays[i] = { isOn: this._deviceState[`RelaySwitch_${i}`] === 1 }
        }
        this._netLog_('flush-report', { seq: report.seq, fullState: true })
        this.onDeviceReport?.({ seq: report.seq, relays, online: true })
      } else {
        this._netLog_('flush-report', { seq: report.seq })
        this.onDeviceReport?.(report)
      }
    }
  }

  requestStateSync() {
    if (!this.connected) return Promise.resolve()
    this._netLog_('sync-request', {})
    return new Promise(resolve => {
      const delay = 100 + Math.random() * 200
      setTimeout(() => {
        if (this.connected) {
          this._reportDeviceState(0)
        }
        resolve()
      }, delay)
    })
  }

  publishControl(seq, relayId, action) {
    if (this.simulationMode) {
      return this._publishSimulation(seq, { [relayId]: action })
    }
  }

  publishBatchControl(seq, action) {
    if (this.simulationMode) {
      const targets = {}
      for (let i = 1; i <= 5; i++) targets[i] = action
      return this._publishSimulation(seq, targets)
    }
  }

  _publishSimulation(seq, targets) {
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        this._netLog_('send-skip', { seq, reason: 'not connected' })
        reject(new Error('MQTT 未连接'))
        return
      }

      const { minDelay, maxDelay, lossRate, reorder } = this._networkProfile
      let delay
      if (this._forceDelay > 0) {
        delay = this._forceDelay
        this._forceDelay = 0
      } else {
        delay = minDelay + Math.random() * (maxDelay - minDelay)
        if (reorder) delay = delay * (0.3 + Math.random() * 1.7)
      }

      const targetStr = Object.entries(targets).map(([id, a]) => `r${id}=${a}`).join(',')
      this._netLog_('send', { seq, targets: targetStr, delay: Math.round(delay) })

      setTimeout(() => {
        if (!this.connected) {
          this._netLog_('send-fail', { seq, reason: 'disconnected during delay' })
          reject(new Error('连接已断开'))
          return
        }

        let shouldFail = false
        if (this._forceFailSeqs.has(seq)) {
          shouldFail = true
          this._forceFailSeqs.delete(seq)
        } else if (this._forceFailCount > 0) {
          shouldFail = true
          this._forceFailCount -= 1
        } else if (Math.random() < lossRate) {
          shouldFail = true
        }

        if (shouldFail) {
          this._netLog_('loss', { seq })
          reject(new Error('指令发送失败（网络丢包），请重试'))
          return
        }

        const appliedTargets = {}
        Object.keys(targets).forEach(id => {
          const numId = Number(id)
          if (seq > this._deviceLastSeq[numId]) {
            this._deviceLastSeq[numId] = seq
            this._deviceState[`RelaySwitch_${id}`] = targets[id]
            appliedTargets[id] = targets[id]
          } else {
            this._netLog_('stale-ignore', { seq, relay: numId, deviceLastSeq: this._deviceLastSeq[numId] })
          }
        })

        this._netLog_('executed', { seq, applied: Object.entries(appliedTargets).map(([id, a]) => `r${id}=${a}`).join(',') })

        if (Object.keys(appliedTargets).length > 0) {
          const relays = {}
          Object.keys(appliedTargets).forEach(id => {
            relays[id] = { isOn: appliedTargets[id] === 1 }
          })
          this._dispatchReport({ seq, relays, online: true })
        }

        resolve(true)
      }, delay)
    })
  }

  simulateDisconnect() {
    if (!this.simulationMode) return
    this.connected = false
    clearInterval(this._heartbeatTimer)
    this._heartbeatTimer = null
    this.onConnectionChange?.(false)
    this._netLog_('disconnected', {})
  }

  simulateReconnect() {
    if (!this.simulationMode) return
    if (this.connected) return
    this._netLog_('reconnecting', {})

    setTimeout(() => {
      this.connected = true
      this.onConnectionChange?.(true)
      this._netLog_('reconnected', {})

      this._flushQueuedReports()

      setTimeout(() => {
        if (this.connected) {
          this._reportDeviceState(0)
        }
      }, 800)
    }, 1500)
  }

  setWeakNetwork(enabled) {
    if (enabled) {
      this._networkProfile = { minDelay: 800, maxDelay: 3000, lossRate: 0.4, reorder: true }
    } else {
      this._networkProfile = { ...DEFAULT_NETWORK_PROFILE }
    }
    this._netLog_('profile', { enabled, ...this._networkProfile })
  }

  disconnect() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer)
      this._heartbeatTimer = null
    }
    this._connectPromise = null
    if (this.simulationMode) {
      this.connected = false
      this.onConnectionChange?.(false)
    }
  }
}

const mqttService = new MqttService()
module.exports = { mqttService, CONFIG }
