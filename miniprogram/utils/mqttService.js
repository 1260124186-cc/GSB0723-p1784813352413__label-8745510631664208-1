/**
 * MQTT 服务层
 * 负责与阿里云 IoT 平台的 MQTT 连接、消息发布/订阅
 *
 * 【重要说明】
 * 当前为模拟模式，使用本地模拟数据代替真实 MQTT 连接。
 * 真实对接时需要：
 * 1. 替换下方 CONFIG 中的参数为真实阿里云 IoT 平台参数
 * 2. 使用 npm 安装 mqtt 库并构建 npm
 * 3. 实现 HMAC-SHA1 签名算法生成 MQTT Password
 * 4. 在微信公众平台配置合法域名
 */

// ==========================================
// 【替换区域 - 阿里云 IoT 真实参数】
// 请在真实对接时替换以下所有参数
// ==========================================
const CONFIG = {
  // 【替换】阿里云 IoT 产品 Key
  productKey: 'a1XXXXXX',
  // 【替换】设备名称
  deviceName: 'relay_device_01',
  // 【替换】设备密钥（用于 HMAC 签名）
  deviceSecret: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
  // 【替换】阿里云 IoT 区域（如 cn-shanghai）
  regionId: 'cn-shanghai',

  // MQTT 连接参数（由上方参数自动构建）
  get brokerUrl() {
    // 【说明】真实环境使用 wss 协议连接阿里云 IoT MQTT Broker
    // 格式: wss://${productKey}.iot-as-mqtt.${regionId}.aliyuncs.com
    // 【注意】需要在微信公众平台添加此域名到 socket 合法域名列表
    return `wss://${this.productKey}.iot-as-mqtt.${this.regionId}.aliyuncs.com`
  },

  // MQTT 主题定义
  get topics() {
    return {
      // 属性上报主题 - 设备向云端上报状态
      propertyPost: `/${this.productKey}/${this.deviceName}/user/update`,
      // 属性设置主题 - 云端向设备下发指令
      propertySet: `/${this.productKey}/${this.deviceName}/user/set`,
      // 属性获取主题 - 订阅设备状态变更
      propertyGet: `/${this.productKey}/${this.deviceName}/user/get`
    }
  }
}

// 消息 ID 计数器
let messageIdCounter = 0

/**
 * 生成唯一消息 ID
 * @returns {string} 消息 ID
 */
function generateMessageId() {
  messageIdCounter++
  return `msg_${Date.now()}_${messageIdCounter}`
}

/**
 * MQTT 服务类
 * 管理 MQTT 连接生命周期、消息收发
 */
class MqttService {
  constructor() {
    /** @type {object|null} MQTT 客户端实例 */
    this.client = null
    /** @type {boolean} 连接状态 */
    this.connected = false
    /** @type {boolean} 是否为模拟模式 */
    this.simulationMode = true
    /** @type {Function|null} 状态变更回调 */
    this.onStatusChange = null
    /** @type {Function|null} 连接状态回调 */
    this.onConnectionChange = null
    /** @type {Function|null} 错误回调 */
    this.onError = null
    /** @type {number|null} 模拟心跳定时器 */
    this._heartbeatTimer = null
    /**
     * @type {number} 状态上报单调递增序号。
     * 每次设备状态发生变化都会自增，并随上报一起发出。
     * 消费方据此丢弃「乱序/重放」的旧上报，避免旧状态把新状态写回。
     */
    this._seq = 0
    /** @type {object} 模拟的继电器状态 */
    this._simulatedState = {
      RelaySwitch_1: 0,
      RelaySwitch_2: 0,
      RelaySwitch_3: 0,
      RelaySwitch_4: 0,
      RelaySwitch_5: 0,
      Online: true
    }
  }

  /**
   * 向消费方发出一条带单调序号的状态上报。
   * 真实设备的每次属性变更也应携带递增的版本/时间戳，这里用 _seq 模拟。
   * @param {object} [opts]
   * @param {object} [opts.extra] 额外覆盖字段（如 Online）
   * @param {boolean} [opts.isSnapshot] 是否为「权威全量快照」。
   *   连接/重连后设备对 get 请求的响应即为快照，消费方据此完成首屏 hydrate。
   */
  _emitState(opts = {}) {
    const { extra, isSnapshot = false } = opts
    this._seq += 1
    const report = { ...this._simulatedState, ...extra, seq: this._seq, isSnapshot }
    this.onStatusChange?.(report)
  }

  /**
   * 初始化并连接 MQTT
   * 模拟模式：使用本地模拟连接
   * 真实模式：连接阿里云 IoT MQTT Broker
   */
  connect() {
    if (this.simulationMode) {
      return this._connectSimulation()
    }

    // ==========================================
    // 【真实对接代码 - 取消注释并替换参数后使用】
    // ==========================================
    /*
    return new Promise((resolve, reject) => {
      try {
        // 【说明】真实对接需要使用 HMAC-SHA1 签名生成 MQTT 密码
        // 签名算法：HmacSHA1(clientId + deviceName + productKey + timestamp, deviceSecret)
        const timestamp = Date.now().toString()
        const clientId = `${CONFIG.deviceName}|securemode=2,signmethod=hmacsha1,timestamp=${timestamp}|`
        const username = `${CONFIG.deviceName}&${CONFIG.productKey}`
        // 【替换】password 需使用真实签名算法计算
        const password = 'HMAC_SHA1_SIGNATURE_HERE'

        // 使用微信小程序 WebSocket API 连接
        wx.connectSocket({
          url: CONFIG.brokerUrl,
          protocols: ['mqtt'],
          success: () => {
            console.log('[MQTT] WebSocket 连接请求已发送')
          },
          fail: (err) => {
            console.error('[MQTT] WebSocket 连接失败:', err)
            this.onError?.('连接失败')
            reject(err)
          }
        })

        wx.onSocketOpen(() => {
          console.log('[MQTT] WebSocket 已连接')
          // 发送 MQTT CONNECT 报文
          // 这里需要实现 MQTT 协议的 CONNECT 报文构建
          // 建议使用 mqtt.js 库的小程序版本
          this.connected = true
          this.onConnectionChange?.(true)
          resolve()
        })

        wx.onSocketMessage((res) => {
          // 解析 MQTT 消息
          try {
            const payload = JSON.parse(res.data)
            this._handleMessage(payload)
          } catch (e) {
            console.error('[MQTT] 消息解析失败:', e)
          }
        })

        wx.onSocketClose(() => {
          console.log('[MQTT] WebSocket 已断开')
          this.connected = false
          this.onConnectionChange?.(false)
        })

        wx.onSocketError((err) => {
          console.error('[MQTT] WebSocket 错误:', err)
          this.onError?.(err.errMsg || '连接错误')
        })
      } catch (err) {
        console.error('[MQTT] 初始化失败:', err)
        this.onError?.('MQTT 初始化失败')
        reject(err)
      }
    })
    */
  }

  /**
   * 模拟 MQTT 连接
   * 延迟 1 秒后模拟连接成功，并启动心跳
   */
  _connectSimulation() {
    console.log('[MQTT-模拟] 正在连接...')

    return new Promise((resolve) => {
      setTimeout(() => {
        this.connected = true
        this.onConnectionChange?.(true)
        console.log('[MQTT-模拟] 连接成功')

        // 模拟初始状态上报（连接后的权威快照，供首屏 hydrate）
        setTimeout(() => {
          this._emitState({ isSnapshot: true })
        }, 500)

        // 启动模拟心跳（每 30 秒检查一次连接）
        this._heartbeatTimer = setInterval(() => {
          if (this.connected) {
            console.log('[MQTT-模拟] 心跳正常')
          }
        }, 30000)

        resolve()
      }, 1000)
    })
  }

  /**
   * 发布控制指令到阿里云 IoT
   * @param {number} relayId - 继电器编号 (1-5)
   * @param {number} action - 操作类型 (1=开启, 0=关闭)
   * @param {number} duration - 定时时长（秒），0 表示立即执行
   * @returns {Promise<boolean>} 是否发送成功
   */
  publishControl(relayId, action, duration = 0) {
    // 构建阿里云 IoT 物模型指令格式
    const payload = {
      id: generateMessageId(),
      version: '1.0',
      params: {
        [`RelaySwitch_${relayId}`]: action,
        [`TimerDuration_${relayId}`]: duration
      },
      method: 'thing.service.property.set'
    }

    console.log(`[MQTT] 发布控制指令: 继电器${relayId} ${action === 1 ? '开启' : '关闭'}`, payload)

    if (this.simulationMode) {
      return this._publishSimulation(relayId, action, payload)
    }

    // ==========================================
    // 【真实对接代码】
    // ==========================================
    /*
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        reject(new Error('MQTT 未连接'))
        return
      }
      wx.sendSocketMessage({
        data: JSON.stringify(payload),
        success: () => {
          console.log('[MQTT] 发布成功')
          resolve(true)
        },
        fail: (err) => {
          console.error('[MQTT] 发布失败:', err)
          reject(err)
        }
      })
    })
    */
  }

  /**
   * 模拟发布指令
   * 模拟网络延迟后更新本地状态
   */
  _publishSimulation(relayId, action, payload) {
    return new Promise((resolve, reject) => {
      if (!this.connected) {
        reject(new Error('MQTT 未连接'))
        return
      }

      // 模拟 200-500ms 网络延迟
      const delay = 200 + Math.random() * 300
      setTimeout(() => {
        // 模拟 5% 的失败率
        if (Math.random() < 0.05) {
          console.error('[MQTT-模拟] 指令发送失败（模拟）')
          reject(new Error('指令发送失败，请重试'))
          return
        }

        // 更新模拟状态
        this._simulatedState[`RelaySwitch_${relayId}`] = action
        console.log(`[MQTT-模拟] 继电器${relayId} 已${action === 1 ? '开启' : '关闭'}`)

        // 触发状态更新回调（携带单调序号）
        this._emitState()
        resolve(true)
      }, delay)
    })
  }

  /**
   * 批量控制所有继电器
   * @param {number} action - 操作类型 (1=开启, 0=关闭)
   * @returns {Promise<boolean>} 是否全部发送成功
   */
  publishBatchControl(action) {
    const payload = {
      id: generateMessageId(),
      version: '1.0',
      params: {
        RelaySwitch_1: action,
        RelaySwitch_2: action,
        RelaySwitch_3: action,
        RelaySwitch_4: action,
        RelaySwitch_5: action
      },
      method: 'thing.service.property.set'
    }

    console.log(`[MQTT] 发布批量控制: 全部${action === 1 ? '开启' : '关闭'}`, payload)

    if (this.simulationMode) {
      return new Promise((resolve, reject) => {
        if (!this.connected) {
          reject(new Error('MQTT 未连接'))
          return
        }

        const delay = 300 + Math.random() * 400
        setTimeout(() => {
          if (Math.random() < 0.03) {
            reject(new Error('批量指令发送失败，请重试'))
            return
          }

          // 更新所有继电器状态
          for (let i = 1; i <= 5; i++) {
            this._simulatedState[`RelaySwitch_${i}`] = action
          }
          this._emitState()
          resolve(true)
        }, delay)
      })
    }

    // 【真实对接】使用 wx.sendSocketMessage 发送批量指令
  }

  /**
   * 处理接收到的 MQTT 消息
   * @param {object} payload - 消息内容
   */
  _handleMessage(payload) {
    if (payload.params) {
      this.onStatusChange?.(payload.params)
    }
  }

  /**
   * 模拟网络断开（测试用）
   */
  simulateDisconnect() {
    if (this.simulationMode) {
      this.connected = false
      this.onConnectionChange?.(false)
      console.log('[MQTT-模拟] 已模拟断开连接')
    }
  }

  /**
   * 模拟网络恢复（测试用）
   */
  simulateReconnect() {
    if (this.simulationMode) {
      console.log('[MQTT-模拟] 正在重连...')
      setTimeout(() => {
        this.connected = true
        this.onConnectionChange?.(true)
        // 重连后设备重新上报「当前权威状态」，作为快照携带最新序号，
        // 消费方会以此为准做一次全量对齐（而非被旧的乱序消息误导）。
        this._emitState({ isSnapshot: true })
        console.log('[MQTT-模拟] 重连成功')
      }, 1500)
    }
  }

  /**
   * 断开 MQTT 连接
   */
  disconnect() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer)
      this._heartbeatTimer = null
    }

    if (this.simulationMode) {
      this.connected = false
      this.onConnectionChange?.(false)
      console.log('[MQTT-模拟] 已断开')
      return
    }

    // 【真实对接】
    /*
    wx.closeSocket({
      success: () => {
        console.log('[MQTT] 已断开连接')
      }
    })
    */
  }
}

// 导出单例实例
const mqttService = new MqttService()
module.exports = {
  mqttService,
  CONFIG
}
