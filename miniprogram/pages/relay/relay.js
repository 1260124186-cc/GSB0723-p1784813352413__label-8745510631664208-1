/**
 * 继电器控制面板 - 薄 UI 层
 *
 * 只做三件事：
 * 1. 桥接 MQTT ↔ 状态机
 * 2. 订阅快照 setData 渲染
 * 3. 转发用户交互
 */

const { mqttService } = require('../../utils/mqttService')
const { getStateMachine } = require('../../utils/relayStateMachine')

Page({
  data: {
    isConnected: false,
    isConnecting: false,
    globalLoading: false,
    relays: [],
    connectionClass: 'disconnected',
    connectionText: '已断开',
    onlineCount: 0,
    activeCount: 0,
    allOn: false,
    allOff: true,
    scenarioActive: ''
  },

  _sm: null,
  _unsubState: null,
  _unsubCmd: null,

  onLoad() {
    this._sm = getStateMachine()
    this._bindMqtt()

    if (mqttService.connected) {
      this._sm.setConnected(true)
      this.setData({ isConnected: true, connectionClass: 'connected', connectionText: '已连接' })
    } else {
      this._sm.setConnected(false)
    }

    this._sm.syncForNewView()
    this._bindSm()

    if (mqttService.connected) {
      mqttService.requestFullState()
    } else {
      this.initConnection()
    }
  },

  onUnload() { this._cleanup() },

  _bindSm() {
    this._unsubState = this._sm.onStateChange((snap) => {
      this.setData({
        relays: snap.relays,
        onlineCount: snap.onlineCount,
        activeCount: snap.activeCount,
        allOn: snap.allOn,
        allOff: snap.allOff
      })
    })
    this._unsubCmd = this._sm.onOutgoingCommand((cmd) => { this._send(cmd) })
  },

  _bindMqtt() {
    mqttService.onConnectionChange = (connected) => {
      this._sm.setConnected(connected)
      this.setData({
        isConnected: connected,
        connectionClass: connected ? 'connected' : 'disconnected',
        connectionText: connected ? '已连接' : '已断开'
      })
      if (!connected) {
        wx.showToast({ title: '设备连接已断开', icon: 'none', duration: 3000 })
      } else {
        mqttService.requestFullState()
      }
    }
    mqttService.onStatusChange = (state) => { this._sm.handleDeviceReport(state) }
    mqttService.onError = (msg) => { wx.showToast({ title: '连接错误: ' + msg, icon: 'none', duration: 5000 }) }
  },

  async initConnection() {
    if (mqttService.connected) return
    if (this.data.isConnecting) return
    this.setData({ isConnecting: true, connectionClass: 'connecting', connectionText: '连接中...' })
    try { await mqttService.connect() } catch (e) {
      wx.showToast({ title: '连接失败', icon: 'none', duration: 5000 })
    } finally { this.setData({ isConnecting: false }) }
  },

  async _send(cmd) {
    try {
      if (cmd.type === 'single') await mqttService.publishControl(cmd.relayId, cmd.action)
      else if (cmd.type === 'batch') await mqttService.publishBatchControl(cmd.action)
    } catch (e) {
      console.warn('[页面] 发送失败:', e.message)
      this._sm.notifyCommandFailed(cmd)
      wx.showToast({ title: '网络较弱，将自动重试', icon: 'none', duration: 2000 })
    }
  },

  /* ==================== 用户交互 ==================== */

  handleControl(e) {
    const { relayId, action } = e.currentTarget.dataset
    this._sm.controlImmediate(parseInt(relayId), parseInt(action))
  },

  onTimerInput(e) {
    this._sm.setInputSeconds(parseInt(e.currentTarget.dataset.relayId), parseInt(e.detail.value) || 0)
  },

  handleTimerControl(e) {
    const { relayId, action } = e.currentTarget.dataset
    const id = parseInt(relayId), act = parseInt(action)
    const r = this._sm.getRelay(id)
    const res = this._sm.controlTimed(id, act, r.inputSeconds)
    if (!res.success) {
      if (res.reason === 'invalid_seconds') wx.showToast({ title: '请输入有效时长', icon: 'none' })
      else if (res.reason === 'too_long') wx.showToast({ title: '不能超过24小时', icon: 'none' })
      return
    }
    wx.showToast({ title: `${r.inputSeconds}秒后${act === 1 ? '开启' : '关闭'}`, icon: 'none', duration: 2000 })
  },

  handleClearTimer(e) {
    this._sm.cancelTimer(parseInt(e.currentTarget.dataset.relayId))
    wx.showToast({ title: '定时已取消', icon: 'none' })
  },

  turnAllOn() {
    this.setData({ globalLoading: true })
    this._sm.controlBatch(1)
    setTimeout(() => this.setData({ globalLoading: false }), 1000)
  },

  turnAllOff() {
    this.setData({ globalLoading: true })
    this._sm.controlBatch(0)
    setTimeout(() => this.setData({ globalLoading: false }), 1000)
  },

  /* ==================== 确定性弱网场景（调试用） ==================== */

  _scenarioStart(name) {
    const duration = name === 'A' ? 12000 : 8000
    this.setData({ scenarioActive: name })
    setTimeout(() => this.setData({ scenarioActive: '' }), duration)
  },

  // 场景A: 定时→断网→定时到点时离线→重连不自动执行→设备保持原状态
  scenarioA() {
    this._scenarioStart('A')
    mqttService.runScenario_timerOffline()
    setTimeout(() => {
      this._sm.controlImmediate(1, 1)
    }, 500)
    setTimeout(() => {
      this._sm.controlTimed(1, 0, 5)
    }, 1500)
    setTimeout(() => {
      // t=4.5s 断网（倒计时剩~2s），断线清desiredState保定时器
      mqttService.simulateDisconnect()
    }, 4500)
    setTimeout(() => {
      // t=8s 重连，定时在离线期间到点被作废→全量上报relay1=1→不补发→保持开
      mqttService.simulateReconnect()
    }, 8000)
    setTimeout(() => {
      // t=10s 用户重新手动关（恢复在线后的新操作才下发）
      this._sm.controlImmediate(1, 0)
    }, 10000)
  },

  // 场景B: 批量关闭→立即单路开启1（批量延迟2s回执）
  scenarioB() {
    this._scenarioStart('B')
    mqttService.runScenario_batchThenSingle()
    setTimeout(() => {
      this._sm.controlBatch(0)
      setTimeout(() => this._sm.controlImmediate(1, 1), 100)
    }, 500)
  },

  // 场景C: 指令丢包→重试成功（连接未断）
  scenarioC() {
    this._scenarioStart('C')
    mqttService.runScenario_packetLoss()
    setTimeout(() => {
      this._sm.controlImmediate(1, 1)
    }, 500)
  },

  // 场景D: 断连外部改变→重连全量为准（断线作废旧意图）
  scenarioD() {
    this._scenarioStart('D')
    mqttService.runScenario_offlineExternalChange()
    setTimeout(() => {
      this._sm.controlImmediate(1, 1)
    }, 500)
    setTimeout(() => {
      // 断网（清desiredState），同时物理操作2/3开
      mqttService.simulateDisconnect({ RelaySwitch_2: 1, RelaySwitch_3: 1 })
    }, 1500)
    setTimeout(() => {
      // 重连全量：1=0(开指令丢失但断线作废不补发), 2=1, 3=1
      mqttService.simulateReconnect()
    }, 3500)
  },

  // 场景E: 同一路开指令后断线→设备被物理关回→重连不回写旧开意图→保持关→新操作才开
  scenarioE() {
    this._scenarioStart('E')
    mqttService.runScenario_sameRelayOfflineChange()
    setTimeout(() => {
      // 用户开relay1（指令在途）
      this._sm.controlImmediate(1, 1)
    }, 500)
    setTimeout(() => {
      // 断网：清desiredState；同时设备被物理关回0（指令没到）
      mqttService.simulateDisconnect({ RelaySwitch_1: 0 })
    }, 1000)
    setTimeout(() => {
      // 重连全量：relay1=0→不补发（旧意图已作废）→保持关
      mqttService.simulateReconnect()
    }, 3000)
    setTimeout(() => {
      // 用户重新开（新操作才下发）
      this._sm.controlImmediate(1, 1)
    }, 5000)
  },

  // 手动断/连
  simulateDisconnect() { mqttService.simulateDisconnect() },
  simulateReconnect() { mqttService.simulateReconnect() },

  _cleanup() {
    if (this._unsubState) { this._unsubState(); this._unsubState = null }
    if (this._unsubCmd) { this._unsubCmd(); this._unsubCmd = null }
    mqttService.onConnectionChange = null
    mqttService.onStatusChange = null
    mqttService.onError = null
  }
})
