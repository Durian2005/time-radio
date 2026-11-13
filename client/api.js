/**
 * 统一的网络出口：所有 wx.request 从这里过，鉴权头只在这一处注入。
 * SERVER_TOKEN 为空时请求形状与拆分前完全一致，离线用例不受影响。
 */
const { SERVER_TOKEN } = require('./config.js')

function req(url, timeout) {
  const header = SERVER_TOKEN ? { 'X-Demo-Token': SERVER_TOKEN } : undefined
  return new Promise((resolve, reject) => {
    const opt = {
      url,
      method: 'GET',
      timeout: timeout || 15000,
      success: resolve,
      fail: reject
    }
    if (header) opt.header = header
    wx.request(opt)
  })
}

/** host 末尾的斜杠统一去掉再拼路径 */
function join(host, path) {
  return String(host || '').replace(/\/+$/, '') + path
}

module.exports = { req, join }
