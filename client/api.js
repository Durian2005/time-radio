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

/**
 * POST：目前只有 /events 与 /memory 用。
 * body 交给 wx.request 序列化，Content-Type 必须显式声明，否则服务端读不到 JSON。
 */
function post(url, body, timeout) {
  const header = { 'Content-Type': 'application/json' }
  if (SERVER_TOKEN) header['X-Demo-Token'] = SERVER_TOKEN
  return new Promise((resolve, reject) => {
    wx.request({
      url,
      method: 'POST',
      data: body || {},
      header,
      timeout: timeout || 15000,
      success: resolve,
      fail: reject
    })
  })
}

module.exports = { req, post, join }
