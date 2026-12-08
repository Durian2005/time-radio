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
const { spawn } = require('child_process')
const http = require('http')
const store = require('./local_store')
const qr = require('./qr')
const png = require('./png')

const DATA = store.DATA
const VOICE_DIR = path.join(DATA, 'voices')
const META_FILE = path.join(DATA, 'family-meta.json')
const H5_DIR = path.resolve(__dirname, '..', 'h5')
const TTS_BASE = (process.env.TTS_URL || 'http://127.0.0.1:7788').replace(/\/+$/, '')
const TTS_CACHE = path.join(__dirname, '.tts-cache')

// 身份只有这三个。不收姓名、不收手机号（FEATURES-V2 §3.5 零门槛）
const ROLES = ['son', 'daughter', 'grandchild']
// elder 不是"加入"来的身份，是服务端给老人端播放用的内置只读令牌（见 ensureElderToken）
const ROLE_LABEL = { son: '儿子', daughter: '女儿', grandchild: '孙辈', elder: '老人' }

const MAX_BYTES = 5 * 1024 * 1024
const MAX_SEC = 60
const JOIN_RATE = { max: 6, windowMs: 60 * 1000 }

// 留言的有效期与排队上限。
//
// 为什么需要有效期：这类留言本质是「今天降温，多穿点」这种时效性问候。
// 三天后才播出去，不是帮忙，是打扰。所以宁可丢掉，也不放一条过期的话。
// 这也和 H5 上的免责提示一致：不承诺"一定送到"，只承诺"不会送出过期的"。
//
// 为什么需要排队上限：多个子女可能同时留。不设上限的话，老人一次开机只能听
// 一条，其余会无限堆积，越堆越旧。超过上限就丢最老的那条。
// 可覆盖（单测会临时改小，验证"超限丢最老的"）
const LIMITS = {
  ttlHours: parseInt(process.env.VOICE_TTL_HOURS || '48', 10),
  maxQueue: parseInt(process.env.VOICE_MAX_QUEUE || '2', 10),
  // 已结束的留言（已发出/已过期/没能送出）保留几天后物理删除，避免磁盘无限增长
  retainDays: parseInt(process.env.VOICE_RETAIN_DAYS || '7', 10)
}

/** 有效期的真实值：历史留言没有 expiresAt，就按 createdAt + TTL 推算，别让它们永不过期 */
function effectiveExpiryMs(v) {
  if (v.expiresAt) return Date.parse(v.expiresAt)
  const created = Date.parse(v.createdAt || '')
  return created ? created + LIMITS.ttlHours * 3600 * 1000 : 0
}

/**
 * 一条留言对外能说的状态。
 * 红线：这里**没有** listened / played —— 子女永远不知道老人听没听。
 * `aired` 只表示"已经排进节目单"，不等于"老人听到了"。
 */
function voiceStatus(v, nowMs) {
  const t = nowMs || Date.now()
  if (v.droppedAt) return 'dropped'
  const exp = effectiveExpiryMs(v)
  if (v.expiredAt || (exp && exp < t)) return 'expired'
  if (v.insertedAt) return 'aired'
  return 'queued'
}

/**
 * 清理一次：标记过期 + 队列超限丢最老的。
 * 幂等，可以每次请求都调（只在这些状态第一次出现时写盘）。
 */
function sweep(now) {
  const t = now || Date.now()
  const meta = readMeta()
  let changed = false

  for (const v of meta.voices) {
    if (v.expiredAt || v.droppedAt) continue
    const exp = effectiveExpiryMs(v)
    if (exp && exp < t) {
      v.expiredAt = new Date(t).toISOString()
      changed = true
    }
  }

  const queued = meta.voices
    .filter(v => !v.insertedAt && !v.droppedAt && !v.expiredAt)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))

  const over = queued.length - LIMITS.maxQueue
  if (over > 0) {
    for (const v of queued.slice(0, over)) {
      v.droppedAt = new Date(t).toISOString()
      v.dropReason = 'queue_full'
      changed = true
    }
  }

  if (changed) writeMeta(meta)

  // 顺手清掉早就结束的老留言（磁盘增长治理）。
  // 放在这里是因为 sweep 每次上传/列表都会跑，不需要额外的定时任务。
  try { purgeVoices() } catch (e) {}

  return changed
}

// 收下**所有**格式，不再用白名单卡人。
// 理由：安卓系统录音机默认出 amr，iOS 出 m4a，浏览器出 webm/wav ——
// 让用户在手机上找"能导出 m4a 的录音机"是不现实的。
// 真正的统一放在服务端：有 ffmpeg 就一律转 mp3（见 transcodeToMp3）。
// 认不出的容器先按 .bin 存，交给 ffmpeg 去嗅探。
const MIME_EXT = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/amr': 'amr',
  'audio/x-amr': 'amr',
  'audio/3gpp': '3gp',
  'audio/3gpp2': '3g2',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'application/octet-stream': 'bin'
}
// 这些容器小程序播放器认，不用转码
const PLAYABLE_EXT = new Set(['mp3', 'm4a', 'aac', 'wav', 'ogg'])
const EXT_MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  webm: 'audio/webm',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  amr: 'audio/amr',
  '3gp': 'audio/3gpp',
  '3g2': 'audio/3gpp2',
  flac: 'audio/flac',
  bin: 'application/octet-stream'
}

const STATIC_FILES = {
  '/h5': 'index.html',
  '/h5/': 'index.html',
  '/h5/index.html': 'index.html',
  '/h5/app.js': 'app.js',
  '/h5/wav.js': 'wav.js',
  '/h5/audio-meta.js': 'audio-meta.js',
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
  // 认不出就存 .bin，不再拒收 —— 拒收的后果是用户在手机上根本没路可走
  const ext = MIME_EXT[mime] || 'bin'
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
    // 过期后不再排进节目单：「今天的提醒」放到三天后就是打扰
    expiresAt: new Date(Date.now() + LIMITS.ttlHours * 3600 * 1000).toISOString(),
    from: role
  })
  writeMeta(meta)
  // 新留言进来可能让队列超限，顺手把最老的丢掉（保证时效性）
  sweep()
  return { ok: true, id, createdAt: created }
}

/**
 * 列表。newest first，只回「已送达」，不回「已听」。
 * 字段刻意不含 listened / played —— 契约层面就不给这个能力。
 */
function listVoices(limit) {
  sweep()
  const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20
  const now = Date.now()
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
      playable: EXT_MIME[v.ext] || 'application/octet-stream',
      // 转码状态：没转成的让前端标一句，别让老人那边点开没声音
      transcoded: !!v.transcoded,
      needsTranscode: !!v.needsTranscode,
      transcodeError: v.transcodeError || '',
      // 状态：queued / aired / expired / dropped
      // aired 只表示"已排进节目单"，**不等于老人听了**（红线）
      status: voiceStatus(v, now),
      expiresAt: v.expiresAt || ''
    }))
}

function findVoice(id) {
  if (!/^[a-f0-9]{8}$/.test(String(id || ''))) return null
  const v = readMeta().voices.find(x => x.id === id)
  if (!v) return null
  const file = path.join(VOICE_DIR, v.id + '.' + v.ext)
  return fs.existsSync(file) ? { meta: v, file } : null
}

/** 一条留言会产出的所有文件（原文 + 转码 mp3 + 引入语版本） */
function filesOfVoice(v) {
  return [
    path.join(VOICE_DIR, v.id + '.' + v.ext),
    path.join(VOICE_DIR, v.id + '.mp3'),
    path.join(VOICE_DIR, v.id + '-intro.mp3')
  ]
}

function unlinkAll(files) {
  for (const f of files) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f) } catch (e) {}
  }
}

/**
 * 把一封已经排进时间线、但老人没听的留言**退回队列**。
 *
 * 为什么需要：planOnce 插入时就写了 insertedAt，而老人可能选「等会儿」或「今天不听了」。
 * 没有退回的话，这封信从此不会再被问 —— 与"等会儿""今天"这两个词的字面意思相矛盾。
 *
 * 幂等：本来就没插入的，直接返回 released:false。
 */
function releaseVoice(id) {
  if (!/^[a-f0-9]{8}$/.test(String(id || ''))) return { ok: false, status: 400, error: 'id 不对' }
  const meta = readMeta()
  const v = meta.voices.find(x => x.id === id)
  if (!v) return { ok: false, status: 404, error: '没有这条语音' }
  if (!v.insertedAt) return { ok: true, id: id, released: false }

  delete v.insertedAt
  delete v.insertedBy
  writeMeta(meta)
  console.log('[voice] 退回队列 ' + id + '（老人这次没听）')
  return { ok: true, id: id, released: true }
}

/** 删掉一条留言：文件 + 元数据一起清掉。子女端主动删除用 */
function deleteVoice(id) {
  if (!/^[a-f0-9]{8}$/.test(String(id || ''))) return { ok: false, status: 400, error: 'id 不对' }
  const meta = readMeta()
  const idx = meta.voices.findIndex(v => v.id === id)
  if (idx < 0) return { ok: false, status: 404, error: '没有这条语音' }

  unlinkAll(filesOfVoice(meta.voices[idx]))
  meta.voices.splice(idx, 1)
  writeMeta(meta)
  return { ok: true, id: id }
}

/**
 * 物理清理：把「已经有结论的」老留言连同文件删掉。
 *
 * 为什么需要：每条留言会产生 1–2 个文件（原文 + -intro），而它们此前**永不删除**，
 * `data/voices` 会一直涨。这里只清三类已结束的（已发出 / 已过期 / 没能送出），
 * 且必须超过保留天数；**排队中的即使老也不删** —— 它还没轮到，别让它凭空消失。
 */
function purgeVoices(opts) {
  const o = opts || {}
  const days = Number.isFinite(o.retainDays) ? o.retainDays : LIMITS.retainDays
  const cutoff = Date.now() - days * 24 * 3600 * 1000
  const meta = readMeta()
  const keep = []
  const gone = []
  for (const v of meta.voices) {
    const st = voiceStatus(v)
    const created = Date.parse(v.createdAt || '') || 0
    const finished = (st === 'aired' || st === 'expired' || st === 'dropped')
    if (finished && created && created < cutoff) {
      gone.push(v)
      continue
    }
    keep.push(v)
  }
  if (!gone.length) return 0

  for (const v of gone) unlinkAll(filesOfVoice(v))
  writeMeta({ tokens: meta.tokens, voices: keep })
  console.log('[voice] 清理旧留言 ' + gone.length + ' 条（保留 ' + days + ' 天）')
  return gone.length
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
  sweep() // 先把过期/超限的标掉，免得排一条已经没意义的留言
  const n = Number.isInteger(limit) && limit > 0 ? limit : 20
  return readMeta().voices
    .filter(v => !v.insertedAt && !v.droppedAt && !v.expiredAt)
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
// 服务端统一转码：所有格式 → mp3
// ---------------------------------------------------------------------------
// 为什么放在服务端：浏览器给不出 mp3 编码器、也解不了 amr；
// 小程序播放器不认 amr/webm。三端唯一能"统一"的地方就是这里。
//
// 没有 ffmpeg 时不假装成功：标 needsTranscode + transcodeError，
// 列表里能看出来，而不是让老人那边点开没声音还查不出原因。
let ffmpegOk = null

function ffmpegPath() {
  return process.env.FFMPEG || 'ffmpeg'
}

/** 探测一次并缓存。装好 ffmpeg 后重启服务即可生效 */
function probeFfmpeg() {
  if (ffmpegOk !== null) return Promise.resolve(ffmpegOk)
  return new Promise(resolve => {
    let done = false
    const finish = ok => {
      if (done) return
      done = true
      ffmpegOk = ok
      resolve(ok)
    }
    let p
    try {
      p = spawn(ffmpegPath(), ['-version'], { windowsHide: true })
    } catch (e) {
      return finish(false)
    }
    p.on('error', () => finish(false))
    p.on('close', code => finish(code === 0))
    setTimeout(() => {
      try { p.kill() } catch (e) {}
      finish(false)
    }, 3000).unref()
  })
}

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath(), args, { windowsHide: true })
    let err = ''
    p.stderr.on('data', d => { err += d.toString() })
    const t = setTimeout(() => {
      try { p.kill() } catch (e) {}
      reject(new Error('转码超时'))
    }, timeoutMs || 20000)
    p.on('error', e => { clearTimeout(t); reject(e) })
    p.on('close', code => {
      clearTimeout(t)
      if (code === 0) return resolve()
      // 截尾不截头：有用的信息在最后两行，前面全是 ffmpeg 的横幅
      const tail = err.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' | ')
      reject(new Error('ffmpeg 失败：' + tail.slice(0, 200)))
    })
  })
}

/** 改一条留言的元数据（只用于转码结果回写） */
function updateVoice(id, patch) {
  const meta = readMeta()
  const v = meta.voices.find(x => x.id === id)
  if (!v) return null
  Object.assign(v, patch)
  writeMeta(meta)
  return v
}

/**
 * 把一条留言转成 mp3（单声道 / 16kHz / 48kbps，和 build_episode 那条链一致）。
 * 已经是可播格式就直接返回，不重复转。
 */
async function transcodeToMp3(id) {
  const hit = findVoice(id)
  if (!hit) return { ok: false, skipped: true, reason: '没有这条语音' }
  if (PLAYABLE_EXT.has(hit.meta.ext)) {
    return { ok: true, skipped: true, reason: '已经是可播格式' }
  }

  const avail = await probeFfmpeg()
  if (!avail) {
    updateVoice(id, { needsTranscode: true, transcodeError: '服务器没装 ffmpeg' })
    return {
      ok: false,
      skipped: true,
      reason: '文件已存下，但服务器没装 ffmpeg，暂时转不了码（设置 FFMPEG 环境变量后重启即可）'
    }
  }

  const dst = path.join(VOICE_DIR, id + '.mp3')
  try {
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', hit.file,
      '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k',
      dst
    ], 20000)
    const size = fs.statSync(dst).size
    updateVoice(id, {
      ext: 'mp3',
      mime: 'audio/mpeg',
      bytes: size,
      transcoded: true,
      needsTranscode: false,
      transcodeError: ''
    })
    if (hit.file !== dst) {
      try { fs.unlinkSync(hit.file) } catch (e) {}
    }
    return { ok: true, skipped: false, bytes: size }
  } catch (e) {
    try { if (fs.existsSync(dst)) fs.unlinkSync(dst) } catch (e2) {}
    updateVoice(id, { needsTranscode: true, transcodeError: e.message })
    return { ok: false, skipped: false, reason: e.message }
  }
}

function ffprobePath() {
  const ff = ffmpegPath()
  if (/ffmpeg(\.exe)?$/i.test(ff)) return ff.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
  return process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
}

/**
 * 用 ffprobe 读时长（秒）。读不到返回 0，绝不抛。
 *
 * 为什么需要它：浏览器解不开 amr，`<audio>` 拿不到 duration，
 * 前端只能显示 --:--、X-Dur-Sec 传 0。而服务端有 ffmpeg，能读到真值。
 * 让列表里显示 00:09 而不是 00:00，靠的就是这一步。
 */
function probeDurationSec(file) {
  return new Promise(resolve => {
    let settled = false
    const done = v => { if (!settled) { settled = true; resolve(v) } }
    let p
    try {
      p = spawn(ffprobePath(), [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file
      ], { windowsHide: true })
    } catch (e) {
      return done(0)
    }
    let out = ''
    p.stdout.on('data', d => { out += d.toString() })
    p.on('error', () => done(0))
    p.on('close', () => {
      const n = parseFloat(String(out).trim())
      done(Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : 0)
    })
    setTimeout(() => {
      try { p.kill() } catch (e) {}
      done(0)
    }, 8000).unref()
  })
}

/**
 * 补齐一条留言的元数据：缺时长就用 ffprobe 读。
 * 历史上传的记录（前端当时读不出 amr 时长）durSec 是 0，这里顺手修好。
 */
async function ensureMeta(id) {
  const hit = findVoice(id)
  if (!hit) return null
  if (!(hit.meta.durSec > 0)) {
    const d = await probeDurationSec(hit.file)
    if (d > 0) {
      updateVoice(id, { durSec: d })
      return findVoice(id) || hit
    }
  }
  return hit
}

// ---------------------------------------------------------------------------
// C-3a：主持人引入语（FEATURES_V2 §F1）
// ---------------------------------------------------------------------------
// §F1 原文：**不要硬切**，要用主持人的语汇引入「下面这段，是您女儿留给您的。」
// 播完直接回到节目；**不加提示音**，不额外停留 —— 它必须听起来像节目的一部分。
//
// 做法：把引入语和留言拼成**一段**音频，而不是插成两个时间线段。
// 两个段之间会有换段间隙（实测平均 112ms），老人听得出"断了一下"；
// 拼成一段则完全连贯，这也符合"像节目的一部分"。
//
// 铁律：任何一步失败（TTS 不可用 / ffmpeg 不可用 / 拼接出错）都必须退回原留言。
// 加一句提示语，绝不能变成"老人听不到留言"。
const INTRO_TEXT = {
  son: '下面这段，是您儿子留给您的。',
  daughter: '下面这段，是您女儿留给您的。',
  grandchild: '下面这段，是孩子留给您的。',
  elder: '下面这段，是您自己录的。'
}

function introTextFor(role) {
  return INTRO_TEXT[role] || '下面这段，是家里人留给您的。'
}

/** 拼好的文件路径（同步探测，给 family_plan 用；不生成） */
function introFileFor(id) {
  if (!/^[a-f0-9]{8}$/.test(String(id || ''))) return null
  const f = path.join(VOICE_DIR, id + '-intro.mp3')
  try {
    return fs.statSync(f).size > 0 ? f : null
  } catch (e) {
    return null
  }
}

/** 让 7788 合成一句话，返回缓存里的 mp3 路径 */
function synthToCache(text) {
  return new Promise((resolve, reject) => {
    const u = TTS_BASE + '/tts?text=' + encodeURIComponent(text)
    const req = http.get(u, { timeout: 20000 }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', d => { body += d })
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('TTS HTTP ' + res.statusCode + ' ' + body.slice(0, 120)))
        let j
        try { j = JSON.parse(body) } catch (e) { return reject(new Error('TTS 返回不是 JSON')) }
        const m = /([a-f0-9]{16})\.mp3/.exec(String(j.url || ''))
        if (!m) return reject(new Error('TTS 返回里解析不出缓存 key'))
        const f = path.join(TTS_CACHE, m[1] + '.mp3')
        try {
          if (fs.statSync(f).size > 0) return resolve(f)
        } catch (e) {}
        reject(new Error('TTS 缓存文件不存在'))
      })
    })
    req.on('timeout', () => { req.destroy(new Error('TTS 超时')) })
    req.on('error', reject)
  })
}

/**
 * 把「主持人引入语 + 留言」拼成 <id>-intro.mp3。
 * 幂等：已存在且比原留言新就直接返回；失败返回 null（调用方退回原留言）。
 */
async function composeIntro(id) {
  const hit = findVoice(id)
  if (!hit) return null

  const out = path.join(VOICE_DIR, id + '-intro.mp3')
  try {
    const o = fs.statSync(out)
    const src = fs.statSync(hit.file)
    if (o.size > 0 && o.mtimeMs >= src.mtimeMs) return out // 已经拼过且不旧
  } catch (e) {}

  const avail = await probeFfmpeg()
  if (!avail) return null

  let intro
  try {
    intro = await synthToCache(introTextFor(hit.meta.from))
  } catch (e) {
    console.log('[voice] 引入语合成失败，退回原留言：' + e.message)
    updateVoice(id, { introErrorAt: new Date().toISOString() })
    return null
  }

  const tmp = out + '.part'
  try {
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', intro,
      '-i', hit.file,
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[out]',
      '-map', '[out]',
      '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k',
      // 输出是 *.part 临时名，ffmpeg 从扩展名猜不出容器，必须显式指定
      '-f', 'mp3',
      tmp
    ], 30000)
    const size = fs.statSync(tmp).size
    if (!size) throw new Error('拼接产出为空')
    fs.renameSync(tmp, out)
    updateVoice(id, { introBytes: size, introAt: new Date().toISOString(), introErrorAt: '' })
    console.log('[voice] 已合成主持人引入语 ' + id + '（' + size + ' 字节）')
    return out
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch (e2) {}
    console.log('[voice] 引入语拼接失败，退回原留言：' + e.message)
    updateVoice(id, { introErrorAt: new Date().toISOString() })
    return null
  }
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
 * 是不是本机/局域网。与 gen_scheduler 里那份判断规则保持一致：
 * 没配 SERVER_TOKEN 时，含家庭码的接口（/family/code、/family/qr）只给内网看。
 */
function isPrivateIp(ip) {
  const a = String(ip || '').replace(/^::ffff:/, '')
  if (a === '127.0.0.1' || a === '::1') return true
  const m = /^(\d{1,3})\.(\d{1,3})\./.exec(a)
  if (!m) return false
  const x = +m[1]
  const y = +m[2]
  return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)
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

  if (p === '/family/qr') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' }), true
    if (!allowRate('qr:' + clientIp(req), 20, 60 * 1000)) {
      return json(res, 429, { error: '请求太频繁，稍后再试' }), true
    }
    // 二维码里含家庭码，保护级别与 /family/code 一致：
    // 配了 SERVER_TOKEN 的走全局口令闸；没配时只允许本机/局域网来取。
    if (!process.env.SERVER_TOKEN && !isPrivateIp(clientIp(req))) {
      return json(res, 403, {
        error: '二维码只在本机/局域网可取',
        hint: '生产环境请设置 SERVER_TOKEN；未配置时公网读不到'
      }), true
    }

    const family = store.getFamily()
    // 用请求头里的 host 拼地址，复用 /tts 拼 url 的做法：局域网与公网两种部署各自成立，
    // 不需要额外配置项。小程序用 <image src> 直接显示这张图。
    const host = String(req.headers.host || '127.0.0.1').replace(/[\r\n]/g, '')
    const text = 'http://' + host + '/h5?code=' + family.code

    const wantSize = parseInt(u.searchParams.get('size'), 10)
    const target = Number.isFinite(wantSize) ? Math.min(600, Math.max(120, wantSize)) : 200

    let q
    try {
      q = qr.encode(text)
    } catch (e) {
      return json(res, 500, { error: '二维码生成失败：' + e.message }), true
    }
    // 目标宽度 ≈ (格数 + 两边留白) × 每格像素
    const scale = Math.max(2, Math.floor(target / (q.size + 8)))
    const buf = png.fromModules(q.modules, { scale: scale, margin: 4 })

    try {
      res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'image/png',
        'Content-Length': buf.length,
        // 家庭码不变，这张图可以缓存；但换了码就必须立刻变，所以 no-store 更安全
        'Cache-Control': 'no-store'
      })
      if (req.method === 'HEAD') return res.end(), true
      res.end(buf)
    } catch (e) {}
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
    if (!r.ok) {
      console.log('[voice] ' + buf.length + ' 字节 type=' + (req.headers['content-type'] || '-') +
        ' → 拒绝：' + r.error)
      return json(res, r.status, r), true
    }
    // 前端读不出时长时（amr 就是这样）用 ffprobe 补：必须在转码前读原文件
    let durFixed = 0
    const hit0 = findVoice(r.id)
    if (hit0 && !(hit0.meta.durSec > 0)) {
      const d = await probeDurationSec(hit0.file)
      if (d > 0) {
        updateVoice(r.id, { durSec: d })
        durFixed = d
      }
    }

    // 统一转码：所有格式都收下，能转就转成 mp3（没 ffmpeg 时如实标记）
    const t = await transcodeToMp3(r.id)
    // C-3a：顺手把这句引入语拼好。失败不影响留言本身（composeIntro 内部已经兜住）
    const introFile = await composeIntro(r.id)
    console.log('[voice] ' + buf.length + ' 字节 type=' + (req.headers['content-type'] || '-') +
      ' dur=' + (req.headers['x-dur-sec'] || '-') + ' from=' + me.role +
      ' → 已保存 ' + r.id + '；转码：' + (t.ok ? (t.skipped ? '无需转码' : '已转 mp3') : '未转（' + t.reason + '）'))
    return json(res, 200, {
      ok: true,
      id: r.id,
      createdAt: r.createdAt,
      durSec: durFixed || (hit0 ? hit0.meta.durSec : 0),
      transcoded: !!(t.ok && !t.skipped),
      transcodeNote: t.ok ? (t.skipped ? '' : '已转成 mp3') : t.reason,
      hasIntro: !!introFile
    }), true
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
  // POST /voice/<id>/uninsert —— 老人没听（等会儿 / 今天不听），把信退回队列
  const mrel = /^\/voice\/([a-f0-9]{8})\/uninsert$/.exec(p)
  if (mrel) {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true
    const r = releaseVoice(mrel[1])
    if (!r.ok) return json(res, r.status, r), true
    return json(res, 200, r), true
  }

  // POST /voice/<id>/delete —— 子女端删除某条留言（文件与元数据一起清）
  const mdel = /^\/voice\/([a-f0-9]{8})\/delete$/.exec(p)
  if (mdel) {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true
    const r = deleteVoice(mdel[1])
    if (!r.ok) return json(res, r.status, r), true
    console.log('[voice] 已删除 ' + mdel[1] + '（来自 ' + me.role + '）')
    return json(res, 200, { ok: true, id: mdel[1] }), true
  }

  const mv = /^\/voice\/([a-f0-9]{8})(-intro)?(?:\.mp3)?$/.exec(p)
  if (mv) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' }), true
    const me = auth(req, u)
    if (!me) return json(res, 401, { error: '请先绑定家庭码' }), true

    // 带 -intro：播"主持人引入语 + 留言"拼好的那一段（C-3a）
    //
    // 自愈设计：这里**不假设**文件已经存在。上传时通常会拼好；但如果当时
    // TTS 没起、ffmpeg 没装、或者是这功能上线前就传的历史留言，就在这次请求里补拼。
    // 补不上（或最近刚失败过）就**退回原留言** —— 少一句介绍可以，让老人没声音不行。
    if (mv[2]) {
      let f = introFileFor(mv[1])

      if (!f) {
        const hit2 = findVoice(mv[1])
        if (!hit2) return json(res, 404, { error: '没有这条语音' }), true

        // 负缓存：10 分钟内失败过就不再重试，否则每次播放都要重新等 TTS 超时
        const triedAt = hit2.meta.introErrorAt ? Date.parse(hit2.meta.introErrorAt) : 0
        const recentlyFailed = triedAt && (Date.now() - triedAt < 10 * 60 * 1000)

        if (!recentlyFailed) f = await composeIntro(mv[1])
        if (f) {
          serveFile(req, res, f, 'audio/mpeg')
          return true
        }
        console.log('[voice] 引入语不可用，退回原留言：' + mv[1])
        serveFile(req, res, hit2.file, EXT_MIME[hit2.meta.ext])
        return true
      }

      serveFile(req, res, f, 'audio/mpeg')
      return true
    }

    let hit = await ensureMeta(mv[1])
    if (!hit) return json(res, 404, { error: '没有这条语音' }), true

    // 懒迁移：历史上传（服务器还没装 ffmpeg 时）存的是 amr/webm，
    // 浏览器放不出来。这里在读的时候补转一次，转完再发，
    // 用户不需要重新上传，也不用跑迁移脚本。
    if (!PLAYABLE_EXT.has(hit.meta.ext)) {
      const t = await transcodeToMp3(hit.meta.id)
      if (t.ok && !t.skipped) {
        hit = findVoice(mv[1]) || hit
        console.log('[voice] 播放时补转 ' + hit.meta.id + ' → mp3')
      }
    }

    serveFile(req, res, hit.file, EXT_MIME[hit.meta.ext])
    return true
  }

  return false
}

module.exports = {
  ROLES,
  ROLE_LABEL,
  LIMITS,
  voiceStatus,
  sweep,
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
  ensureElderToken,
  PLAYABLE_EXT,
  probeFfmpeg,
  probeDurationSec,
  transcodeToMp3,
  updateVoice,
  introTextFor,
  introFileFor,
  composeIntro,
  deleteVoice,
  releaseVoice,
  purgeVoices,
  filesOfVoice
}
