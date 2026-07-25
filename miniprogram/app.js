/**
 * 小程序入口
 * 组装 relayStore + timerManager + mqttService + scenarioRunner
 */
const { mqttService } = require('./utils/mqttService')
const { relayStore } = require('./utils/relayStore')
const { timerManager } = require('./utils/timerManager')
const { scenarioRunner } = require('./utils/scenarioRunner')

App({
  globalData: {
    mqttService,
    relayStore,
    timerManager,
    scenarioRunner
  },

  onLaunch() {
    console.log('[App] 小程序启动')

    mqttService.onConnectionChange = (connected) => {
      relayStore.setConnectionState(connected ? 'connected' : 'disconnected')
    }
    mqttService.onDeviceReport = (report) => {
      relayStore.applyDeviceReport(report)
    }
    mqttService.onError = (msg) => { console.error('[MQTT]', msg) }

    timerManager.init(relayStore, mqttService)
    scenarioRunner.init(relayStore, mqttService, timerManager)

    mqttService.connect().catch(err => {
      console.error('[App] MQTT 连接失败:', err)
    })
  }
})
