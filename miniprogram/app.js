/**
 * 小程序入口文件
 * 初始化全局数据和 MQTT 服务
 */
App({
  globalData: {
    // MQTT 连接状态
    isConnected: false,
    isConnecting: false,
    // 5 组继电器状态
    relays: [
      { id: 1, name: '继电器 1', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false },
      { id: 2, name: '继电器 2', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false },
      { id: 3, name: '继电器 3', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false },
      { id: 4, name: '继电器 4', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false },
      { id: 5, name: '继电器 5', isOn: false, isOnline: false, timerSeconds: 0, countdown: 0, timerType: null, loading: false }
    ]
  },

  onLaunch() {
    console.log('[App] 小程序启动')
  }
})
