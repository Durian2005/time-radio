/**
 * 被动事件流（FEATURES-V2 §4.5 / P5）
 * ------------------------------------
 * 只负责「攒一批 → 发出去」，不负责决定记什么。落点由页面在真实动作处调用 add()。
 *
 * 三条硬约束：
 *   1. 不阻塞播放：最多 10 条或 5 秒发一次，失败静默丢弃（不弹窗、不影响播放）。
 *   2. 有上限：缓冲最多 50 条，超了丢最旧的 —— 断网一小时也不能把内存吃穿。
 *   3. 没配对就不攒：host 为空时直接丢弃，别把未配对时的动作记成有效数据。
 *
 * 测试可注入 send / now / getHost，见 tools/events_logic_test.js。
 */

const { post } = require('../../api.js')
const { API } = require('../../config.js')

const DEFAULT_BATCH = 10
const DEFAULT_MAX = 50
const DEFAULT_FLUSH_MS = 5000

function createEventQueue(options) {
  const o = options || {}
  const send = typeof o.send === 'function' ? o.send : (url, body) => post(url, body, 3000)
  const getHost = typeof o.getHost === 'function' ? o.getHost : () => ''
  const now = typeof o.now === 'function' ? o.now : () => Date.now()
  const maxBatch = o.maxBatch || DEFAULT_BATCH
  const maxBuffer = o.maxBuffer || DEFAULT_MAX
  const flushMs = o.flushMs == null ? DEFAULT_FLUSH_MS : o.flushMs

  let buf = []
  let timer = null
  let stopped = false
  let sending = false
  const stat = { added: 0, sent: 0, failed: 0, dropped: 0 }

  function trim() {
    while (buf.length > maxBuffer) {
      buf.shift()
      stat.dropped++
    }
  }

  function schedule() {
    if (timer || stopped || flushMs <= 0) return
    timer = setTimeout(() => {
      timer = null
      flush()
    }, flushMs)
  }

  function flush() {
    if (sending || !buf.length) return Promise.resolve(0)
    const host = getHost()
    if (!host) {
      stat.dropped += buf.length
      buf = []
      return Promise.resolve(0)
    }
    const batch = buf.slice(0, maxBatch)
    sending = true
    return send(host + API.events, { events: batch }).then(
      () => {
        buf = buf.slice(batch.length)
        stat.sent += batch.length
        sending = false
        if (buf.length) schedule()
        return batch.length
      },
      () => {
        // 失败保留队列，下次再试；连续失败时由 trim 兜住上限
        stat.failed++
        sending = false
        trim()
        if (buf.length) schedule()
        return 0
      }
    )
  }

  function add(name, data) {
    if (stopped || typeof name !== 'string' || !name) return false
    const e = { name: name, ts: now() }
    if (data && Number.isInteger(data.i)) e.i = data.i
    if (data && data.meta && typeof data.meta === 'object' && !Array.isArray(data.meta)) e.meta = data.meta
    buf.push(e)
    stat.added++
    trim()
    if (buf.length >= maxBatch) flush()
    else schedule()
    return true
  }

  function stop() {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    return flush()
  }

  return {
    add,
    flush,
    stop,
    size: () => buf.length,
    stats: () => Object.assign({}, stat)
  }
}

module.exports = { createEventQueue, DEFAULT_BATCH, DEFAULT_MAX, DEFAULT_FLUSH_MS }