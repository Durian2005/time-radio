/**
 * 小程序端唯一的网络配置。改服务地址、接口路径、鉴权口令只改这里。
 *
 * 真机上 localhost 指向手机自己，正式使用必须在页面里填服务器地址。
 * 开发者工具里默认填 DEFAULT_HOST，省得每次手打。
 */
const STORE_HOST = 'tm_radio_host_v1'
const DEFAULT_HOST = 'http://localhost:7797'

// 与 server/.env 的 SERVER_TOKEN 保持一致。留空 = 开发模式，服务端不校验。
// 注意：这是演示级保护，口令会随小程序包分发，正式上线需换成真正的身份认证。
const SERVER_TOKEN = ''

const API = {
  health: '/health',
  plan: '/plan',
  reset: '/reset',
  seg: '/seg',
  ensure: '/ensure',
  audio: '/audio/',
  mediaDist: '/media/dist/',
  familyCode: '/family/code',
  memory: '/memory',
  events: '/events'
}

module.exports = { STORE_HOST, DEFAULT_HOST, SERVER_TOKEN, API }
