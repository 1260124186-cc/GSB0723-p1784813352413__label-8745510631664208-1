/**
 * 继电器控制主页面（渲染层）
 *
 * 设计原则：页面只负责「渲染 + 采集用户输入」，不掺杂状态机与定时逻辑。
 * - 权威状态、序号仲裁 → RelayStateMachine
 * - 本地倒计时 → TimerManager
 * - 指令编排 / 重试 / 冲突仲裁 → RelayController
 *
 * 页面通过 controller.onChange 拿到「视图模型」后，合并进 data.relays 做渲染；
 * 通过 controller.onNotify 把提示转成 wx.showToast。
 * data.relays 里只保留纯 UI 字段（inputSeconds/loading），其余全部来自视图模型。
 */
const { mqttService } = require('../../utils/mqttService')
const { RelayController } = require('../../utils/relayController')

Page({
  data: {
    isConnected: false,
    isConnecting: false,
    globalLoading: false,
    // 首屏门控：是否已拿到设备权威快照。false 时页面显示「同步中」占位，
    // 绝不渲染继电器的开关真伪（避免重进/弱网首屏出现假的全关）。
    synced: false,
    relays: [
      { id: 1, name: '继电器 1', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, loadingAction: null, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 2, name: '继电器 2', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, loadingAction: null, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 3, name: '继电器 3', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, loadingAction: null, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 4, name: '继电器 4', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, loadingAction: null, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 5, name: '继电器 5', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, loadingAction: null, inputSeconds: 30, formattedCountdown: '00:00' }
    ],
    connectionClass: 'disconnected',
    connectionText: '已断开',
    onlineCount: 0,
    activeCount: 0,
    allOn: false,
    allOff: true
  },

  /** @type {RelayController|null} */
  controller: null,

  onLoad() {
    // UI 本地状态（不属于设备权威状态，故不进状态机）：秒数输入、按钮 loading
    this._uiLocal = {}
    this.data.relays.forEach(r => {
      this._uiLocal[r.id] = { inputSeconds: r.inputSeconds, loading: false, loadingAction: null }
    })

    this.controller = new RelayController({
      mqtt: mqttService,
      onChange: (vm) => this.renderViewModel(vm),
      onNotify: (n) => this.notify(n)
    })

    this.initConnection()
  },

  onUnload() {
    if (this.controller) this.controller.destroy()
  },

  /** 建立连接。 */
  async initConnection() {
    this.setData({ isConnecting: true, connectionClass: 'connecting', connectionText: '连接中...' })
    try {
      await this.controller.connect()
    } catch (err) {
      wx.showToast({ title: '连接阿里云 IoT 失败', icon: 'none', duration: 5000 })
    } finally {
      this.setData({ isConnecting: false })
    }
  },

  /**
   * 把控制层的视图模型合并进页面 data（仅渲染，不含任何业务判断）。
   */
  renderViewModel(vm) {
    const relays = this.data.relays.map((old, i) => {
      const next = vm.relays[i]
      const ui = this._uiLocal[next.id] || {}
      return {
        ...old,
        isOn: next.isOn,
        isOnline: next.isOnline,
        countdown: next.countdown,
        timerSeconds: next.timerSeconds,
        timerType: next.timerType,
        formattedCountdown: next.formattedCountdown,
        // UI 本地字段保留
        inputSeconds: ui.inputSeconds != null ? ui.inputSeconds : old.inputSeconds,
        loading: ui.loading || false,
        loadingAction: ui.loadingAction != null ? ui.loadingAction : null
      }
    })

    this.setData({
      isConnected: vm.isConnected,
      synced: vm.synced,
      connectionClass: vm.isConnected ? 'connected' : 'disconnected',
      connectionText: vm.isConnected ? (vm.synced ? '已连接' : '同步中...') : '已断开',
      relays,
      onlineCount: vm.onlineCount,
      activeCount: vm.activeCount,
      allOn: vm.allOn,
      allOff: vm.allOff
    })
  },

  /** 统一提示 → toast。 */
  notify({ level, text }) {
    wx.showToast({
      title: text,
      icon: level === 'success' ? 'success' : 'none',
      duration: level === 'success' ? 2000 : 3000
    })
  },

  /** 设置某路按钮 loading（纯 UI）。 */
  _setLoading(relayId, loading, action) {
    const ui = this._uiLocal[relayId]
    if (ui) { ui.loading = loading; ui.loadingAction = loading ? action : null }
    const idx = this.data.relays.findIndex(r => r.id === relayId)
    if (idx !== -1) {
      this.setData({
        [`relays[${idx}].loading`]: loading,
        [`relays[${idx}].loadingAction`]: loading ? action : null
      })
    }
  },

  /** 即时控制。 */
  async handleControl(e) {
    const { relayId, action } = e.currentTarget.dataset
    const actionNum = parseInt(action)
    this._setLoading(relayId, true, actionNum)
    try {
      await this.controller.controlRelay(relayId, actionNum)
    } finally {
      this._setLoading(relayId, false, actionNum)
    }
  },

  /** 定时输入变化（纯 UI 本地）。 */
  onTimerInput(e) {
    const { relayId } = e.currentTarget.dataset
    const value = parseInt(e.detail.value) || 0
    if (this._uiLocal[relayId]) this._uiLocal[relayId].inputSeconds = value
    const idx = this.data.relays.findIndex(r => r.id === relayId)
    if (idx !== -1) this.setData({ [`relays[${idx}].inputSeconds`]: value })
  },

  /** 定时控制。 */
  handleTimerControl(e) {
    const { relayId, action } = e.currentTarget.dataset
    const actionNum = parseInt(action)
    const ui = this._uiLocal[relayId] || {}
    const seconds = ui.inputSeconds
    const err = this.controller.startTimer(relayId, actionNum, seconds)
    if (err) {
      wx.showToast({ title: err, icon: 'none' })
      return
    }
    wx.showToast({ title: `${seconds} 秒后${actionNum === 1 ? '开启' : '关闭'}`, icon: 'none', duration: 2000 })
  },

  /** 取消定时。 */
  handleClearTimer(e) {
    const { relayId } = e.currentTarget.dataset
    this.controller.cancelTimer(relayId)
    wx.showToast({ title: '定时已取消', icon: 'none' })
  },

  /** 全部开启。 */
  async turnAllOn() {
    this.setData({ globalLoading: true })
    try {
      await this.controller.batchControl(1)
    } finally {
      this.setData({ globalLoading: false })
    }
  },

  /** 全部关闭。 */
  async turnAllOff() {
    this.setData({ globalLoading: true })
    try {
      await this.controller.batchControl(0)
    } finally {
      this.setData({ globalLoading: false })
    }
  },

  /** 模拟断开（测试用）。 */
  simulateDisconnect() {
    mqttService.simulateDisconnect()
  },

  /** 模拟重连（测试用）。 */
  simulateReconnect() {
    mqttService.simulateReconnect()
  }
})
