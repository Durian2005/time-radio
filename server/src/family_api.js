#!/usr/bin/env node
/**
 * 子女端 H5 与家庭绑定（FEATURES-V2 P1）
 * ======================================
 * 为什么单独一个模块：gen_scheduler.js 已 859 行，主链路是「时间线 + 合成」。
 * 把「家庭绑定 / 留言录音」塞进去，只会让那条链越来越难读。这里只挂路由，
 * 不碰它的状态机（AGENTS.md §5.4「不许重构」）。
 *
 * 契约见 docs/P1-h5-契约草案.md。与草案的两处差异**已记录，待队长确认**：
 *   1. 录音上传用「raw body + X-Dur-Sec 头」，不用 multipart。
 *      零依赖下自写 multipart 解析器，风险远大于收益：raw body 一条 readRaw 就够，
 *      三端（小程序 / 安卓 H5 / iOS H5）都不用拼表单。
 *   2. 音频接口额外接受 ?t=<token>。<audio src> 发不出自定义请求头，这是唯一绕法。
 *
 * 存储（server/data/ 已 gitignore）：
 *   voices/<id>.<ext>   原始音频
 *   family-meta.json    tokens + voices 元数据
 *
 * 本模块**不做转码**：ffmpeg 不在 PATH 里（build_episode 靠 process.env.FFMPEG 或 'ffmpeg'）。
 * 录到什么格式就存什么，播放兼容性由各端自己决定。转码是下一步。
 *
 * 红线（F1）：元数据里**没有** listened / played 字段，接口层也不返回。
 * 不是"前端不显示"，是这层根本不知道老人听没听。要加字段必须回 DECISIONS.md 重审。
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const store = require('./local_store')

const DATA = store.DATA
const VOICE_DIR = path.join(DATA, 'voices')
const META_FILE = path.join(DATA, 'family-meta.json')
const H5_DIR = path.resolve(__dirname, '..', 'h5')

// 身份只有这三个。不收姓名、不收手机号（FEATURES-V2 §3.5 零门槛）
const ROLES = ['son', 'daughter', 'grandchild']
// elder 不是"加入"来的身份，是服务端给老人端播放用的内置只读令牌（见 ensureElderToken）
const ROLE_LABEL = { son: '儿子', daughter: '女儿', grandchild: '孙辈', elder: '老人' }

const MAX_BYTES = 5 * 1024 * 1024
const MAX_SEC = 60
const JOIN_RATE = { max: 6, windowMs: 60 * 1000 }

// 只收这几种容器。认不出来就拒，不要存成 .bin 让后面播放时才发现
const MIME_EXT = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav'
}
const EXT_MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  wav: 'audio/wav'
}

const STATIC_FILES = {
  '/h5': 'index.html',
  '/h5/': 'index.html',
  '/h5/index.html': 'index.html',
  '/h5/app.js': 'app.js',
  '/h5/wav.js': 'wav.js',
  '/h5/app.css': 'app.css'
}
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
}

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function readMeta() {
  try {
    const j = JSON.parse(fs.readFileSync(META_FILE, 'utf8'))
    return {
      tokens: Array.isArray(j.tokens) ? j.tokens : [],
      voices: Array.isArray(j.voices) ? j.voices : []
    }
  } catch (e) {
    return { tokens: [], voices: [] }
  }
}

// 临时文件 + rename：断电/重启不留半截 JSON（与 local_store 同一套做法）
function writeMeta(meta) {
  ensureDir(DATA)
  const tmp = META_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, META_FILE)
}

function newVoiceId() {
  return crypto.randomBytes(4).toString('hex')
}

// ---------------------------------------------------------------------------
// 业务
// ---------------------------------------------------------------------------
/**
 * 凭 6 位码加入。同一 role 重复加入返回原 token（幂等，不重复计数）。
 * 返回 { ok, token, role, joinedAt } 或 { ok:false, status, error }
 */
function join(code, role) {
  if (ROLES.indexOf(role) < 0) {
    return { ok: false, status: 400, error: '身份不对', roles: ROLES }
  }
  const family = store.getFamily()
  if (String(code || '').trim() !== family.code) {
    return { ok: false, status: 404, error: '家庭码不对' }
  }
  const meta = readMeta()
  const hit = meta.tokens.find(t => t.role === role)
  if (hit) return { ok: true, token: hit.token, role, joinedAt: hit.joinedAt, existed: true }

  const rec = {
    token: crypto.randomBytes(16).toString('hex'),
    role,
    joinedAt: new Date().toISOString()
  }
  meta.tokens.push(rec)
  writeMeta(meta)
  return { ok: true, token: rec.token, role, joinedAt: rec.joinedAt, existed: false }
}

/** 从请求里取成员身份：先看请求头，再看 ?t=（给 <audio src> 用） */
function auth(req, u) {
  const tok = String(
    req.headers['x-family-token'] || (u && u.searchParams.get('t')) || ''
  ).trim()
  if (!tok) return null
  const hit = readMeta().tokens.find(t => t.token === tok)
  if (!hit) return null
  return { role: hit.role, joinedAt: hit.joinedAt, from: ROLE_LABEL[hit.role] || hit.role }
}

function members() {
  return readMeta().tokens.map(t => ({
    role: t.role,
    label: ROLE_LABEL[t.role] || t.role,
    joinedAt: t.joinedAt
  }))
}

/** 存一条语音。buf 是原始字节，认不出容器就拒绝 */
function saveVoice(buf, contentType, durSec, role) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase()
  const ext = MIME_EXT[mime]
  if (!ext) {
    return {
      ok: false,
      status: 415,
      error: '这个格式不支持（' + (mime || '未声明') + '）：请导出成 m4a / mp3，或用浏览器直接录音',
      supported: Object.keys(MIME_EXT)
    }
  }
  if (!buf || !buf.length) return { ok: false, status: 400, error: '音频是空的' }

  ensureDir(VOICE_DIR)
  const id = newVoiceId()
  const created = new Date().toISOString()
  fs.writeFileSync(path.join(VOICE_DIR, id + '.' + ext), buf)

  const meta = readMeta()
  meta.voices.push({
    id,
    ext,
    mime,
    bytes: buf.length,
    durSec: Number.isFinite(durSec) ? Math.round(durSec) : 0,
    createdAt: created,
    // 送达 = 服务端已收下文件。这里**不记录**老人是否听过（F1 红线）
    deliveredAt: created,
    from: role
  })
  writeMeta(meta)
  return { ok: true, id, createdAt: created }
}

/**
 * 列表。newest first，只回「已送达」，不回「已听」。
 * 字段刻意不含 listened / played —— 契约层面就不给这个能力。
 */
function listVoices(limit) {
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
  return readMeta().voices
    .slice()
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, n)
    .map(v => ({
      id: v.id,
      url: '/voice/' + v.id,
      createdAt: v.createdAt,
      deliveredAt: v.deliveredAt,
      durSec: v.durSec,
      bytes: v.bytes,
      from: v.from,
      fromLabel: ROLE_LABEL[v.from] || v.from,
      playable: EXT_MIME[v.ext] || 'application/octet-stream'
    }))
}

function findVoice(id) {
  if (!/^[a-f0-9]{8}$/.test(String(id || ''))) return null
  const v = readMeta().voices.find(x => x.id === id)
  if (!v) return null
  const file = path.join(VOICE_DIR, v.id + '.' + v.ext)
  return fs.existsSync(file) ? { meta: v, file } : null
}

// ---------------------------------------------------------------------------
// C-1（family 段插入时间线）需要的数据接口
// ---------------------------------------------------------------------------
/**
 * 还没被**插入过**时间线的留言。
 * 注意用词：是「没插入过」，不是「没听过」——服务端无从知道老人听没听，
 * 也不允许知道（F1 红线）。所以这里用 insertedAt，不是 playedAt。
 */
function pendingVoices(limit) {
  const n = Number.isInteger(limit) && limit > 0 ? limit : 20
  return readMeta().voices
    .filter(v => !v.insertedAt)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))) // 先录的先播
    .slice(0, n)
    .map(v => ({ id: v.id, durSec: v.durSec, from: v.from, createdAt: v.createdAt, ext: v.ext }))
}

/** 标记已插入时间线。只写 insertedAt，绝不写 played / listened */
function markInserted(ids, at) {
  const want = new Set(Array.isArray(ids) ? ids : [])
  if (!want.size) return 0
  const meta = readMeta()
  const stamp = at || new Date().toISOString()
  let n = 0
  for (const v of meta.voices) {
    if (want.has(v.id) && !v.insertedAt) {
      v.insertedAt = stamp
      n++
    }
  }
  if (n) writeMeta(meta)
  return n
}

/**
 * 老人端的只读令牌。
 * 小程序的播放器发不出自定义请求头，令牌只能放进 url（?t=），
 * 所以它必须由服务端持有，并且只用于播放。
 */
function ensureElderToken() {
  const meta = readMeta()
  const hit = meta.tokens.find(t => t.role === 'elder')
  if (hit) return hit.token
  const rec = {
    token: crypto.randomBytes(16).toString('hex'),
    role: 'elder',
    joinedAt: new Date().toISOString()
  }
  meta.tokens.push(rec)
  writeMeta(meta)
  return rec.token
}

// ---------------------------------------------------------------------------
// HTTP 小工具（本模块自足，不依赖 gen_scheduler 的内部函数）
// ---------------------------------------------------------------------------
function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj, null, 2), 'utf8')
  try {
    res.writeHead(code, {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store'
    })
    res.end(body)
  } catch (e) {}
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0
    const chunks = []
    req.on('data', c => {
      n += c.length
      if (n > limit) {
        req.destroy()
        reject(Object.assign(new Error('请求体太大'), { status: 413 }))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const hits = new Map()
function allowRate(key, max, windowMs) {
  const now = Date.now()
  if (hits.size > 1000) for (const [k, v] of hits) if (now - v.at > windowMs) hits.delete(k)
  const rec = hits.get(key)
  if (!rec || now - rec.at > windowMs) {
    hits.set(key, { at: now, n: 1 })
    return true
  }
  if (rec.n >= max) return false
  rec.n++
  return true
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  return fwd || (req.socket && req.socket.remoteAddress) || ''
}

/**
 * 发音频。iOS 的播放器会先发 bytes=0-1 探测，服务端只回 200 全量流的表现是
 * 「点了没反应」—— Range 必须真处理（这条坑 /audio 上踩过，这里不再踩）。
 */
function serveFile(req, res, file, mime) {
  let st
  try {
    st = fs.statSync(file)
  } catch (e) {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    return res.end('not found')
  }
  if (!st.size) {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    return res.end('empty')
  }
  const base = {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': mime || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  }
  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim())
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, Object.assign({}, base, { 'Content-Range': 'bytes */' + st.size }))
      return res.end()
    }
    let start, end
    if (m[1] === '') {
      // bytes=-2048 → 最后 2048 字节
      const tail = parseInt(m[2], 10)
      start = Math.max(0, st.size - tail)
      end = st.size - 1
    } else {
      start = parseInt(m[1], 10)
      end = m[2] === '' ? st.size - 1 : Math.min(parseInt(m[2], 10), st.size - 1)
    }
    if (start > end || start >= st.size) {
      res.writeHead(416, Object.assign({}, base, { 'Content-Range': 'bytes */' + st.size }))
      return res.end()
    }
    res.writeHead(206, Object.assign({}, base, {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size,
      'Content-Length': end - start + 1
    }))
    if (req.method === 'HEAD') return res.end()
    const s = fs.createReadStream(file, { start, end })
    s.on('error', () => { try { res.destroy() } catch (e) {} })
    return s.pipe(res)
  }
  res.writeHead(200, Object.assign({}, base, { 'Content-Length': st.size }))
  if (req.method === 'HEAD') return res.end()
  const s = fs.createReadStream(file)
  s.on('error', () => { try { res.destroy() } catch (e) {} })
  s.pipe(res)
}

function serveStatic(req, res, name) {
  const file = path.join(H5_DIR, name)
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    return res.end('not found')
  }
  const body = fs.readFileSync(file)
  res.writeHead(200, {
    'Access-Control-Allow-Origin': '*',
    'Content-Type': STATIC_MIME[path.extname(name)] || 'application/octet-stream',
    'Content-Length': body.length,
    // H5 改一次就要立刻生效：不加 no-store 的话子女会一直看到旧版
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

// ---------------------------------------------------------------------------
// 路由。返回 true 表示这个请求已被处理，调用方不用再往下走
// ---------------------------------------------------------------------------
async function handle(req, res, u) {
  const p = u.pathname

  if (STATIC_FILES[p]) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' }), true
    serveStatic(req, res, STATIC_FILES[p])
    return true
  }

  if (p === '/family/join') {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }), true
    if (!allowRate('join:' + clientIp(req), JOIN_RATE.max, JOIN_RATE.windowMs)) {
      return json(res, 429, { error: '试得太频繁了，等一分钟' }), true
    }
    let body
    try {
      const raw = await readRaw(req, 8 * 1024)
      body = raw.length ? JSON.parse(raw.toString('utf8')) : {}
    } catch (e) {
      return json(res, e.status || 400, { error: e.status === 413 ? '请求体太大' : 'JSON 解析失败' }), true
    }
    const r = join(body.code, body.role)
    if (!r.ok) return json(res, r.status, r), true
    return json(res, 200, r), true
  }

  if (p === '/family/members') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true
    return json(res, 200, { ok: true, members: members() }), true
  }

  if (p === '/voice' || p === '/voice/') {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true
    let buf
    try {
      buf = await readRaw(req, MAX_BYTES)
    } catch (e) {
      return json(res, 413, { error: '录音太长：超过 5MB' }), true
    }
    const durSec = parseFloat(req.headers['x-dur-sec'])
    if (Number.isFinite(durSec) && durSec > MAX_SEC) {
      return json(res, 413, { error: '录音超过 ' + MAX_SEC + ' 秒' }), true
    }
    const r = saveVoice(buf, req.headers['content-type'], durSec, me.role)
    // 现场排查用：手机上"录了但没到"最常见的原因是格式不被接受，
    // 没有这行日志就只能靠猜。
    console.log('[voice] ' + buf.length + ' 字节 type=' + (req.headers['content-type'] || '-') +
      ' dur=' + (req.headers['x-dur-sec'] || '-') + ' from=' + me.role +
      ' → ' + (r.ok ? '已保存 ' + r.id : '拒绝：' + r.error))
    if (!r.ok) return json(res, r.status, r), true
    return json(res, 200, r), true
  }

  if (p === '/voice/list') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true
    const limit = parseInt(u.searchParams.get('limit'), 10)
    return json(res, 200, { ok: true, me, items: listVoices(limit) }), true
  }

  // /voice/<id> 与 /voice/<id>.mp3 都收（契约里写的是 .mp3，这里放宽以免前端拼错）
  //
  // 必须校验令牌：光有 id 不等于有权限。id 只有 32 位随机，
  // 但"链接即权限"这种设计一旦被转发（微信里点一下"分享"就出去了），
  // 家人的私密语音就等于公开。所以这里跟列表接口用同一套鉴权。
  const mv = /^\/voice\/([a-f0-9]{8})(?:\.mp3)?$/.exec(p)
  if (mv) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true
    const hit = findVoice(mv[1])
    if (!hit) return json(res, 404, { error: '没有这条语音' }), true
    serveFile(req, res, hit.file, EXT_MIME[hit.meta.ext])
    return true
  }

  return false
}

module.exports = {
  ROLES,
  ROLE_LABEL,
  MAX_BYTES,
  MAX_SEC,
  VOICE_DIR,
  META_FILE,
  handle,
  join,
  auth,
  members,
  saveVoice,
  listVoices,
  findVoice,
  pendingVoices,
  markInserted,
  ensureElderToken
}
