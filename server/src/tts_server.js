#!/usr/bin/env node
/**
 * 本地 TTS 服务（开发期）
 * ----------------------
 * 为什么需要它：小程序的 BackgroundAudioManager 只认网络地址，
 * 而 TTS 服务的 Key 也绝不能放进小程序（会被抓包）。
 * 所以必须有一层自己的服务。
 *
 * 接口
 *   GET /tts?text=...&voice=...   合成，返回 { url, ms, cached }
 *   GET /cache/<hash>.mp3         音频本体
 *   GET /health                   存活检查
 *
 * 用法
 *   node src/tts_server.js            # 默认端口 7788
 *   node src/tts_server.js 8000
 *
 * 局域网真机调试：手机和电脑连同一个 WiFi，用电脑的内网 IP 访问
 *   http://192.168.x.x:7788/tts?text=你好
 */

require('./load_env')
const http = require('http')
const { spawn, spawnSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const config = require('./config')
const { TtsPool } = require('./tts_pool')
const tencent = require('./tts_tencent')
const huawei = require('./tts_huawei')
const redisCache = require('./cache_redis')

const PORT = parseInt(process.argv[2] || '7788', 10)
const CACHE = path.join(__dirname, '.tts-cache')
const DEFAULT_VOICE = 'zh-CN-YunyangNeural'
const DEFAULT_RATE = '-10%'
// 常驻池规模：太大反而会拖慢（本机实测 3 个并发已经够，再多只会抢 CPU 和带宽）
const POOL_SIZE = parseInt(process.env.TTS_POOL_SIZE || '3', 10)
// 单次合成的字数上限。腾讯云单请求上限 140 字，超了会被 splitText 切成多请求，
// 2000 字 ≈ 15 个并发请求 ≈ 7 分钟音频 —— 正常稿子 70–90 字，离上限很远。
// 这道闸不是为了限制自己人，是为了别让局域网里任何一个设备把免费额度刷穿。
const MAX_TTS_CHARS = parseInt(process.env.TTS_MAX_CHARS || '2000', 10)
// 整条引擎链的总预算。7797 调 7788 的超时是 20s，这里必须留出余量：
// 否则一级引擎慢死，7797 会先判失败，腾讯、edge 连上场机会都没有。
const CHAIN_BUDGET_MS = parseInt(process.env.TTS_CHAIN_BUDGET_MS || '18000', 10)
// 每级引擎的重试次数。华为放在首位时只给 1 次：超时 7s 再重试一次，
// 腾讯就只剩几秒，降级等于没发生；快速失败、把时间留给下一级更可靠。
// 腾讯保持原有 4 次，默认路径的行为不变。
const RETRY_BY_ENGINE = { huawei: 1, tencent: 4, edge: 2 }

// Linux 上通常只有 python3，写死 'python' 会让 edge-tts 直接起不来。
// TTS_PYTHON 显式指定优先，否则按平台探测。
function resolvePython() {
  if (process.env.TTS_PYTHON) return process.env.TTS_PYTHON
  for (const c of ['python3', 'python']) {
    const r = spawnSync(c, ['--version'], { stdio: 'ignore' })
    if (!r.error && r.status === 0) return c
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}
const PYTHON = resolvePython()

fs.mkdirSync(CACHE, { recursive: true })

let pool = null          // 常驻池；起不来时为 null，退回 spawn
let poolState = 'off'    // off | starting | ready | failed

function hashOf(s) {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16)
}

const ENGINE_ORDER = ['huawei', 'tencent', 'edge']

/**
 * 首选引擎。
 * 显式传 engine 就听它的；否则读 TTS_PROVIDER；两者都没有时保持腾讯云优先。
 * 默认不切华为：替换音色前必须先人工试听（AGENTS 第 4 节 A 项）。
 */
function preferredEngine(wanted) {
  for (const e of [wanted, process.env.TTS_PROVIDER]) {
    if (e === 'huawei' || e === 'tencent' || e === 'edge') return e
  }
  return 'tencent'
}

/** 没有凭据的云引擎直接跳过，不算一次失败、不产生重试延迟。 */
function engineUsable(engine) {
  if (engine === 'huawei') return huawei.hasCreds()
  if (engine === 'tencent') return tencent.hasCreds()
  return true
}

/**
 * 从首选引擎往后截取回退链：
 *   huawei  → huawei → tencent → edge
 *   tencent → tencent → edge
 *   edge    → edge
 * 每次请求重新读密钥文件（位置见 src/config.js），所以填完不用重启服务。
 */
function resolveChain(wanted) {
  const first = preferredEngine(wanted)
  const chain = ENGINE_ORDER.slice(ENGINE_ORDER.indexOf(first)).filter(engineUsable)
  return chain.length ? chain : ['edge']
}

function resolveEngine(wanted) {
  return resolveChain(wanted)[0]
}

/**
 * 局域网口令。存在的理由：/tts 是唯一会花钱的接口，而这个服务 listen 在 0.0.0.0。
 * 同一个 WiFi 下任何设备（包括隔壁工位的电脑）都能拿它刷免费额度。
 *
 * 规则：
 *   · 本机回环（调度器、开发者工具）永远放行 —— 它们本来就在同一台机器上
 *   · 其它来源必须带口令：请求头 X-Demo-Token 或查询串 ?token=
 *   · 没配口令时不做拦截，但启动日志会明确警告
 */
function cfgToken() {
  if (process.env.TTS_TOKEN) return process.env.TTS_TOKEN
  const j = config.loadRaw()
  return (j && j.server && j.server.token) || ''
}

function isLoopback(req) {
  const a = (req.socket && req.socket.remoteAddress) || ''
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

function cacheFile(engine, voice, rate, text) {
  const key = hashOf([engine, voice, rate, text].join('|'))
  return { key, file: path.join(CACHE, key + '.mp3') }
}

/**
 * 给单次合成套一个总预算。tencent.synthesize 内部固定 20s 超时，
 * 单靠它会把 7797 的 20s 顶穿，所以链上每一级都受 deadline 约束。
 * 超时后底层请求可能还在跑，但结果会被丢弃——下一次尝试会重新发。
 */
function callWithDeadline(start, deadline, label) {
  const ms = deadline - Date.now()
  if (ms <= 0) return Promise.reject(new Error(label + ' 超出总预算 ' + CHAIN_BUDGET_MS + 'ms'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(label + ' 超出总预算 ' + CHAIN_BUDGET_MS + 'ms')),
      ms
    )
    Promise.resolve().then(start).then(
      r => { clearTimeout(timer); resolve(r) },
      e => { clearTimeout(timer); reject(e) }
    )
  })
}

async function synthesizeHuawei(text, file) {
  const t0 = Date.now()
  const r = await huawei.synthesize(text, { out: file })
  return {
    file,
    cached: false,
    ms: Date.now() - t0,
    via: 'huawei',
    chunks: r.chunks,
    netMs: r.netMs
  }
}

async function synthesize(text, opts = {}) {
  const voice = opts.voice || DEFAULT_VOICE
  const rate = opts.rate || DEFAULT_RATE
  const chain = resolveChain(opts.engine)
  const deadline = Date.now() + CHAIN_BUDGET_MS
  let lastErr = null

  for (let idx = 0; idx < chain.length; idx++) {
    const engine = chain[idx]
    // 华为的 voice/rate 与 edge 不是同一套参数；把 property/speed/sampleRate
    // 纳入缓存 key，否则试听完换了音色还会命中旧音频。
    const hwCfg = engine === 'huawei' ? huawei.loadSecrets() : null
    const cacheVoice = engine === 'huawei'
      ? `${hwCfg.property}|${hwCfg.speed}|${hwCfg.sampleRate}`
      : voice
    const { key, file } = cacheFile(
      engine,
      cacheVoice,
      engine === 'huawei' ? 'default' : rate,
      text
    )

    if (fs.existsSync(file) && fs.statSync(file).size > 0) {
      return { file, key, cached: true, ms: 0, engine }
    }

    // Redis 命中：先把音频落回本地，再返回。
    // 必须落盘 —— /cache/<key>.mp3 是从 CACHE 目录读文件的，只回 key 不给文件就是 404。
    const shared = await redisCache.get(key)
    if (shared && shared.length > 0) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, shared)
        return { file, key, cached: true, ms: 0, engine, via: 'redis' }
      } catch (e) {
        console.warn('[tts] Redis 命中但写本地失败，继续真实合成：' + e.message)
      }
    }

    const tries = RETRY_BY_ENGINE[engine] || 1
    for (let attempt = 1; attempt <= tries; attempt++) {
      if (Date.now() >= deadline) break
      try {
        const r = await callWithDeadline(
          () => engine === 'huawei'
            ? synthesizeHuawei(text, file)
            : engine === 'tencent'
              ? synthesizeTencent(text, file)
              : synthesizeEdge(text, voice, rate, file, key),
          deadline,
          engine
        )
        r.key = key
        r.engine = engine
        // 写回 Redis。失败不影响本次结果（cache_redis 内部已降级为本地缓存）。
        // 等它写完再返回：多几毫秒，换来「第二轮测全命中」这件事可复现。
        try {
          if (fs.existsSync(file) && fs.statSync(file).size > 0) {
            await redisCache.set(key, fs.readFileSync(file))
          }
        } catch (e) {}
        if (attempt > 1) r.retried = attempt - 1
        if (idx > 0) r.fallbackFrom = chain[0]
        return r
      } catch (e) {
        lastErr = e
        // 半成品必须删掉：留着的话下一次会被 size>0 当成缓存命中，
        // 于是"失败"变成"永久坏缓存"，比失败本身难查得多。
        try { if (fs.existsSync(file)) fs.unlinkSync(file) } catch (e2) {}
        // 参数错误换哪个引擎都一样；缺凭据在 resolveChain 阶段已经过滤掉了
        if (e.code === 'BAD_ARGS') throw e
        if (e.code === 'NO_CREDS') break
        if (attempt < tries && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 200 * attempt))
        }
      }
    }

    if (idx < chain.length - 1) {
      console.warn(`[tts] ${engine} 失败，降级到 ${chain[idx + 1]}：` +
        (lastErr ? lastErr.message : '未知错误'))
    }
  }

  throw lastErr || new Error('所有 TTS 引擎都不可用')
}

async function synthesizeTencent(text, file) {
  const t0 = Date.now()
  const r = await tencent.synthesize(text, { out: file })
  return {
    file,
    cached: false,
    ms: Date.now() - t0,
    via: 'tencent',
    chunks: r.chunks,
    netMs: r.netMs
  }
}

function synthesizeEdge(text, voice, rate, file, key) {
  return new Promise((resolve, reject) => {
    // 有常驻池就走池子：省掉每次 890ms 的 Python 冷启动
    if (poolState === 'ready' && pool && pool.alive > 0) {
      const t0 = Date.now()
      pool.run({ id: key, text, voice, rate, out: file })
        .then(() => {
          if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
            return reject(new Error('worker 返回成功但没有产出文件'))
          }
          resolve({ file, key, cached: false, ms: Date.now() - t0, via: 'pool' })
        })
        .catch(reject)
      return
    }

    const t0 = Date.now()
    const p = spawn(PYTHON, [
      '-m', 'edge_tts',
      '--text', text,
      '--voice', voice,
      '--rate=' + rate,          // 必须用等号：'-10%' 的开头负号会被 argparse 当成新选项
      '--write-media', file
    ], { windowsHide: true })

    let err = ''
    p.stderr.on('data', d => { err += d.toString() })

    p.on('close', code => {
      if (code !== 0 || !fs.existsSync(file)) {
        // 截尾不截头：真正的异常信息在 traceback 最后一行，
        // 截前 300 字只会看到一堆 asyncio 栈帧，什么也说明不了。
        const tail = err.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')
        return reject(new Error('edge-tts 失败: ' + tail.slice(0, 300)))
      }
      resolve({ file, key, cached: false, ms: Date.now() - t0, via: 'spawn' })
    })
    p.on('error', reject)
  })
}

function failRequest(res, cors, e) {
  console.error('[!! 请求异常] ' + (e && e.stack ? e.stack : e))
  try {
    if (res.headersSent) return res.destroy()
    res.writeHead(500, { ...cors, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'internal error' }))
  } catch (e2) {}
}

// 进程级兜底：漏网的异常只打日志、不退出（现场演示不能因为一个坏请求整条断掉）
process.on('uncaughtException', e => console.error('[!! 未捕获异常] ' + (e && e.stack ? e.stack : e)))
process.on('unhandledRejection', e => console.error('[!! 未处理的 rejection] ' + (e && e.stack ? e.stack : e)))

/**
 * 发文件。必须挂 error：stat 到 open 之间文件可能被删（clear_cache.js 正在干这事），
 * ReadStream 的 'error' 没人听就是进程级未捕获异常。
 */
function pipeFile(file, res, opts) {
  const stream = opts ? fs.createReadStream(file, opts) : fs.createReadStream(file)
  stream.on('error', err => {
    console.error('[!! 读文件失败] ' + path.basename(file) + '：' + err.message)
    try { res.destroy() } catch (e) {}
  })
  stream.pipe(res)
  return stream
}

const server = http.createServer((req, res) => {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*'
  }
  try {
    handle(req, res, cors).catch(e => failRequest(res, cors, e))
  } catch (e) {
    failRequest(res, cors, e)
  }
})

async function handle(req, res, cors) {
  const u = new URL(req.url, 'http://localhost')

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors); return res.end()
  }

  // 本服务只有 GET；POST/PUT 没有语义，直接拒掉
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...cors, 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('method not allowed')
  }

  if (u.pathname === '/health') {
    const tcfg = tencent.loadSecrets()
    const hcfg = huawei.loadSecrets()
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({
      ok: true,
      port: PORT,
      cache: fs.readdirSync(CACHE).length,
      pool: poolState,
      poolStats: pool ? pool.stats() : null,
      engines: {
        default: resolveEngine(),
        provider: preferredEngine(),
        chain: resolveChain(),
        huawei: hcfg
          ? { ready: true, region: hcfg.region, endpoint: hcfg.endpoint, property: hcfg.property }
          : { ready: false },
        tencent: tcfg ? { ready: true, voiceType: tcfg.ttsVoiceType, region: tcfg.region } : { ready: false },
        edge: { ready: true, pool: poolState }
      },
      redis: redisCache.probe()
    }))
  }

  if (u.pathname === '/tts') {
    const text = (u.searchParams.get('text') || '').trim()
    const voice = u.searchParams.get('voice') || DEFAULT_VOICE
    const rate = u.searchParams.get('rate') || DEFAULT_RATE
    const engine = resolveEngine(u.searchParams.get('engine'))

    if (!text) {
      res.writeHead(400, { ...cors, 'Content-Type': 'application/json' })
      return res.end(JSON.stringify({ error: 'text 不能为空' }))
    }

    const need = cfgToken()
    if (need && !isLoopback(req)) {
      const got = String(req.headers['x-demo-token'] || u.searchParams.get('token') || '')
      if (got !== need) {
        res.writeHead(401, { ...cors, 'Content-Type': 'application/json; charset=utf-8' })
        return res.end(JSON.stringify({
          error: '需要口令',
          hint: '这个地址只给本机用。局域网访问要在请求头带 X-Demo-Token（值见用户目录 secrets.json 的 server.token）'
        }))
      }
    }

    // 长度闸：一次请求最多 MAX_TTS_CHARS 字。
    // 没有它，局域网里任何一个设备（或一次误粘贴整篇稿子）都能把免费额度刷穿。
    if (text.length > MAX_TTS_CHARS) {
      res.writeHead(413, { ...cors, 'Content-Type': 'application/json; charset=utf-8' })
      return res.end(JSON.stringify({
        error: '文本太长：' + text.length + ' 字，单次上限 ' + MAX_TTS_CHARS + ' 字',
        limit: MAX_TTS_CHARS,
        chars: text.length
      }))
    }

    try {
      const t0 = Date.now()
      const r = await synthesize(text, { engine, voice, rate })
      const host = req.headers.host
      const audioUrl = `http://${host}/cache/${r.key}.mp3`
      const payload = {
        url: audioUrl,
        engine: r.engine,
        via: r.via || r.engine,
        ms: Date.now() - t0,
        synthMs: r.ms,
        netMs: r.netMs != null ? r.netMs : undefined,
        chunks: r.chunks,
        cached: r.cached,
        retried: r.retried || 0,
        chars: text.length,
        voice
      }
      console.log(`[tts] ${r.engine} ${text.length}字 ${payload.ms}ms ${r.cached ? '(缓存)' : ''}` +
        `${payload.retried ? `重试${payload.retried}次 ` : ''}${text.slice(0, 20)}`)
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' })
      res.end(JSON.stringify(payload))
    } catch (e) {
      console.error('[tts] 失败', e.message)
      res.writeHead(500, { ...cors, 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: e.message }))
    }
    return
  }

  if (u.pathname.startsWith('/cache/')) {
    const name = path.basename(u.pathname)
    const file = path.join(CACHE, name)
    if (!fs.existsSync(file)) {
      res.writeHead(404); return res.end('not found')
    }
    const stat = fs.statSync(file)
    const base = { ...cors, 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes' }

    // 必须真处理 Range，不能只声明 Accept-Ranges。
    // iOS 的 BAM 会先发 bytes=0-1 探测，只回 200 全量流的服务表现是「点了没反应」——
    // 这个坑在 media_server 上已经踩过一次，这里不能再踩。
    const range = req.headers.range
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { ...base, 'Content-Range': `bytes */${stat.size}` })
        return res.end()
      }
      let start, end
      if (m[1] === '') {
        // 后缀式：bytes=-2048 表示最后 2KB
        const n = parseInt(m[2], 10)
        start = Math.max(0, stat.size - n)
        end = stat.size - 1
      } else {
        start = parseInt(m[1], 10)
        end = m[2] === '' ? stat.size - 1 : Math.min(parseInt(m[2], 10), stat.size - 1)
      }
      if (isNaN(start) || isNaN(end) || start > end || start >= stat.size) {
        res.writeHead(416, { ...base, 'Content-Range': `bytes */${stat.size}` })
        return res.end()
      }
      res.writeHead(206, {
        ...base,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1
      })
      if (req.method === 'HEAD') return res.end()
      return pipeFile(file, res, { start, end })
    }

    res.writeHead(200, { ...base, 'Content-Length': stat.size })
    if (req.method === 'HEAD') return res.end()
    return pipeFile(file, res)
  }

  res.writeHead(404, cors)
  res.end('not found')
}

server.listen(PORT, '0.0.0.0', () => {
  const ips = []
  const nics = os.networkInterfaces()
  for (const k of Object.keys(nics)) {
    for (const ni of nics[k]) {
      if (ni.family === 'IPv4' && !ni.internal) ips.push(ni.address)
    }
  }
  console.log('TTS 服务已启动')
  console.log('  本机      http://localhost:' + PORT)
  ips.forEach(ip => console.log('  局域网    http://' + ip + ':' + PORT))
  console.log('  真机调试时把小程序里的 HOST 填成局域网那个地址')
  console.log('  缓存目录  ' + CACHE)

  const tk = cfgToken()
  if (tk) {
    console.log('  局域网口令 已启用（本机 127.0.0.1 不需要；其它来源要带 X-Demo-Token）')
  } else {
    console.log('  局域网口令 未配置 —— 同一个 WiFi 下任何设备都能调这个接口刷额度')
    console.log('            跑一次 node src/migrate_secrets.js 会顺手生成一个')
  }

  const chain = resolveChain()
  const hcfg = huawei.loadSecrets()
  const tcfg = tencent.loadSecrets()
  console.log('  默认引擎  ' + chain[0] + '（回退链 ' + chain.join(' → ') + '）')
  console.log('  华为云    ' + (hcfg
    ? `已配置（${hcfg.region} / ${hcfg.endpoint} / ${hcfg.property}）`
    : '未配置（secrets.json 里加 huawei 段）'))
  console.log('  腾讯云    ' + (tcfg
    ? `已配置（VoiceType ${tcfg.ttsVoiceType}，${tcfg.region}）`
    : '未配置'))
  console.log('            想临时换引擎：请求里加 &engine=huawei / tencent / edge')

  // 池子在后台起，不挡服务可用：起好之前请求走 spawn，起好之后自动切池
  poolState = 'starting'
  const t0 = Date.now()
  pool = new TtsPool({
    size: POOL_SIZE,
    python: PYTHON,
    onLog: m => console.log('  [pool] ' + m)
  })
  pool.start()
    .then(() => {
      poolState = 'ready'
      console.log(`  常驻池    ${POOL_SIZE} 个 worker 就绪，耗时 ${Date.now() - t0}ms（省掉每次 890ms 冷启动）`)
    })
    .catch(e => {
      poolState = 'failed'
      console.log('  常驻池    启动失败，退回 spawn 方式：' + e.message)
    })
})
