/**
 * MQTT 服务层 — 确定性弱网模拟
 *
 * 核心设计：
 * 1. 设备状态 (_deviceState + _deviceSeq) 独立维护，每次变更自增 seq
 * 2. 网络行为完全脚本化：通过 _networkRules 队列控制每条指令的去向
 *    - 'drop': 丢弃该指令（模拟丢包，reject）
 *    - 'delay': 延迟指定 ms 后才送达/回执
 *    - 'offlineChange': 在断开时模拟设备状态被外部改变
 * 3. 预设场景 (runScenario) 一键触发，结果完全可复现
 * 4. requestFullState()：主动推送全量状态（页面重进/重连用）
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

let msgIdCounter = 0
function genMsgId() { return `msg_${Date.now()}_${++msgIdCounter}` }

class MqttService {
  constructor() {
    this.client = null
    this.connected = false
    this.simulationMode = true
    this.onStatusChange = null
    this.onConnectionChange = null
    this.onError = null
    this._heartbeatTimer = null
    this._deviceSeq = 0
    this._deviceState = {
      RelaySwitch_1: 0, RelaySwitch_2: 0, RelaySwitch_3: 0,
      RelaySwitch_4: 0, RelaySwitch_5: 0, Online: true
    }
    this._pendingTimers = new Set()
    this._networkRules = []
    this._currentScenario = null
  }

  /* ==================== 连接管理 ==================== */

  connect() {
    if (this.simulationMode) return this._connectSim()
    return new Promise((resolve, reject) => {
      try {
        wx.connectSocket({ url: CONFIG.brokerUrl, protocols: ['mqtt'],
          success: () => console.log('[MQTT] WS 请求已发送'),
          fail: (err) => { this.onError?.('连接失败'); reject(err) }
        })
        wx.onSocketOpen(() => { this.connected = true; this.onConnectionChange?.(true); resolve() })
        wx.onSocketMessage((res) => { try { this._handleMessage(JSON.parse(res.data)) } catch (e) {} })
        wx.onSocketClose(() => { this.connected = false; this.onConnectionChange?.(false) })
        wx.onSocketError((err) => this.onError?.(err.errMsg || '连接错误'))
      } catch (err) {
        this.onError?.('MQTT 初始化失败'); reject(err)
      }
    })
  }

  _connectSim() {
    return new Promise((resolve) => {
      setTimeout(() => {
        this.connected = true
        this._deviceState.Online = true
        this.onConnectionChange?.(true)
        setTimeout(() => this._pushState(true), 500)
        this._heartbeatTimer = setInterval(() => {}, 30000)
        resolve()
      }, 800)
    })
  }

  /* ==================== 指令下发 ==================== */

  publishControl(relayId, action, duration = 0) {
    const payload = {
      id: genMsgId(), version: '1.0',
      params: { [`RelaySwitch_${relayId}`]: action, [`TimerDuration_${relayId}`]: duration },
      method: 'thing.service.property.set'
    }
    if (this.simulationMode) return this._pubSim('single', relayId, action, payload)
    return new Promise((resolve, reject) => {
      if (!this.connected) { reject(new Error('MQTT 未连接')); return }
      wx.sendSocketMessage({
        data: JSON.stringify(payload),
        success: () => resolve(true),
        fail: (err) => reject(err)
      })
    })
  }

  publishBatchControl(action) {
    const params = {}
    for (let i = 1; i <= 5; i++) params[`RelaySwitch_${i}`] = action
    const payload = { id: genMsgId(), version: '1.0', params, method: 'thing.service.property.set' }
    if (this.simulationMode) return this._pubSim('batch', 0, action, payload)
    return new Promise((resolve, reject) => {
      if (!this.connected) { reject(new Error('MQTT 未连接')); return }
      wx.sendSocketMessage({
        data: JSON.stringify(payload),
        success: () => resolve(true),
        fail: (err) => reject(err)
      })
    })
  }

  _pubSim(type, relayId, action, payload) {
    return new Promise((resolve, reject) => {
      if (!this.connected) { reject(new Error('MQTT 未连接')); return }

      const rule = this._networkRules.length > 0 ? this._networkRules.shift() : null
      const delay = rule && rule.delay ? rule.delay : 300

      const timer = setTimeout(() => {
        this._pendingTimers.delete(timer)

        if (!this.connected) {
          reject(new Error('连接已断开，指令未送达'))
          return
        }

        if (rule && rule.drop) {
          reject(new Error('指令发送失败（模拟丢包）'))
          return
        }

        if (type === 'single') {
          this._deviceState[`RelaySwitch_${relayId}`] = action
          this._deviceSeq++
          this._pushState(false)
        } else {
          for (let i = 1; i <= 5; i++) this._deviceState[`RelaySwitch_${i}`] = action
          this._deviceSeq++
          this._pushState(true)
        }
        resolve(true)
      }, delay)

      this._pendingTimers.add(timer)
    })
  }

  /* ==================== 状态上报 ==================== */

  _pushState(full) {
    this.onStatusChange?.({ ...this._deviceState, _seq: this._deviceSeq, _full: full })
  }

  _handleMessage(payload) {
    if (payload.params) this.onStatusChange?.(payload.params)
  }

  requestFullState() {
    if (!this.simulationMode || !this.connected) return
    setTimeout(() => {
      if (this.connected) this._pushState(true)
    }, 200)
  }

  /* ==================== 确定性弱网场景控制 ==================== */

  /**
   * 添加网络规则：下一条指令将被丢弃
   */
  dropNextCommand(delay = 300) {
    this._networkRules.push({ drop: true, delay })
  }

  /**
   * 添加网络规则：下一条指令延迟送达
   */
  delayNextCommand(ms) {
    this._networkRules.push({ drop: false, delay: ms })
  }

  /**
   * 模拟断开（可附带离线状态变更）
   * @param {object} [offlineChanges] - { RelaySwitch_N: 0/1 } 断开期间的外部变更
   */
  simulateDisconnect(offlineChanges) {
    if (!this.simulationMode) return
    this.connected = false
    this._deviceState.Online = false
    this.onConnectionChange?.(false)

    if (offlineChanges && typeof offlineChanges === 'object') {
      for (const key of Object.keys(offlineChanges)) {
        if (key in this._deviceState) {
          this._deviceState[key] = offlineChanges[key]
        }
      }
      this._deviceSeq++
    }
  }

  /**
   * 模拟重连
   * @param {number} [delay=1200] 重连延迟 ms
   */
  simulateReconnect(delay = 1200) {
    if (!this.simulationMode) return
    setTimeout(() => {
      this.connected = true
      this._deviceState.Online = true
      this.onConnectionChange?.(true)
      setTimeout(() => this._pushState(true), 300)
    }, delay)
  }

  /**
   * 直接设置设备状态（模拟外部物理操作），不经过指令通道
   */
  setDeviceState(relayId, value) {
    if (!this.simulationMode) return
    this._deviceState[`RelaySwitch_${relayId}`] = value ? 1 : 0
    this._deviceSeq++
    if (this.connected) {
      this._pushState(false)
    }
  }

  /* ==================== 预设场景（一键可复现） ==================== */

  /**
   * 场景 A: 定时关闭倒计时到点时断网 → 重连后补发
   * 步骤：
   * 1. 先开启继电器1
   * 2. 设定时5秒后关闭
   * 3. 3秒后断开（倒计时继续）
   * 4. 2秒后倒计时到点，指令离线排队
   * 5. 1.5秒后重连，全量上报，指令补发
   */
  runScenario_timerOffline() {
    console.log('[场景] A: 定时到点断网→重连补发')
    this._deviceState.RelaySwitch_1 = 0
    this._deviceSeq++
    this._networkRules = []
    this.connected = true
    this._deviceState.Online = true
    this.onConnectionChange?.(true)
    setTimeout(() => this._pushState(true), 200)
  }

  /**
   * 场景 B: 批量关闭后立刻单路开启 → 批量先完成，单路不被吞
   */
  runScenario_batchThenSingle() {
    console.log('[场景] B: 批量关闭→立即单路开启1→旧回包不吞新意图')
    for (let i = 1; i <= 5; i++) this._deviceState[`RelaySwitch_${i}`] = 1
    this._deviceSeq++
    this._networkRules = [
      { drop: false, delay: 2000 },
      { drop: false, delay: 300 }
    ]
    this.connected = true
    this._deviceState.Online = true
    this.onConnectionChange?.(true)
    setTimeout(() => this._pushState(true), 200)
  }

  /**
   * 场景 C: 指令丢包 → 自动重试 → 最终成功
   */
  runScenario_packetLoss() {
    console.log('[场景] C: 指令丢包→自动重试→成功')
    for (let i = 1; i <= 5; i++) this._deviceState[`RelaySwitch_${i}`] = 0
    this._deviceSeq++
    this._networkRules = [
      { drop: true, delay: 300 },
      { drop: false, delay: 300 }
    ]
    this.connected = true
    this._deviceState.Online = true
    this.onConnectionChange?.(true)
    setTimeout(() => this._pushState(true), 200)
  }

  /**
   * 场景 D: 断连期间设备被物理改变 → 重连全量上报 → 调和正确
   */
  runScenario_offlineExternalChange() {
    console.log('[场景] D: 离线外部改变→重连全量为准')
    for (let i = 1; i <= 5; i++) this._deviceState[`RelaySwitch_${i}`] = 0
    this._deviceSeq++
    this._networkRules = []
    this.connected = true
    this._deviceState.Online = true
    this.onConnectionChange?.(true)
    setTimeout(() => this._pushState(true), 200)
  }

  /**
   * 场景 E: 同一路继电器，开指令已发送→断线→设备被物理关回→
   *         重连全量上报(关)→旧开意图不回写→设备保持关→新操作才能开
   * 初始：全关，网络规则无丢包
   */
  runScenario_sameRelayOfflineChange() {
    console.log('[场景] E: 同一路离线改回→重连不回写旧意图')
    for (let i = 1; i <= 5; i++) this._deviceState[`RelaySwitch_${i}`] = 0
    this._deviceSeq = 0
    this._networkRules = []
    this.connected = true
    this._deviceState.Online = true
    this.onConnectionChange?.(true)
    setTimeout(() => this._pushState(true), 200)
  }

  /* ==================== 断开 ==================== */

  disconnect() {
    if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null }
    if (this.simulationMode) {
      this.connected = false
      this._deviceState.Online = false
      this.onConnectionChange?.(false)
    } else {
      wx.closeSocket({ success: () => console.log('[MQTT] 已断开') })
    }
  }
}

const mqttService = new MqttService()
module.exports = { mqttService, CONFIG }
