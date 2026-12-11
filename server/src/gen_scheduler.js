#!/usr/bin/env node
/**
 * 段落调度器（实时通路的大脑）
 * ----------------------------
 * 解决的问题：播放器只知道「我要第 N 段」，不知道这 N 段现在有没有做出来。
 * 所以中间需要一个东西，把「要哪段」翻译成「有没有、在哪、还要等多久」。
 *
 * 时间线（2026-10-28 改为混合编排，不是等长分段）
 *   一条整期 = archive（预生成大事件）+ live（现场生成小事件）+ music（年代音乐）的序列。
 *   为什么必须混合：
 *     只靠实时生成撑 20 分钟，等于要 20 段不重复的稿子，且每一段都是一次失败风险；
 *     而 archive 段动辄 3 分半，播放期间后台能把后面几段 live 全部做完 —— 缓冲即产能。
 *   实测配比：4 段 archive（11:55）+ 4 段 music（2:33）+ 6 段 live（约 7:00）= 21:29。
 *
 * 职责边界
 *   上游：live 段的文本（llm.js，mock 或真模型）
 *   中游：调 TTS 合成（HTTP 调 tts_server.js，不 require —— require 会连带启动服务）
 *   下游：给出一个能播的地址；**永远给得出来**
 *         archive/music → 直接给静态地址
 *         live 未就绪   → 202 + 状态
 *         live 合成失败 → 给兜底段地址（声音不断，内容降级，日志留痕）
 *
 * live 段状态机
 *   pending ──文本就绪──> text_ready ──合成中──> synthesizing ──成功──> ready
 *                                          └──失败(重试1次)──> failed ──> 对外给兜底
 *
 * 接口
 *   GET /reset                重新生成所有 live 段的文本
 *   GET /plan                 整期时间线（含每段类型、状态、耗时）
 *   GET /seg?i=0&wait=5000    要第 i 段地址。就绪→200；live 未就绪→202；合成失败→200+fallback
 *   GET /ensure?i=1&ahead=4   提前备货
 *   GET /audio/<key>.mp3      live 段音频（透传 Range，含兜底 /audio/_fallback.mp3）
 *   GET /media/dist/...       archive / music 素材（透传 Range）
 *   GET /health               存活 + 全局状态
 *
 * 用法
 *   node src/tts_server.js 7788      # 必须先起
 *   node src/gen_scheduler.js 7797
 *
 * ⚠️ 客户端只需要连 7797 一个端口 —— archive/music 由本服务从 dist/ 直接发，
 *    不再依赖 media_server(7799)。少一个端口就少一种现场出错的可能。
 *
 * ⚠️ Range 必须真实现，不能只声明 Accept-Ranges：
 *    iOS 的 BAM 会先发 bytes=0-1 探测，只回 200 全量流的表现是「点了没反应」。
 *    这个坑在 media_server 和 tts_server 上都踩过各一次。
 */

const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
require('./load_env')
const llm = require('./llm')
const db = require('./db_rds')
const store = require('./local_store')
// FEATURES-V2 P1：子女端 H5 与家庭绑定。独立模块，本文件只负责把请求交给它
const familyApi = require('./family_api')
const familyPlan = require('./family_plan')

const ROOT = path.resolve(__dirname, '..')
const PORT = parseInt(process.argv[2] || process.env.PORT || '7797', 10)
const TTS_BASE = (process.env.TTS_URL || 'http://127.0.0.1:7788').replace(/\/+$/, '')
const CACHE = path.join(__dirname, '.tts-cache')
const DIST = path.join(ROOT, 'dist')
const FALLBACK = path.join(ROOT, 'samples', 'fallback', 'fallback.mp3')
const TIMELINE = process.env.TIMELINE || path.join(ROOT, 'episodes', 'timeline-1962-20min.json')
const TTS_TIMEOUT = parseInt(process.env.TTS_TIMEOUT || '20000', 10)
const MIN_BYTES = 4096   // 小于这个认为不是能播的音频（踩过 358 字节空壳的坑）

if (!fs.existsSync(FALLBACK) || fs.statSync(FALLBACK).size < MIN_BYTES) {
  console.error('✗ 兜底段不存在或过小：' + FALLBACK)
  process.exit(1)
}
if (!fs.existsSync(TIMELINE)) {
  console.error('✗ 找不到时间线：' + TIMELINE)
  process.exit(1)
}

const timeline = JSON.parse(fs.readFileSync(TIMELINE, 'utf8'))
const LIVE_EST = timeline.liveDurEstimate || 70
// 期次年份优先从时间线 id（如 "1962-20min"）里取；取不到写 0，不猜。
const PLAN_YEAR = parseInt((String(timeline.id || '').match(/\d{4}/) || [])[0] || '0', 10)

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const plan = {
  state: 'idle',      // idle | loading | ready | failed
  total: 0,
  title: timeline.title || '',
  provider: '',
  planMs: 0,
  at: 0,
  items: []
}

let synthQueue = []
let synthRunning = false
let stats = { ttsOk: 0, ttsFail: 0, fallbackUsed: 0 }
// 规划代次。每调一次 reset() 就 +1，异步回调回来先对一下代次：
// 对不上说明这期间又有人按了「重新生成」，这份结果属于已经被丢弃的那一版，
// 直接扔掉。否则连点两次 /reset 会让新的一版在文本还没到时就被标成 ready。
let planGen = 0
// RDS 期次 id。每次规划成功开一期；异步回来先比 seq，过期的那一期直接丢弃。
let episodeId = null
let episodeSeq = 0

function log(kind, msg) {
  const d = new Date()
  const t = [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map(n => String(n).padStart(2, '0')).join(':')
  const mark = { error: '✗', warn: '!', ok: '✓', tts: '♪', plan: '≡', reset: '↺' }[kind] || '·'
  console.log(`[${t}] ${mark} ${msg}`)
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function sendJSON(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8')
  res.writeHead(code, {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

// 家庭码是绑定凭证，公网裸奔时不能谁都能读。
// 规则：配置了 SERVER_TOKEN 就走上面的统一鉴权；没配置时只允许本机/局域网来取。
function isPrivateIp(ip) {
  const a = String(ip || '').replace(/^::ffff:/, '')
  if (a === '127.0.0.1' || a === '::1') return true
  const m = /^(\d{1,3})\.(\d{1,3})\./.exec(a)
  if (!m) return false
  const x = +m[1]
  const y = +m[2]
  return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  return fwd || (req.socket && req.socket.remoteAddress) || ''
}

// 极简限流：防公网枚举家庭码、防事件接口被刷盘。不追求精确，够用即可。
const rateHits = new Map()
function allowRate(key, max, windowMs) {
  const now = Date.now()
  if (rateHits.size > 1000) {
    for (const [k, v] of rateHits) if (now - v.at > windowMs) rateHits.delete(k)
  }
  const rec = rateHits.get(key)
  if (!rec || now - rec.at > windowMs) {
    rateHits.set(key, { at: now, n: 1 })
    return true
  }
  if (rec.n >= max) return false
  rec.n++
  return true
}

// 读请求体：超过上限直接拒绝，不把大包读进内存。
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0
    const chunks = []
    req.on('data', c => {
      n += c.length
      if (n > limit) {
        req.destroy()
        reject(new Error('请求体太大'))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function fmt(sec) {
  const s = Math.round(sec)
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

function estimateTotal() {
  let s = 0
  for (const it of plan.items) s += it.type === 'live' ? (it.dur || LIVE_EST) : (it.dur || 0)
  return s
}

// ---------------------------------------------------------------------------
// RDS：一期一行 episodes + 每段一行 segments。
// 只存元数据，任何失败都不影响播出（db_rds 内部已降级为 no-op）。
// ---------------------------------------------------------------------------
function openEpisode(gen) {
  const seq = ++episodeSeq
  db.startEpisode({
    planNo: gen,
    year: PLAN_YEAR,
    provider: plan.provider,
    totalSegments: plan.total,
    totalDur: Math.round(estimateTotal())
  })
    .then(id => {
      if (seq !== episodeSeq) return
      episodeId = id
      if (!id) return
      for (const it of plan.items) {
        db.upsertSegment(id, {
          idx: it.i,
          type: it.type,
          name: it.name,
          chars: it.chars || 0,
          dur: it.dur || 0,
          // 用段上的当前状态补写：RDS 首次连接可能慢于第一段合成，
          // 那一段的实时 upsert 会因为 episodeId 还是 null 被跳过，这里补回来。
          engine: it.engine || '',
          cached: !!it.cached,
          synthMs: it.synthMs || 0,
          tries: it.tries || 0,
          isFallback: it.state === 'failed'
        })
      }
      log('plan', `已写入 RDS 期次 #${id}（${plan.total} 段）`)
    })
    .catch(() => {})
}

// ---------------------------------------------------------------------------
// 规划：archive/music 直接就绪，只对 live 槽位生成文本
// ---------------------------------------------------------------------------
function reset() {
  const gen = ++planGen
  plan.state = 'loading'
  plan.at = Date.now()
  plan.provider = ''
  // 每轮规划是一次独立的演示，统计必须归零 ——
  // 否则上一次「关掉 TTS 压测」留下的 ttsFail/fallbackUsed 会一直挂着，
  // 下一次明明全绿，/health 里却还写着 8 次失败。
  stats = { ttsOk: 0, ttsFail: 0, fallbackUsed: 0 }
  synthQueue = []
  episodeId = null

  plan.items = timeline.items.map((it, i) => {
    if (it.type === 'live') {
      return {
        i, type: 'live', name: it.name || ('小事件' + (i + 1)),
        text: '', chars: 0, state: 'pending',
        key: null, synthMs: 0, tries: 0, err: null, cached: false, size: 0, dur: 0
      }
    }
    return {
      i, type: it.type, name: it.name || it.type,
      url: it.url, dur: it.dur || 0, state: 'ready'
    }
  })

  try {
    const familyPlanRes = familyPlan.planOnce({ items: plan.items })
    plan.items = familyPlanRes.items
    familyPlan.commit(familyPlanRes.insertedIds)
  } catch (e) {
    log('warn', 'family 段插入失败，跳过（不影响主链路）：' + (e && e.message))
  }

  plan.total = plan.items.length

  const liveItems = plan.items.filter(x => x.type === 'live')
  log('reset', `时间线 ${plan.total} 段（live ${liveItems.length} / ` +
    `archive ${plan.items.filter(x => x.type === 'archive').length} / ` +
    `music ${plan.items.filter(x => x.type === 'music').length}），预计 ${fmt(estimateTotal())}`)

  if (!liveItems.length) {
    plan.state = 'ready'
    return
  }

  const t0 = Date.now()
  llm.generate({ n: liveItems.length, year: 1962 })
    .then(r => {
      if (gen !== planGen) {
        log('warn', `规划 #${gen} 的结果已过期（当前 #${planGen}），丢弃`)
        return
      }
      plan.provider = r.provider + (r.model ? '/' + r.model : '')
      plan.planMs = Date.now() - t0
      r.texts.forEach((t, k) => {
        const it = liveItems[k]
        if (!it) return
        it.text = t
        it.chars = t.length
        it.state = 'text_ready'
      })
      for (const it of liveItems) {
        if (it.state === 'pending') {
          it.state = 'failed'
          it.err = `只拿到 ${r.texts.length} 段文本，缺第 ${it.i + 1} 段`
        }
      }
      plan.state = 'ready'
      log('plan', `${r.texts.length} 段文本就绪 ${plan.planMs}ms（${plan.provider}）` +
        (r.note ? ' — ' + r.note : ''))

      // 文本就绪后开一期：provider 与各段字数这时才齐。
      openEpisode(gen)

      // 只预热「第一个 live 段」和「它后面那个」。
      // 不把 6 段全排进去：串行合成会把第一个 live 段挤到队尾，
      // 而它在 84 秒后就该播了 —— 优先保证离播放最近的那段先就绪。
      const firstLive = liveItems[0]
      if (firstLive) {
        enqueue(firstLive.i)
        const next = liveItems[1]
        if (next) enqueue(next.i)
      }
    })
    .catch(e => {
      if (gen !== planGen) {
        log('warn', `规划 #${gen} 失败但已过期，忽略：${e.message}`)
        return
      }
      plan.state = 'failed'
      plan.planMs = Date.now() - t0
      liveItems.forEach(it => { it.state = 'failed'; it.err = '规划失败：' + e.message })
      log('error', '规划失败，live 段全走兜底：' + e.message)
    })
}

// ---------------------------------------------------------------------------
// 合成：串行，一次一段
// 为什么不并发：本机 TTS 承载并发有限，3 段并发只会互相抢 CPU 与连接，
// 总时长不变而单段 p95 变差。我们有的是时间（一段播 70 秒），不需要并发。
// ---------------------------------------------------------------------------
function enqueue(i) {
  const it = plan.items[i]
  if (!it || it.type !== 'live') return
  if (it.state !== 'text_ready') return
  if (synthQueue.includes(i)) return
  synthQueue.push(i)
  pump()
}

async function pump() {
  if (synthRunning) return
  synthRunning = true
  try {
    while (synthQueue.length) {
      const i = synthQueue.shift()
      const it = plan.items[i]
      if (!it || it.state !== 'text_ready') continue

      it.state = 'synthesizing'
      const t0 = Date.now()
      try {
        const r = await callTts(it.text)
        const f = path.join(CACHE, r.key + '.mp3')
        const size = fs.existsSync(f) ? fs.statSync(f).size : 0
        if (size < MIN_BYTES) throw new Error(`合成产物无效：${size} 字节`)

        it.key = r.key
        it.synthMs = Date.now() - t0
        it.cached = !!r.cached
        it.size = size
        // 腾讯云输出是 16kHz / 32kbps CBR，字节数 ÷ 4000 就是秒数。
        // 实测校验：189585 字节 / 47.34s = 4004 —— 误差 0.1%，够用来算总时长。
        it.dur = Math.round(size / 4000 * 10) / 10
        it.state = 'ready'
        it.err = null
        it.engine = r.engine || ''
        stats.ttsOk++
        log('tts', `第 ${i + 1} 段（${it.name}）就绪 ${it.synthMs}ms ${it.chars}字 ` +
          `${(size / 1024).toFixed(0)}KB${r.cached ? '（缓存）' : ''}`)
        db.upsertSegment(episodeId, {
          idx: i,
          type: 'live',
          name: it.name,
          chars: it.chars,
          dur: it.dur,
          engine: r.engine || '',
          cached: !!r.cached,
          synthMs: it.synthMs,
          tries: it.tries,
          isFallback: false
        })
      } catch (e) {
        it.tries++
        if (it.tries < 2) {
          it.state = 'text_ready'
          it.err = e.message
          log('warn', `第 ${i + 1} 段合成失败，稍后重试一次：${e.message}`)
          setTimeout(() => enqueue(i), 200)
        } else {
          it.state = 'failed'
          it.err = e.message
          stats.ttsFail++
          stats.fallbackUsed++
          log('error', `第 ${i + 1} 段合成最终失败，已切兜底：${e.message}`)
          db.upsertSegment(episodeId, {
            idx: i,
            type: 'live',
            name: it.name,
            chars: it.chars,
            dur: 0,
            engine: '',
            cached: false,
            synthMs: 0,
            tries: it.tries,
            isFallback: true
          })
        }
      }
    }
  } finally {
    synthRunning = false
  }
}

function callTts(text) {
  return new Promise((resolve, reject) => {
    const u = TTS_BASE + '/tts?text=' + encodeURIComponent(text)
    const req = http.get(u, { timeout: TTS_TIMEOUT }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', d => { body += d })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error('TTS HTTP ' + res.statusCode + ' ' + body.slice(0, 160)))
        }
        let j
        try { j = JSON.parse(body) } catch (e) { return reject(new Error('TTS 返回不是 JSON')) }
        if (!j.url) return reject(new Error('TTS 返回里没有 url'))
        const m = /([a-f0-9]{16})\.mp3/.exec(j.url)
        if (!m) return reject(new Error('TTS 返回的 url 解析不出缓存 key：' + j.url))
        resolve({ key: m[1], cached: j.cached, ms: j.ms, engine: j.engine })
      })
    })
    req.on('timeout', () => {
      req.destroy(new Error('TTS 超时 ' + TTS_TIMEOUT + 'ms（服务没起？）'))
    })
    req.on('error', reject)
  })
}

// ---------------------------------------------------------------------------
// 负载
// ---------------------------------------------------------------------------
function itemBrief(it) {
  if (it.type !== 'live') {
    const brief = { i: it.i, type: it.type, name: it.name, dur: it.dur, state: 'ready', url: it.url }
    if (it.type === 'family') {
      brief.ask = !!it.ask
      brief.from = it.from
    }
    return brief
  }
  return {
    i: it.i, type: 'live', name: it.name,
    state: it.state, chars: it.chars, synthMs: it.synthMs, tries: it.tries, err: it.err,
    preview: it.text ? it.text.slice(0, 20) + '…' : ''
  }
}

function segReadyPayload(it) {
  if (it.type !== 'live') {
    const p = { ready: true, i: it.i, type: it.type, name: it.name, url: it.url, dur: it.dur, fallback: false }
    if (it.type === 'family') {
      p.ask = !!it.ask
      p.from = it.from
    }
    return p
  }
  return {
    ready: true, i: it.i, type: 'live', name: it.name, fallback: false,
    url: '/audio/' + it.key + '.mp3',
    chars: it.chars, synthMs: it.synthMs, cached: !!it.cached, size: it.size || 0,
    dur: it.dur || 0,
    text: it.text
  }
}

function segFallbackPayload(it) {
  return {
    ready: true, i: it.i, type: 'live', name: it.name, fallback: true,
    url: '/audio/_fallback.mp3',
    chars: 0, synthMs: 0,
    reason: it.err || '未知原因', text: ''
  }
}

// ---------------------------------------------------------------------------
// Range（逻辑与 media_server.js 一致，已实测 206/416，别改）
// ---------------------------------------------------------------------------
function parseRange(header, size) {
  if (!header) return null
  const s = String(header).trim()
  if (s.includes(',')) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(s)
  if (!m) return null
  const hasStart = m[1] !== ''
  const hasEnd = m[2] !== ''
  if (!hasStart && !hasEnd) return { invalid: true }
  if (!hasStart) {
    const n = parseInt(m[2], 10)
    if (!Number.isFinite(n) || n <= 0) return { invalid: true }
    return { start: Math.max(0, size - n), end: size - 1 }
  }
  const start = parseInt(m[1], 10)
  let end = hasEnd ? parseInt(m[2], 10) : size - 1
  if (!Number.isFinite(start) || start >= size) return { invalid: true }
  if (!Number.isFinite(end) || end >= size) end = size - 1
  if (start > end) return { invalid: true }
  return { start, end }
}

function serveFile(req, res, file) {
  let stat
  try { stat = fs.statSync(file) } catch (e) {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    return res.end('not found')
  }
  if (!stat.isFile() || stat.size <= 0) {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    return res.end('empty')
  }

  const size = stat.size
  const base = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': 'audio/mpeg',
    'Accept-Ranges': 'bytes'
  }
  const range = parseRange(req.headers.range, size)

  if (range && range.invalid) {
    res.writeHead(416, { ...base, 'Content-Range': `bytes */${size}` })
    return res.end()
  }
  if (range) {
    res.writeHead(206, {
      ...base,
      'Content-Length': range.end - range.start + 1,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`
    })
    if (req.method === 'HEAD') return res.end()
    return pipeFile(file, res, { start: range.start, end: range.end })
  }
  res.writeHead(200, { ...base, 'Content-Length': size })
  if (req.method === 'HEAD') return res.end()
  return pipeFile(file, res)
}

/**
 * 发文件。必须挂 error：stat 成功到 open 之间文件可能已经被删掉
 * （clear_cache.js --yes 干的正是这件事），这时 ReadStream 会发 'error'，
 * 没人听就是进程级未捕获异常 —— 一条请求带走整个调度器。
 */
function pipeFile(file, res, opts) {
  const stream = opts ? fs.createReadStream(file, opts) : fs.createReadStream(file)
  stream.on('error', err => {
    log('error', '读文件失败 ' + path.basename(file) + '：' + err.message)
    try { res.destroy() } catch (e) {}
  })
  stream.pipe(res)
  return stream
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
/**
 * 请求级兜底：handler 里抛什么错都只毁掉这一次请求，服务继续活着。
 * 之前 decodeURIComponent 抛的 URIError 没人接，一条畸形 URL 就能把调度器打死。
 */
function failRequest(res, e) {
  console.error('[!! 请求异常] ' + (e && e.stack ? e.stack : e))
  try {
    if (res.headersSent) return res.destroy()
    res.writeHead(500, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('internal error')
  } catch (e2) {}
}

// 进程级兜底：漏网的异常只打日志、不退出。
// 现场演的是 22 分钟的连续链路，因为一个畸形请求整条断掉的代价，
// 远大于「带着一个可能已经脏了的状态继续跑」——日志里有 !! 前缀，事后能查。
process.on('uncaughtException', e => console.error('[!! 未捕获异常] ' + (e && e.stack ? e.stack : e)))
process.on('unhandledRejection', e => console.error('[!! 未处理的 rejection] ' + (e && e.stack ? e.stack : e)))

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => failRequest(res, e))
})

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost')
  const p = u.pathname

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      // FEATURES-V2 §4.3：/memory 与 /events 需要 POST，其余仍是 GET/HEAD
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS'
    })
    return res.end()
  }

  // 默认只读；只有 /memory 与 /events 接受 POST（见 FEATURES-V2 §4.3）
  // P1 新增两个写入口：/family/join（凭码加入）与 /voice（上传留言）
  const writeRoute = p === '/events' || p === '/memory' ||
    p === '/voice' || p === '/voice/' || p === '/family/join' ||
    // 子女端删除 / 老人端退回队列：POST /voice/<id>/(delete|uninsert)
    /^\/voice\/[a-f0-9]{8}\/(delete|uninsert)$/.test(p)
  if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && writeRoute)) {
    res.writeHead(405, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('method not allowed')
  }

  // 对外鉴权：生产模式必须配 SERVER_TOKEN。未配置时行为与拆分前一致（开发模式）。
  // /reset、/ensure、/seg 都会触发合成，公网裸奔会被刷 TTS 额度。
  //
  // 例外：子女端 H5 用的是「家庭 token」（X-Family-Token），不是 SERVER_TOKEN。
  // 让 H5 用户去知道 SERVER_TOKEN 是不现实的，所以这几个路由自己校验家庭 token；
  // /h5 静态页与 /family/join 是公开入口，前者无数据、后者凭 6 位码 + 限流。
  const token = process.env.SERVER_TOKEN || ''
  const familyRoute = p === '/family/join' || p === '/family/members' ||
    p === '/voice' || p === '/voice/' || p === '/voice/list' ||
    p.indexOf('/voice/') === 0 || p.indexOf('/h5') === 0
  if (token && !familyRoute && String(req.headers['x-demo-token'] || u.searchParams.get('token') || '') !== token) {
    res.writeHead(401, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({
      error: '需要口令',
      hint: '所有请求需带 X-Demo-Token 头（值见 server/.env 的 SERVER_TOKEN）'
    }))
  }

  if (p === '/') {
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end([
      '段落调度器已启动',
      '  时间线：' + timeline.title + '（' + timeline.items.length + ' 段，预计 ' + fmt(estimateTotal()) + '）',
      '',
      '  /health                全局状态',
      '  /plan                  整期时间线',
      '  /reset                 重新生成 live 段文本',
      '  /seg?i=0&wait=5000     要第 i 段地址',
      '  /ensure?i=1&ahead=4    提前备货',
      '  /audio/<key>.mp3       live 段音频（Range 已支持）',
      '  /media/dist/<file>     archive / music 素材（Range 已支持）',
      '  /family/code           家庭码（公网需口令）',
      '  /memory                台本记忆三字段（GET / POST）',
      '  /events                被动事件流（POST，批量）',
      '',
      'TTS 上游：' + TTS_BASE,
      ''
    ].join('\n'))
  }

  if (p === '/health') {
    return sendJSON(res, 200, {
      ok: true,
      port: PORT,
      ttsBase: TTS_BASE,
      title: plan.title,
      plan: { state: plan.state, total: plan.total, provider: plan.provider, planMs: plan.planMs },
      estimate: fmt(estimateTotal()),
      states: plan.items.map(x => x.type + ':' + x.state),
      queue: synthQueue.length,
      synthRunning,
      stats,
      rds: db.probe()
    })
  }

  // -------------------------------------------------------------------------
  // FEATURES-V2：家庭码 / 台本记忆 / 被动事件流
  // -------------------------------------------------------------------------
  if (p === '/family/code') {
    if (!allowRate('family:' + clientIp(req), 6, 60 * 1000)) {
      return sendJSON(res, 429, { error: '请求太频繁，稍后再试' })
    }
    if (!token && !isPrivateIp(clientIp(req))) {
      return sendJSON(res, 403, {
        error: '家庭码只在本机/局域网可取',
        hint: '生产环境请设置 SERVER_TOKEN；未配置时公网读不到'
      })
    }
    const family = store.getFamily()
    return sendJSON(res, 200, { ok: true, code: family.code, createdAt: family.createdAt })
  }

  if (p === '/memory') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJSON(res, 200, Object.assign({ ok: true }, store.getMemory()))
    }
    let raw
    try {
      raw = await readBody(req, 8 * 1024)
    } catch (e) {
      return sendJSON(res, 413, { error: '请求体太大（上限 8KB）' })
    }
    let body
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch (e) {
      return sendJSON(res, 400, { error: 'JSON 解析失败' })
    }
    return sendJSON(res, 200, Object.assign({ ok: true }, store.patchMemory(body)))
  }

  if (p === '/events') {
    if (!allowRate('events:' + clientIp(req), 120, 60 * 1000)) {
      return sendJSON(res, 429, { error: '请求太频繁' })
    }
    let raw
    try {
      raw = await readBody(req, 64 * 1024)
    } catch (e) {
      return sendJSON(res, 413, { error: '请求体太大（上限 64KB）' })
    }
    let body
    try {
      body = raw ? JSON.parse(raw) : null
    } catch (e) {
      return sendJSON(res, 400, { error: 'JSON 解析失败' })
    }
    if (!body || !Array.isArray(body.events)) {
      return sendJSON(res, 400, { error: '缺少 events 数组' })
    }
    if (body.events.length > 50) {
      return sendJSON(res, 413, { error: '一次最多 50 条事件' })
    }
    const r = store.appendEvents(body.events)
    return sendJSON(res, 200, { ok: true, saved: r.saved, ignored: r.ignored })
  }

  if (p === '/plan') {
    // 留言可能是时间线建好之后才传上来的（子女随时会录）。
    // 这里做一次轻量补插：有待播留言、而当前时间线里还没有 family 段，就插到第 0 段。
    // 不重建整期 —— 其它段与老人的续播点都不动，只是前面多一问。
    try {
      if (!plan.items.some(it => it.type === 'family')) {
        const fp = familyPlan.planOnce({ items: plan.items })
        if (fp.insertedIds && fp.insertedIds.length) {
          plan.items = fp.items
          plan.total = fp.items.length
          familyPlan.commit(fp.insertedIds)
          log('mm', '时间线补插 ' + fp.insertedIds.length + ' 条家人留言')
        }
      }
    } catch (e) {
      log('warn', 'family 段补插失败（不影响播出）：' + (e && e.message))
    }

    return sendJSON(res, 200, {
      ok: true,
      state: plan.state,
      title: plan.title,
      total: plan.total,
      provider: plan.provider,
      planMs: plan.planMs,
      estimateSec: Math.round(estimateTotal()),
      items: plan.items.map(itemBrief)
    })
  }

  if (p === '/reset') {
    reset()
    return sendJSON(res, 200, { ok: true, total: plan.total, note: '文本正在重新生成，轮询 /plan' })
  }

  if (p === '/ensure') {
    const i = parseInt(u.searchParams.get('i') || '0', 10)
    // 上限从 10 放宽到 20：整期 16 段，写死 10 会让「一次预热全片」只覆盖前 10 段，
    // 后 6 段永远等不到入队（表现是 /ensure 返回 queued=0 而段还是 text_ready）。
    // 正常播放时客户端是滚动调用的（i+1、i+2），本来碰不到这个上限，但演示前想
    // 一键把整期都备好时就会踩到。
    const ahead = Math.min(parseInt(u.searchParams.get('ahead') || '4', 10), 20)
    let n = 0
    for (let k = i; k < i + ahead; k++) {
      const it = plan.items[k]
      if (it && it.type === 'live' && it.state === 'text_ready') { enqueue(k); n++ }
    }
    return sendJSON(res, 200, { ok: true, queued: n, i, ahead })
  }

  if (p === '/seg') {
    const i = parseInt(u.searchParams.get('i') || '0', 10)
    const wait = Math.max(0, Math.min(parseInt(u.searchParams.get('wait') || '0', 10), 20000))
    const it = plan.items[i]

    if (!it) {
      return sendJSON(res, 404, { ready: false, i, error: `没有第 ${i + 1} 段（共 ${plan.total} 段）` })
    }

    // 非 live 段（archive/music）永远就绪，直接给地址
    if (it.type !== 'live') return sendJSON(res, 200, segReadyPayload(it))

    // 有人在等这一段 —— 说明它该开始合成了
    if (it.state === 'text_ready') enqueue(i)

    const deadline = Date.now() + wait
    for (;;) {
      // 等的时候节目单可能被 /reset 换掉了：手里这个 it 已经不属于新的 plan，
      // 它的 state 永远不会再变，继续等只会让客户端白等到超时。
      if (plan.items[i] !== it) {
        return sendJSON(res, 202, {
          ready: false, i, state: 'replanning', waitedMs: wait,
          hint: '节目单正在重新生成，稍后重问这一段'
        })
      }
      if (it.state === 'ready') return sendJSON(res, 200, segReadyPayload(it))
      if (it.state === 'failed') return sendJSON(res, 200, segFallbackPayload(it))
      if (Date.now() >= deadline) {
        return sendJSON(res, 202, {
          ready: false, i, state: it.state, waitedMs: wait,
          hint: it.state === 'pending' ? '文本还在生成'
            : (it.state === 'synthesizing' ? '音频还在合成' : it.state)
        })
      }
      await sleep(60)
    }
  }

  if (p.startsWith('/audio/')) {
    const safe = path.basename(p.slice('/audio/'.length))
    const file = safe === '_fallback.mp3' ? FALLBACK : path.join(CACHE, safe)
    return serveFile(req, res, file)
  }

  if (p.startsWith('/media/dist/')) {
    let rel
    try {
      rel = decodeURIComponent(p.slice('/media/dist/'.length))
    } catch (e) {
      // 非法百分号编码（%E0%A4%A 之类）：是客户端写错了，不是服务端故障
      res.writeHead(400, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('bad request: malformed percent-encoding')
    }
    const abs = path.resolve(DIST, rel)
    // 必须仍在 dist 之内，防 ../ 穿越
    if (abs !== DIST && !abs.startsWith(DIST + path.sep)) {
      res.writeHead(403, { 'Access-Control-Allow-Origin': '*' })
      return res.end('forbidden')
    }
    return serveFile(req, res, abs)
  }

  // P1：子女端 H5 与家庭绑定。放在最后，不干扰上面已经稳定的主链路路由
  if (await familyApi.handle(req, res, u)) return

  res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
  res.end('not found')
}

server.on('clientError', (err, socket) => {
  try { socket.destroy() } catch (e) {}
})

function scanNics() {
  const out = []
  const nics = os.networkInterfaces()
  for (const k of Object.keys(nics)) {
    for (const ni of nics[k] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push({ name: k, ip: ni.address })
    }
  }
  return out
}

// 生产部署的硬闸：7797 会直接面对公网，没口令就不许起来。
if (process.env.NODE_ENV === 'production' && !process.env.SERVER_TOKEN) {
  console.error('[启动失败] NODE_ENV=production 时必须设置 SERVER_TOKEN（见 .env.example）')
  process.exit(1)
}

server.listen(PORT, '0.0.0.0', () => {
  const ips = scanNics()
  console.log('')
  console.log('段落调度器已启动')
  // 段数不在这里打：plan.items 要等 reset() 才填，此处恒为 0（曾经打出「分 0 段」）。
  // reset() 自己会用一行完整交代「时间线 N 段（live/archive/music），预计 mm:ss」。
  console.log('  时间线      ' + timeline.title)
  console.log('  本机        http://localhost:' + PORT)
  ips.forEach((x, i) => {
    console.log('  ' + (i === 0 ? '局域网 ★  ' : '局域网      ') +
      ('http://' + x.ip + ':' + PORT).padEnd(30) + '[' + x.name + ']')
  })
  console.log('  TTS 上游    ' + TTS_BASE)
  console.log('  兜底段      ' + (fs.statSync(FALLBACK).size / 1024).toFixed(0) + ' KB')
  console.log('  Range       已支持（206 / 416）')
  console.log('')
  console.log('  ⚠ 记得同时起着 tts_server.js，否则 live 段全部走兜底')
  console.log('')

  reset()
  const est = estimateTotal()
  log('plan', '预计总时长 ' + fmt(est) + (est >= 1200 ? ' ✓ 满足 ≥20 分钟' : ' ✗ 不足 20 分钟！'))
})

let nicSig = scanNics().map(x => x.ip).join(',')
setInterval(() => {
  const s = scanNics().map(x => x.ip).join(',')
  if (s !== nicSig) {
    nicSig = s
    console.log('')
    console.log('—— 网卡变了，地址已更新 ——')
    scanNics().forEach(x => console.log('  http://' + x.ip + ':' + PORT + '  [' + x.name + ']'))
    console.log('')
  }
}, 3000).unref()
