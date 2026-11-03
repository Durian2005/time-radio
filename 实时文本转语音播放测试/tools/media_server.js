#!/usr/bin/env node
/**
 * 本地媒体服务（开发期）
 * ----------------------
 * 为什么需要它：BackgroundAudioManager 只认 **网络地址**，本地文件路径播不了。
 * 而一期成品 10 MB，不可能塞进小程序包（主包上限 2 MB）。
 * 所以在真机上「听整期」这条路上，必须有一个能给出 http 地址的东西。
 *
 * 与 tts_server.js 的分工：
 *   tts_server.js  —— 实时通路，负责「合成」出音频
 *   media_server.js —— 预生成通路，负责「发」已生成好的音频
 * 两者分开：合成会因为 Key、限流、网络抖动出事，别把播放也一起拖下水。
 *
 * 接口
 *   GET  /manifest.json              可播清单（tools/build_manifest.js 生成）
 *   GET  /media/dist/<file>          成品（含 Range 支持）
 *   GET  /media/samples/<file>       样音
 *   GET  /media/episodes/<file>      台本目录下的间奏等素材
 *   GET  /health                     存活检查
 *   GET  /                           用法提示
 *
 * 用法
 *   node tools/media_server.js          # 默认端口 7799
 *   node tools/media_server.js 8000
 *
 * ⚠️ Range 不是可选项：
 *   iOS 的播放器会先用 Range 探测（bytes=0-1），再分段拉取。
 *   一个只会返回 200 全量流的服务，在 iOS 上表现为「点了没反应」或「一直在缓冲」。
 *   所以本文件实现了 206 / Content-Range / 416，别为了省事删掉。
 */

const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const PORT = parseInt(process.argv[2] || process.env.PORT || '7799', 10)

// 只开放这三个目录，别的一律不认（防止 ../ 爬到整个项目）
const MOUNTS = {
  dist: path.join(ROOT, 'dist'),
  samples: path.join(ROOT, 'samples'),
  episodes: path.join(ROOT, 'episodes')
}

const MIME = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg'
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Length,Content-Range,Accept-Ranges'
}

/**
 * 解析单段 Range。多段（带逗号）不支持 —— 按 HTTP 规范可以忽略 Range 直接返回全量。
 * 返回 null = 忽略（200 全量）；{invalid:true} = 416。
 */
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
    // bytes=-500  取末尾 500 字节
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

// 把 URL 路径映射到磁盘路径，越界一律 null
function resolveFile(urlPath) {
  const parts = urlPath.split('/').filter(Boolean) // ['media','dist','x.mp3']
  if (parts[0] !== 'media' || parts.length < 3) return null
  const mount = MOUNTS[parts[1]]
  if (!mount) return null

  // 非法百分号编码（%E0%A4%A 之类）会抛 URIError。这里就地吞掉、当越界处理：
  // 调用方会回 403，服务不受影响。之前没接，实测一条这样的 URL 就能让整个服务退出。
  let rel
  try {
    rel = decodeURIComponent(parts.slice(2).join('/'))
  } catch (e) {
    return null
  }
  const abs = path.resolve(mount, rel)
  // 关键：解析后必须仍在挂载点之内
  if (abs !== mount && !abs.startsWith(mount + path.sep)) return null
  return abs
}

/**
 * 发文件。必须挂 error：stat 成功到 open 之间文件可能被删掉/被独占锁住，
 * ReadStream 会发 'error'，没人听就是进程级未捕获异常。
 * 视频/音频动辄几十 MB，这里也只做流式转发，不整块读进内存。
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

function sendJSON(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8')
  res.writeHead(code, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function failRequest(res, e) {
  console.error('[!! 请求异常] ' + (e && e.stack ? e.stack : e))
  try {
    if (res.headersSent) return res.destroy()
    res.writeHead(500, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('internal error')
  } catch (e2) {}
}

// 进程级兜底：漏网的异常只打日志、不退出（现场演示不能因为一个坏请求整条断掉）
process.on('uncaughtException', e => console.error('[!! 未捕获异常] ' + (e && e.stack ? e.stack : e)))
process.on('unhandledRejection', e => console.error('[!! 未处理的 rejection] ' + (e && e.stack ? e.stack : e)))

const server = http.createServer((req, res) => {
  try {
    handle(req, res)
  } catch (e) {
    failRequest(res, e)
  }
})

function handle(req, res) {
  const u = new URL(req.url, 'http://localhost')
  const p = u.pathname

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS)
    return res.end()
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...CORS, Allow: 'GET,HEAD,OPTIONS' })
    return res.end('method not allowed')
  }

  // ---------- 存活 ----------
  if (p === '/health') {
    return sendJSON(res, 200, {
      ok: true,
      port: PORT,
      root: ROOT,
      manifest: fs.existsSync(path.join(MOUNTS.dist, 'manifest.json'))
    })
  }

  // ---------- 清单 ----------
  if (p === '/manifest.json') {
    const file = path.join(MOUNTS.dist, 'manifest.json')
    if (!fs.existsSync(file)) {
      return sendJSON(res, 404, {
        error: '还没有清单',
        hint: '先跑 node tools/build_manifest.js'
      })
    }
    const stat = fs.statSync(file)
    res.writeHead(200, {
      ...CORS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store'
    })
    if (req.method === 'HEAD') return res.end()
    return pipeFile(file, res)
  }

  // ---------- 根 ----------
  if (p === '/' || p === '') {
    const list = Object.keys(MOUNTS)
      .map(k => `  /media/${k}/<file>   <- ${MOUNTS[k]}`)
      .join('\n')
    const text = [
      '本地媒体服务已启动',
      '',
      '  /manifest.json        可播清单',
      '  /health               存活检查',
      '', '挂载点：', list, '',
      '测试 Range（应返回 206）：',
      '  curl -i -H "Range: bytes=0-1023" http://localhost:' + PORT + '/media/dist/1962-episode-aged.mp3',
      ''
    ].join('\n')
    res.writeHead(200, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' })
    if (req.method === 'HEAD') return res.end()
    return res.end(text)
  }

  // ---------- 媒体文件 ----------
  if (p.startsWith('/media/')) {
    const file = resolveFile(p)
    if (!file) {
      res.writeHead(403, { ...CORS, 'Content-Type': 'text/plain' })
      return res.end('forbidden')
    }
    let stat
    try {
      stat = fs.statSync(file)
    } catch (e) {
      res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain' })
      return res.end('not found')
    }
    if (!stat.isFile()) {
      res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain' })
      return res.end('not a file')
    }

    const size = stat.size
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
    const range = parseRange(req.headers.range, size)

    if (range && range.invalid) {
      res.writeHead(416, {
        ...CORS,
        'Content-Type': type,
        'Content-Range': `bytes */${size}`,
        'Accept-Ranges': 'bytes'
      })
      return res.end()
    }

    if (range) {
      const { start, end } = range
      const len = end - start + 1
      res.writeHead(206, {
        ...CORS,
        'Content-Type': type,
        'Content-Length': len,
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Last-Modified': stat.mtime.toUTCString()
      })
      if (req.method === 'HEAD') return res.end()
      return pipeFile(file, res, { start, end })
    }

    res.writeHead(200, {
      ...CORS,
      'Content-Type': type,
      'Content-Length': size,
      'Accept-Ranges': 'bytes',
      'Last-Modified': stat.mtime.toUTCString()
    })
    if (req.method === 'HEAD') return res.end()
    return pipeFile(file, res)
  }

  res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain' })
  res.end('not found')
}

server.on('clientError', (err, socket) => {
  // 真机上 iOS 探 Range 时会主动断开，别让这种东西把服务带崩
  try { socket.destroy() } catch (e) {}
})

const NIC_HINT = [
  [/^192\.168\.43\./, '安卓手机热点'],
  [/^192\.168\.42\./, '安卓 USB 共享'],
  [/^192\.168\.137\./, 'Windows 移动热点'],
  [/^172\.20\.10\./, 'iPhone 热点'],
  [/^10\./, '校园网 / 大内网'],
  [/^192\.168\./, '家用路由器']
]

// 热点网段优先当推荐地址：手机自己就是那台热点的主机，一定连得通
const NIC_RANK = { '安卓手机热点': 0, '安卓 USB 共享': 1, 'Windows 移动热点': 2, 'iPhone 热点': 3, '家用路由器': 4, '校园网 / 大内网': 5, '未知网段': 6 }

function scanNics() {
  const out = []
  const nics = os.networkInterfaces()
  for (const k of Object.keys(nics)) {
    for (const ni of nics[k] || []) {
      if (ni.family === 'IPv4' && !ni.internal) {
        let hint = '未知网段'
        for (const [re, h] of NIC_HINT) if (re.test(ni.address)) { hint = h; break }
        out.push({ name: k, ip: ni.address, hint })
      }
    }
  }
  out.sort((a, b) => NIC_RANK[a.hint] - NIC_RANK[b.hint])
  return out
}

function report(ips) {
  const best = ips[0]
  console.log('')
  console.log('媒体服务已启动')
  console.log('  本机        http://localhost:' + PORT)
  if (!ips.length) console.log('  局域网      没找到可用网卡（只连着数据但没有 IPv4？）')
  ips.forEach((x, i) => {
    console.log('  ' + (i === 0 ? '局域网 ★  ' : '局域网      ') +
      (('http://' + x.ip + ':' + PORT).padEnd(30)) + x.hint + '  [' + x.name + ']')
  })
  if (best) {
    console.log('')
    console.log('  小程序里填这个：')
    console.log('    http://' + best.ip + ':' + PORT)
    console.log('  ⚠ 填【这台电脑】在热点网段里的地址，不是手机的网关地址（192.168.x.1 那种）')
    if (ips.length > 1) {
      console.log('  ⚠ 这台机同时有多张网卡 —— 手机和电脑必须在同一个网段，填错就转圈打不开')
    }
  }
  console.log('  挂载点      ' + Object.keys(MOUNTS).map(k => k + '/').join('  '))
  console.log('  Range       已支持（206 / 416）')
  console.log('')
}

server.listen(PORT, '0.0.0.0', () => {
  let ips = scanNics()
  report(ips)

  // 网卡变了就重打一遍 —— 测试时经常是「服务先起着，手机热点后连上」，
  // 地址一变不重打，人就会拿着旧 IP 去填，然后对着「转圈打不开」怀疑人生。
  let sig = ips.map(x => x.ip).join(',')
  const watcher = setInterval(() => {
    const now = scanNics()
    const s = now.map(x => x.ip).join(',')
    if (s !== sig) {
      sig = s
      ips = now
      console.log('\n—— 网卡变了，地址已更新 ——')
      report(now)
    }
  }, 3000)
  watcher.unref()
})
