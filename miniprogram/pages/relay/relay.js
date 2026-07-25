/**
 * 继电器控制面板 - 页面层（纯渲染 + 事件转发）
 */
const app = getApp()

Page({
  data: {
    isConnected: false,
    isConnecting: false,
    weakNetwork: false,
    globalLoading: false,
    relays: [],
    onlineCount: 0,
    activeCount: 0,
    allOn: false,
    allOff: true,
    connectionClass: 'disconnected',
    connectionText: '已断开',
    history: [],
    netLog: [],
    scenarioLog: []
  },

  _unsubStore: null,
  _unsubTimer: null,
  _unsubHistory: null,
  _unsubNetLog: null,
  _inputSeconds: { 1: 30, 2: 30, 3: 30, 4: 30, 5: 30 },

  onLoad() {
    const { mqttService, relayStore, timerManager, scenarioRunner } = app.globalData
    this.mqttService = mqttService
    this.relayStore = relayStore
    this.timerManager = timerManager
    this.scenarioRunner = scenarioRunner

    this._unsubStore = relayStore.subscribe(s => this._renderFromSnapshot(s))
    this._unsubTimer = timerManager.subscribe(() => this._renderFromSnapshot(relayStore.getSnapshot()))
    this._unsubHistory = relayStore.subscribeHistory(h => this.setData({ history: h.slice(-30) }))
    this._unsubNetLog = mqttService.subscribeNetLog(l => this.setData({ netLog: l.slice(-30) }))

    this._ensureConnectionAndSync()
  },

  onShow() {
    if (this.mqttService && this.mqttService.connected) {
      this.mqttService.requestStateSync()
    }
  },

  onUnload() {
    if (this._unsubStore) this._unsubStore()
    if (this._unsubTimer) this._unsubTimer()
    if (this._unsubHistory) this._unsubHistory()
    if (this._unsubNetLog) this._unsubNetLog()
  },

  async _ensureConnectionAndSync() {
    if (!this.mqttService.connected) {
      this.setData({ isConnecting: true })
      try { await this.mqttService.connect() } catch (e) {
        wx.showToast({ title: '连接失败', icon: 'none' })
      } finally { this.setData({ isConnecting: false }) }
    }
    if (this.mqttService.connected) await this.mqttService.requestStateSync()
  },

  _renderFromSnapshot(snapshot) {
    const isConnected = snapshot.connectionState === 'connected'
    const timers = this.timerManager.getAllTimers()
    const relays = snapshot.relays.map(r => {
      const timer = timers[r.id]
      return {
        id: r.id, name: r.name, isOn: r.isOn, isOnline: r.isOnline,
        loading: !!r.pending,
        loadingAction: r.pending ? r.pending.action : null,
        delivered: r.pending ? r.pending.delivered : true,
        countdown: timer ? timer.remaining : 0,
        timerSeconds: timer ? timer.totalSeconds : 0,
        timerType: timer ? (timer.action === 1 ? 'on' : 'off') : null,
        timerStatus: timer ? timer.status : null,
        formattedCountdown: this._fmt(timer ? timer.remaining : 0),
        inputSeconds: this._inputSeconds[r.id] || 30
      }
    })
    this.setData({
      isConnected, isConnecting: false, relays,
      onlineCount: snapshot.relays.filter(r => r.isOnline).length,
      activeCount: snapshot.relays.filter(r => r.isOn).length,
      allOn: snapshot.relays.every(r => r.isOn),
      allOff: snapshot.relays.every(r => !r.isOn),
      connectionClass: isConnected ? 'connected' : 'disconnected',
      connectionText: isConnected ? '已连接' : '已断开'
    })
  },

  _fmt(s) {
    if (s <= 0) return '00:00'
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  },

  async handleControl(e) {
    const id = Number(e.currentTarget.dataset.relayId)
    const action = parseInt(e.currentTarget.dataset.action)
    if (!this.data.isConnected) { wx.showToast({ title: '设备未连接', icon: 'none' }); return }
    const { seq } = this.relayStore.dispatchControl(id, action, 'manual')
    try {
      await this.mqttService.publishControl(seq, id, action)
      this.relayStore.markDelivered(seq)
    } catch (err) {
      this.relayStore.failControl(seq)
      wx.showToast({ title: `失败: ${err.message}`, icon: 'none', duration: 3000 })
    }
  },

  onTimerInput(e) {
    const id = Number(e.currentTarget.dataset.relayId)
    this._inputSeconds[id] = parseInt(e.detail.value) || 0
    const idx = this.data.relays.findIndex(r => r.id === id)
    if (idx !== -1) this.setData({ [`relays[${idx}].inputSeconds`]: this._inputSeconds[id] })
  },

  handleTimerControl(e) {
    const id = Number(e.currentTarget.dataset.relayId)
    const action = parseInt(e.currentTarget.dataset.action)
    if (!this.data.isConnected) { wx.showToast({ title: '设备未连接', icon: 'none' }); return }
    const seconds = this._inputSeconds[id] || 0
    if (!seconds || seconds <= 0) { wx.showToast({ title: '请输入有效时长', icon: 'none' }); return }
    if (seconds > 86400) { wx.showToast({ title: '不能超过24小时', icon: 'none' }); return }
    this.timerManager.start(id, action, seconds)
    wx.showToast({ title: `${seconds}秒后${action === 1 ? '开启' : '关闭'}`, icon: 'none', duration: 2000 })
  },

  handleClearTimer(e) {
    this.timerManager.cancel(Number(e.currentTarget.dataset.relayId))
  },

  async _batchAction(action, label) {
    if (!this.data.isConnected) { wx.showToast({ title: '设备未连接', icon: 'none' }); return }
    this.setData({ globalLoading: true })
    const { seq } = this.relayStore.dispatchControl('all', action, 'batch')
    try {
      await this.mqttService.publishBatchControl(seq, action)
      this.relayStore.markDelivered(seq)
      this.timerManager.cancelAll()
    } catch (err) {
      this.relayStore.failControl(seq)
      wx.showToast({ title: `${label}失败: ${err.message}`, icon: 'none', duration: 3000 })
    } finally { this.setData({ globalLoading: false }) }
  },

  turnAllOn() { this._batchAction(1, '全部开启') },
  turnAllOff() { this._batchAction(0, '全部关闭') },

  simulateDisconnect() { this.mqttService.simulateDisconnect() },
  simulateReconnect() { this.mqttService.simulateReconnect() },
  manualSync() {
    if (!this.data.isConnected) { wx.showToast({ title: '设备未连接', icon: 'none' }); return }
    this.mqttService.requestStateSync()
  },

  toggleWeakNetwork(e) {
    this.mqttService.setWeakNetwork(e.detail.value)
    this.setData({ weakNetwork: e.detail.value })
  },

  async runFullRegression() {
    wx.showLoading({ title: '3轮回归测试中(约5分钟)...' })
    try {
      const result = await this.scenarioRunner.runFullRegression()
      this.setData({ scenarioLog: this.scenarioRunner.getLog().slice(-80) })
      wx.hideLoading()
      let content = `3轮长上下文回归\n总计 ${result.total}\n通过 ${result.pass}\n失败 ${result.fail}\nfinalSeq=${result.finalSeq}\nhistory=${result.historyLen} netLog=${result.netLogLen}`
      if (result.evidence && result.evidence.length > 0) {
        content += `\n\n失败证据(${result.evidence.length}处):`
        for (const ev of result.evidence.slice(0, 5)) {
          content += `\n[R${ev.round}] ${ev.label}`
        }
      }
      wx.showModal({ title: '回归结果', content, showCancel: false })
    } catch (e) {
      wx.hideLoading()
      wx.showToast({ title: '测试出错: ' + e.message, icon: 'none' })
    }
  }
})
