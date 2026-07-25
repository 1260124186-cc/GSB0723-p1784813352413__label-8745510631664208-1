# 微信小程序继电器控制面板

> 原生微信小程序实现的 5 组继电器控制系统，适配阿里云 IoT 平台 MQTT 对接。

## 功能特性

- 5 组继电器独立控制（开启/关闭）
- 实时状态显示（在线/离线、开启/关闭，颜色区分：绿色=开、红色=关、灰色=离线）
- 定时控制（定时开启/定时关闭，倒计时进度条显示）
- 全局批量操作（全部开启/全部关闭）
- 阿里云 IoT MQTT 模拟连接（标注所有真实参数替换点）
- 异常处理与用户反馈（断网提示、操作失败 Toast）
- 兼容微信基础库 2.0+

## 运行方式

1. 安装 [微信开发者工具](https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html)
2. 打开开发者工具，导入 `miniprogram/` 目录
3. 点击「编译」预览小程序（默认模拟模式，无需 npm）

如需真实 MQTT 连接：
```bash
cd miniprogram
npm install
```
然后在开发者工具中点击「工具」->「构建 npm」，构建完成后重新编译即可。

## 真机调试

1. 在微信公众平台注册小程序账号
2. 获取 AppID 并替换 `project.config.json` 中的 `appid`
3. 在公众平台「开发管理」->「开发设置」->「服务器域名」中添加：
   - socket 合法域名: `wss://a1XXXXXX.iot-as-mqtt.cn-shanghai.aliyuncs.com`（替换为真实产品 Key）
4. 使用真机扫码预览

## 阿里云 IoT 对接说明

### MQTT 参数配置

在 `utils/mqttService.js` 中替换以下参数：

```javascript
const CONFIG = {
  productKey: 'a1XXXXXX',           // 【替换】阿里云 IoT 产品 Key
  deviceName: 'relay_device_01',     // 【替换】设备名称
  deviceSecret: 'xxxxxxxx',          // 【替换】设备密钥
  regionId: 'cn-shanghai'            // 【替换】区域
}
```

### MQTT 主题格式

| 主题 | 格式 | 说明 |
|------|------|------|
| 属性上报 | `/${ProductKey}/${DeviceName}/user/update` | 设备上报继电器状态 |
| 属性设置 | `/${ProductKey}/${DeviceName}/user/set` | 云端下发控制指令 |
| 状态订阅 | `/${ProductKey}/${DeviceName}/user/get` | 订阅继电器状态变更 |

### 控制指令格式

```json
{
  "id": "msgId",
  "version": "1.0",
  "params": {
    "RelaySwitch_<N>": 0或1,
    "TimerDuration_<N>": 秒数
  },
  "method": "thing.service.property.set"
}
```

- `<N>`：继电器编号（1-5）
- `RelaySwitch_<N>`：0=关闭，1=开启
- `TimerDuration_<N>`：定时时长（秒），0 表示立即执行

### 状态上报格式

```json
{
  "id": "msgId",
  "version": "1.0",
  "params": {
    "RelaySwitch_1": 1,
    "RelaySwitch_2": 0,
    "RelaySwitch_3": 1,
    "RelaySwitch_4": 0,
    "RelaySwitch_5": 1,
    "Online": true
  },
  "method": "thing.event.property.post"
}
```

## 项目结构

```
miniprogram/
├── app.js                   # 小程序入口
├── app.json                 # 小程序配置
├── app.wxss                 # 全局样式
├── project.config.json      # 项目配置
├── package.json             # npm 依赖配置
├── sitemap.json             # 站点地图配置
├── utils/                   # 工具类
│   └── mqttService.js       # MQTT 服务（含模拟模式）
└── pages/                   # 页面目录
    └── relay/               # 继电器控制页面
        ├── relay.js         # 页面逻辑
        ├── relay.wxml       # 页面结构
        └── relay.wxss       # 页面样式
```

## 测试和联调建议

1. **模拟模式测试**：项目默认使用模拟 MQTT 连接，可直接测试所有 UI 交互和定时功能
2. **真实对接**：替换 `utils/mqttService.js` 中标注 `【替换】` 的参数后，可连接真实阿里云 IoT 平台
3. **MQTT 调试工具**：推荐使用 MQTTX 或阿里云 IoT 平台控制台的在线调试功能
4. **网络异常测试**：可点击页面顶部「模拟断开」按钮测试断网场景
5. **兼容性测试**：建议在 iOS 和 Android 真机上分别测试

## 题目内容

请帮我开发一个微信小程序，实现5组继电器的控制功能，需适配阿里云IoT平台对接，具体要求如下： 
1. 界面设计： 
- 5组继电器独立模块，每组包含： 
- 基础信息：继电器编号（1-5）、当前状态（在线/离线、开启/关闭，用不同颜色图标区分）； 
- 控制区：“开启”“关闭”按钮（点击后发送指令到阿里云IoT）； 
- 定时区：输入框（控制时长，秒）、“定时开启”“定时关闭”按钮，倒计时显示； 
- 全局操作：顶部显示设备连接状态（阿里云IoT连接/断开），底部“全部开启/全部关闭”按钮。 
2. 功能逻辑： 
- 初始化：小程序启动后连接阿里云IoT MQTT（提供模拟连接代码，需标注替换为真实参数的位置）； 
- 状态同步：从阿里云IoT订阅继电器状态主题，实时更新界面； 
- 控制指令：点击按钮后，向阿里云IoT发布控制主题，携带继电器编号、操作类型（开/关）、定时时长； 
- 定时逻辑：本地处理定时倒计时，结束后自动发送恢复指令； 
- 异常处理：网络断开时提示，操作失败时弹窗反馈。 
3. 技术要求： 
- 原生微信小程序开发，兼容微信基础库2.0+； 
- 模拟阿里云IoT MQTT连接（使用aliyun-iot-mqtt SDK），标注真实对接时的参数替换点； 
- 代码分层清晰（界面/逻辑/网络），添加详细注释； 
- 样式适配手机端，按钮/状态图标直观（如绿色=开、红色=关、灰色=离线）。 

请提供： 
1. 小程序页面完整代码（WXML/WXSS/JS）； 
2. package.json（依赖配置）； 
3. 阿里云IoT对接关键说明（主题格式、参数格式）； 
4. 测试和联调建议。