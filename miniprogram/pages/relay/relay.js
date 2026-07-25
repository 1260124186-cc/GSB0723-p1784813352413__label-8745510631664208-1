/**
 * 继电器控制主页面
 * 整合全局状态、继电器卡片、全局操作等功能
 * 负责页面级生命周期管理和 MQTT 通信
 */
const { mqttService } = require('../../utils/mqttService')

Page({
  /**
   * 页面数据
   */
  data: {
    // MQTT 连接状态
    isConnected: false,
    isConnecting: false,
    // 全局操作加载状态
    globalLoading: false,
    // 5 组继电器状态
    relays: [
      { id: 1, name: '继电器 1', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 2, name: '继电器 2', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 3, name: '继电器 3', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 4, name: '继电器 4', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, inputSeconds: 30, formattedCountdown: '00:00' },
      { id: 5, name: '继电器 5', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false, inputSeconds: 30, formattedCountdown: '00:00' }
    ],
    // 计算属性
    connectionClass: 'disconnected',
    connectionText: '已断开',
    onlineCount: 0,
    activeCount: 0,
    allOn: false,
    allOff: true
  },

  // 定时器 ID 映射
  timerIntervals: {},

  /**
   * 生命周期函数--监听页面加载
   */
  onLoad() {
    this.initConnection()
  },

  /**
   * 生命周期函数--监听页面卸载
   */
  onUnload() {
    this.cleanup()
  },

  /**
   * 初始化 MQTT 连接
   */
  async initConnection() {
    if (this.data.isConnecting || this.data.isConnected) return

    this.setData({
      isConnecting: true,
      connectionClass: 'connecting',
      connectionText: '连接中...'
    })

    // 注册 MQTT 回调
    mqttService.onConnectionChange = (connected) => {
      const relays = this.data.relays.map(relay => ({
        ...relay,
        isOnline: connected
      }))

      this.setData({
        isConnected: connected,
        connectionClass: connected ? 'connected' : 'disconnected',
        connectionText: connected ? '已连接' : '已断开',
        relays
      })

      this.updateComputedProps()

      if (!connected) {
        wx.showToast({
          title: '设备连接已断开',
          icon: 'none',
          duration: 3000
        })
      }
    }

    mqttService.onStatusChange = (state) => {
      this.updateRelayStates(state)
    }

    mqttService.onError = (errorMsg) => {
      wx.showToast({
        title: `连接错误: ${errorMsg}`,
        icon: 'none',
        duration: 5000
      })
    }

    try {
      await mqttService.connect()
    } catch (err) {
      wx.showToast({
        title: '连接阿里云 IoT 失败',
        icon: 'none',
        duration: 5000
      })
    } finally {
      this.setData({ isConnecting: false })
    }
  },

  /**
   * 根据 MQTT 消息更新继电器状态
   */
  updateRelayStates(state) {
    const relays = this.data.relays.map(relay => {
      const key = `RelaySwitch_${relay.id}`
      const newRelay = { ...relay }
      if (key in state) {
        newRelay.isOn = state[key] === 1
      }
      if ('Online' in state) {
        newRelay.isOnline = state.Online
      }
      return newRelay
    })

    this.setData({ relays })
    this.updateComputedProps()
  },

  /**
   * 更新计算属性
   */
  updateComputedProps() {
    const { relays } = this.data
    const onlineCount = relays.filter(r => r.isOnline).length
    const activeCount = relays.filter(r => r.isOn).length
    const allOn = relays.every(r => r.isOn)
    const allOff = relays.every(r => !r.isOn)

    this.setData({
      onlineCount,
      activeCount,
      allOn,
      allOff
    })
  },

  /**
   * 处理即时控制
   */
  async handleControl(e) {
    const { relayId, action } = e.currentTarget.dataset
    const actionNum = parseInt(action)
    const relayIndex = this.data.relays.findIndex(r => r.id === relayId)
    if (relayIndex === -1) return

    if (!this.data.isConnected) {
      wx.showToast({ title: '设备未连接', icon: 'none' })
      return
    }

    // 设置加载状态
    this.setData({
      [`relays[${relayIndex}].loading`]: true,
      [`relays[${relayIndex}].loadingAction`]: actionNum
    })

    try {
      await mqttService.publishControl(relayId, actionNum)
      wx.showToast({
        title: `继电器 ${relayId} 已${actionNum === 1 ? '开启' : '关闭'}`,
        icon: 'success',
        duration: 2000
      })
    } catch (err) {
      wx.showToast({
        title: `操作失败: ${err.message}`,
        icon: 'none',
        duration: 3000
      })
    } finally {
      this.setData({
        [`relays[${relayIndex}].loading`]: false,
        [`relays[${relayIndex}].loadingAction`]: null
      })
    }
  },

  /**
   * 定时输入变化
   */
  onTimerInput(e) {
    const { relayId } = e.currentTarget.dataset
    const value = parseInt(e.detail.value) || 0
    const relayIndex = this.data.relays.findIndex(r => r.id === relayId)
    if (relayIndex !== -1) {
      this.setData({
        [`relays[${relayIndex}].inputSeconds`]: value
      })
    }
  },

  /**
   * 处理定时控制
   */
  async handleTimerControl(e) {
    const { relayId, action } = e.currentTarget.dataset
    const actionNum = parseInt(action)
    const relayIndex = this.data.relays.findIndex(r => r.id === relayId)
    if (relayIndex === -1) return

    const relay = this.data.relays[relayIndex]
    const seconds = relay.inputSeconds

    if (!this.data.isConnected) {
      wx.showToast({ title: '设备未连接', icon: 'none' })
      return
    }

    if (!seconds || seconds <= 0) {
      wx.showToast({ title: '请输入有效的定时时长', icon: 'none' })
      return
    }

    if (seconds > 86400) {
      wx.showToast({ title: '定时时长不能超过24小时', icon: 'none' })
      return
    }

    // 如果有正在进行的定时，先清除
    this.clearRelayTimer(relayId)

    // 设置本地倒计时（不立即发送指令）
    this.setData({
      [`relays[${relayIndex}].countdown`]: seconds,
      [`relays[${relayIndex}].timerSeconds`]: seconds,
      [`relays[${relayIndex}].timerType`]: actionNum === 1 ? 'on' : 'off',
      [`relays[${relayIndex}].formattedCountdown`]: this.formatCountdown(seconds)
    })

    wx.showToast({
      title: `${seconds} 秒后${actionNum === 1 ? '开启' : '关闭'}`,
      icon: 'none',
      duration: 2000
    })

    // 启动倒计时
    const that = this
    this.timerIntervals[relayId] = setInterval(() => {
      const currentRelay = that.data.relays.find(r => r.id === relayId)
      if (!currentRelay) return

      const newCountdown = currentRelay.countdown - 1
      const idx = that.data.relays.findIndex(r => r.id === relayId)

      if (newCountdown > 0) {
        that.setData({
          [`relays[${idx}].countdown`]: newCountdown,
          [`relays[${idx}].formattedCountdown`]: that.formatCountdown(newCountdown)
        })
      } else {
        // 倒计时结束，执行操作
        that.clearRelayTimer(relayId)

        // 发送控制指令
        mqttService.publishControl(relayId, actionNum).then(() => {
          wx.showToast({
            title: `继电器 ${relayId} 已${actionNum === 1 ? '开启' : '关闭'}`,
            icon: 'success',
            duration: 2000
          })
        }).catch((err) => {
          wx.showToast({
            title: `操作失败: ${err.message}`,
            icon: 'none',
            duration: 3000
          })
        })
      }
    }, 1000)
  },

  /**
   * 格式化倒计时显示 MM:SS
   */
  formatCountdown(seconds) {
    if (seconds <= 0) return '00:00'
    const mins = Math.floor(seconds / 60)
    const secs = seconds % 60
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  },

  /**
   * 清除继电器定时器
   */
  clearRelayTimer(relayId) {
    if (this.timerIntervals[relayId]) {
      clearInterval(this.timerIntervals[relayId])
      delete this.timerIntervals[relayId]
    }

    const relayIndex = this.data.relays.findIndex(r => r.id === relayId)
    if (relayIndex !== -1) {
      this.setData({
        [`relays[${relayIndex}].countdown`]: 0,
        [`relays[${relayIndex}].timerType`]: null,
        [`relays[${relayIndex}].formattedCountdown`]: '00:00'
      })
    }
  },

  /**
   * 处理取消定时
   */
  handleClearTimer(e) {
    const { relayId } = e.currentTarget.dataset
    this.clearRelayTimer(relayId)
    wx.showToast({
      title: '定时已取消',
      icon: 'none'
    })
  },

  /**
   * 全部开启
   */
  async turnAllOn() {
    if (!this.data.isConnected) {
      wx.showToast({ title: '设备未连接', icon: 'none' })
      return
    }

    this.setData({ globalLoading: true })

    try {
      await mqttService.publishBatchControl(1)
      wx.showToast({
        title: '全部继电器已开启',
        icon: 'success',
        duration: 2000
      })
    } catch (err) {
      wx.showToast({
        title: `全部开启失败: ${err.message}`,
        icon: 'none',
        duration: 3000
      })
    } finally {
      this.setData({ globalLoading: false })
    }
  },

  /**
   * 全部关闭
   */
  async turnAllOff() {
    if (!this.data.isConnected) {
      wx.showToast({ title: '设备未连接', icon: 'none' })
      return
    }

    this.setData({ globalLoading: true })

    try {
      await mqttService.publishBatchControl(0)
      // 清除所有定时器
      for (let i = 1; i <= 5; i++) {
        this.clearRelayTimer(i)
      }
      wx.showToast({
        title: '全部继电器已关闭',
        icon: 'success',
        duration: 2000
      })
    } catch (err) {
      wx.showToast({
        title: `全部关闭失败: ${err.message}`,
        icon: 'none',
        duration: 3000
      })
    } finally {
      this.setData({ globalLoading: false })
    }
  },

  /**
   * 模拟断开连接（测试用）
   */
  simulateDisconnect() {
    mqttService.simulateDisconnect()
  },

  /**
   * 模拟重新连接（测试用）
   */
  simulateReconnect() {
    mqttService.simulateReconnect()
  },

  /**
   * 清理资源
   */
  cleanup() {
    // 清除所有定时器
    for (let i = 1; i <= 5; i++) {
      this.clearRelayTimer(i)
    }
    mqttService.disconnect()
  }
})
