// 页面共用的「取一段音频」层
// ------------------------------------------------------------------
// 为什么要把这段抬出来：pages/radio 与 pages/live 里原本各有一份近 80 行、
// 逐字几乎相同的 ensureSeg / segInfo / download。改一处忘了另一处，
// 2026-11-01 就真实发生过两次（去重、兜底判定）。
//
// 这一层只负责「问调度器 → 下载 → 校验字节数 → 给一个本地临时文件」，
// 不碰播放器、不碰 UI、不写 setData。页面通过 onEvent 拿到过程事件，
// 自己决定是打日志、上屏还是完全不显示（radio 就是完全不显示）。
//
// 三个容易写错的地方，这里一次写对：
//   ① 同一段同时只能有一个在跑（复用同一个 Promise），否则弱网会重复下单
//   ② HTTP 200 不代表是能播的音频（踩过 358 字节空壳），必须校验字节数
//   ③ 失败不能直接判死，要重试到 deadline；超过了才返回 null 让页面跳过
//
// 用法：
//   const { createSegmentClient } = require('../common/player.js')
//   this.segs = createSegmentClient({
//     getHost: () => this.host,
//     getTotal: () => this.total,
//     isRunning: () => this.running,
//     onEvent: (kind, e) => this.onSegEvent(kind, e)
//   })
//   const item = await this.segs.ensure(3, 8000)

const { req } = require('../../api.js')
const { API, SERVER_TOKEN } = require('../../config.js')

const DEFAULT_MIN_BYTES = 4096
const DEFAULT_POLL_MS = 300      // 段还没就绪时的轮询间隔
const DEFAULT_RETRY_MS = 400     // 请求失败/文件无效后的重试间隔

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

// 读临时文件大小。不同基础库把 size 放在 stats 里或直接平铺，两种都兜。
function fileSize(p) {
  try {
    const st = wx.getFileSystemManager().statSync(p)
    return (st && st.stats && st.stats.size) || st.size || 0
  } catch (e) {
    return 0
  }
}

function createSegmentClient(options) {
  const opt = options || {}
  const getHost = typeof opt.getHost === 'function' ? opt.getHost : () => ''
  const getTotal = typeof opt.getTotal === 'function' ? opt.getTotal : () => Infinity
  const isRunning = typeof opt.isRunning === 'function' ? opt.isRunning : () => true
  const onEvent = typeof opt.onEvent === 'function' ? opt.onEvent : () => {}
  const minBytes = opt.minBytes || DEFAULT_MIN_BYTES
  const pollMs = opt.pollMs || DEFAULT_POLL_MS
  const retryMs = opt.retryMs || DEFAULT_RETRY_MS

  const cache = Object.create(null)     // 已就绪：i -> item
  const pending = Object.create(null)   // 正在取：i -> Promise
  const stat = { fetched: 0, fallbacks: 0, invalid: 0, failures: 0 }

  // 问调度器「第 i 段现在有没有」。200+ready → 有地址；202 → 还在做。
  function segInfo(i, wait) {
    const w = Math.max(0, Math.round(wait || 0))
    return req(getHost() + API.seg + '?i=' + i + '&wait=' + w, w + 8000).then(res => {
      if (res.statusCode === 200 && res.data && res.data.ready) return res.data
      if (res.statusCode === 202) return Object.assign({ ready: false }, res.data)
      throw new Error(API.seg + '?i=' + i + ' HTTP ' + res.statusCode)
    })
  }

  function download(url) {
    return new Promise((resolve, reject) => {
      const opt = {
        url,
        timeout: 20000,
        success: r => {
          if (r.statusCode !== 200) return reject(new Error('下载 HTTP ' + r.statusCode))
          resolve(r.tempFilePath)
        },
        fail: reject
      }
      // 生产模式启用 SERVER_TOKEN 后，音频路由同样要鉴权，漏这个头会 401。
      if (SERVER_TOKEN) opt.header = { 'X-Demo-Token': SERVER_TOKEN }
      wx.downloadFile(opt)
    })
  }

  function get(i) {
    return cache[i] || null
  }

  // 丢掉某段的缓存与在途请求（播放器报错时用：临时文件可能已被系统回收）
  function drop(i) {
    delete cache[i]
    delete pending[i]
  }

  function reset() {
    Object.keys(cache).forEach(k => delete cache[k])
    Object.keys(pending).forEach(k => delete pending[k])
    stat.fetched = 0
    stat.fallbacks = 0
    stat.invalid = 0
    stat.failures = 0
  }

  /**
   * 确保第 i 段已在本地。未就绪就轮询等到 deadline。
   * 返回 item 或 null（null = 这一段这次没拿到，调用方自行决定跳过还是重试）。
   */
  function ensure(i, maxWaitMs) {
    if (i >= getTotal()) return Promise.resolve(null)
    if (cache[i]) return Promise.resolve(cache[i])
    if (pending[i]) return pending[i]

    const p = (async () => {
      const deadline = Date.now() + (maxWaitMs || 0)
      for (;;) {
        if (!isRunning()) return null

        let info
        try {
          const remain = Math.max(0, deadline - Date.now())
          info = await segInfo(i, Math.min(6000, remain))
        } catch (err) {
          stat.failures++
          onEvent('segFail', { i, err })
          if (Date.now() >= deadline) return null
          await sleep(retryMs)
          continue
        }

        if (info.ready) {
          const t0 = Date.now()
          let path
          try {
            path = await download(getHost() + info.url)
          } catch (err) {
            stat.failures++
            onEvent('dlFail', { i, err })
            if (Date.now() >= deadline) return null
            await sleep(retryMs)
            continue
          }

          const size = fileSize(path)
          if (size < minBytes) {
            // 历史上踩过：服务端给了 200 但文件是 358 字节空壳，
            // 被当成「预取成功」，结果换段那一刻才炸。宁可这里判失败。
            stat.invalid++
            onEvent('invalid', { i, size })
            if (Date.now() >= deadline) return null
            await sleep(retryMs)
            continue
          }

          const item = {
            i,
            path,
            size,
            at: Date.now(),
            dlMs: Date.now() - t0,
            type: info.type || 'live',
            name: info.name || '',
            dur: info.dur || 0,
            synthMs: info.synthMs || 0,
            chars: info.chars || 0,
            fallback: !!info.fallback,
            reason: info.reason || ''
          }
          cache[i] = item
          stat.fetched++
          if (item.fallback) {
            stat.fallbacks++
            onEvent('fallback', { i, item })
          }
          onEvent('ready', { i, item })
          return item
        }

        // 202：还在做。让调度器知道有人等着，短期没进展就继续等。
        if (Date.now() >= deadline) {
          onEvent('timeout', { i, state: info.state })
          return null
        }
        await sleep(pollMs)
      }
    })()

    pending[i] = p
    const clear = () => { delete pending[i] }
    p.then(clear, clear)
    return p
  }

  return {
    ensure,
    get,
    drop,
    reset,
    segInfo,
    stats: () => Object.assign({}, stat),
    sleep
  }
}

module.exports = { createSegmentClient, sleep, req, fileSize, DEFAULT_MIN_BYTES }
