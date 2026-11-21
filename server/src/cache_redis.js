#!/usr/bin/env node
/**
 * Redis 合成结果缓存（可选加速层）
 * ---------------------------------
 * 用在 7788（tts_server）：合成前查、合成后写。key 与本地缓存完全一致
 * （sha1(engine|voice|rate|text)），所以命中 Redis 就等于「这台机器以前合成过」，
 * 换一台机器也能直接复用。
 *
 * 三条硬约束：
 *   1. Redis 连不上时**不许影响合成**。一律当 miss，走原来的本地缓存 + 真实合成。
 *   2. 单条命令有超时上限（默认 800ms）。ioredis 默认会把断线期间的命令排队等重连，
 *      现场停一次 Redis 就会让每一段合成各卡几秒——那比不用缓存更糟。
 *   3. 依赖没装、配置没填都只打印一条警告然后转 off，服务照常启动。
 *
 * 配置优先级：环境变量 REDIS_HOST/PORT/PASSWORD/DB > secrets.json 的 redis 段。
 * 密码属于凭据，只放 secrets.json（项目目录之外）。
 */

const config = require('./config')

const PREFIX = 'tts:v1:'
const DEFAULT_TTL = parseInt(process.env.REDIS_TTL_SECONDS || String(30 * 24 * 3600), 10)
// 单条命令上限。低于这个值会误伤 Redis 正常抖动，高于它就会拖慢合成。
const CMD_TIMEOUT = parseInt(process.env.REDIS_CMD_TIMEOUT_MS || '800', 10)
// 降级后多久允许再试一次。太短会在 Redis 停掉时反复重连刷日志。
const RETRY_GAP = 30000
const WARN_GAP = 60000

let client = null
let state = 'idle' // idle | ready | off
let offReason = ''
let nextRetryAt = 0
// 连接单飞：并发请求只能有一个真正执行 connect()。
let connecting = null
let driver
let lastWarnAt = 0
let suppressed = 0

const stats = { hits: 0, misses: 0, sets: 0, errors: 0 }

function loadCfg() {
  const j = (config.loadRaw() || {}).redis || {}
  const host = process.env.REDIS_HOST || j.host || ''
  if (!host) return null
  return {
    host,
    port: Number(process.env.REDIS_PORT || j.port || 6379),
    password: process.env.REDIS_PASSWORD || j.password || '',
    db: Number(process.env.REDIS_DB || j.db || 0)
  }
}

function warn(msg) {
  const now = Date.now()
  if (now - lastWarnAt < WARN_GAP) {
    suppressed++
    return
  }
  const tail = suppressed ? `（同类日志已省略 ${suppressed} 条）` : ''
  console.warn('[redis] ' + msg + tail)
  lastWarnAt = now
  suppressed = 0
}

function loadDriver() {
  if (driver !== undefined) return driver
  try {
    driver = require('ioredis')
  } catch (e) {
    driver = null
    warn('没装 ioredis，缓存层关闭（照常合成）：' + (e.code || e.message))
  }
  return driver
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + ' 超时 ' + ms + 'ms')), ms)
    Promise.resolve(promise).then(
      v => { clearTimeout(timer); resolve(v) },
      e => { clearTimeout(timer); reject(e) }
    )
  })
}

function off(e) {
  const msg = (e && e.message) || String(e || 'unknown')
  if (state === 'ready') warn('断开，降级为本地缓存：' + msg)
  state = 'off'
  offReason = msg
  nextRetryAt = Date.now() + RETRY_GAP
  const c = client
  client = null
  // 这里必须断开：ioredis 自己会一直重连，留着会持续刷屏并占住事件循环。
  try { if (c) c.disconnect() } catch (e2) {}
}

async function ensure() {
  if (state === 'ready' && client) return client
  if (state === 'off' && Date.now() < nextRetryAt) return null

  const cfg = loadCfg()
  if (!cfg) {
    if (state !== 'off') warn('未配置 REDIS_HOST / secrets.redis.host，缓存层关闭（照常合成）')
    state = 'off'
    offReason = '未配置'
    nextRetryAt = Infinity
    return null
  }

  const Redis = loadDriver()
  if (!Redis) {
    state = 'off'
    offReason = '未安装 ioredis'
    nextRetryAt = Infinity
    return null
  }

  if (!client) {
    client = new Redis({
      host: cfg.host,
      port: cfg.port,
      password: cfg.password || undefined,
      db: cfg.db,
      lazyConnect: true,
      // 断线期间不排队：命令立刻失败，交给本地缓存兜底
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 1500,
      // 重试 3 次仍失败就放弃，由 RETRY_GAP 控制下次再试
      retryStrategy: times => (times <= 3 ? Math.min(times * 200, 1000) : null)
    })
    client.on('error', e => {
      stats.errors++
      if (state === 'ready') off(e)
      else warn('连接失败：' + ((e && e.message) || e))
    })
    client.on('ready', () => {
      state = 'ready'
      offReason = ''
    })
  }

  try {
    // ioredis 在「已连接 / 连接中」再次调 connect() 会直接 reject。
    // 不单飞的话，并发请求里后到的那个会把它判死，等于自己打断自己的连接。
    if (!connecting) {
      connecting = withTimeout(client.connect(), 2000, 'connect')
        .then(() => {
          state = 'ready'
          offReason = ''
        })
        .finally(() => { connecting = null })
    }
    await connecting
    return client
  } catch (e) {
    off(e)
    return null
  }
}

/**
 * 读一条缓存。返回 Buffer 或 null；任何异常都当 miss。
 */
async function get(key) {
  const c = await ensure()
  if (!c) {
    stats.misses++
    return null
  }
  try {
    const buf = await withTimeout(c.getBuffer(PREFIX + key), CMD_TIMEOUT, 'get')
    if (buf && buf.length) {
      stats.hits++
      return buf
    }
    stats.misses++
    return null
  } catch (e) {
    stats.errors++
    off(e)
    stats.misses++
    return null
  }
}

/**
 * 写一条缓存。返回是否写成功；失败只影响「下次能不能省合成」，不影响本次。
 */
async function set(key, buf, ttl) {
  if (!buf || !buf.length) return false
  const c = await ensure()
  if (!c) return false
  try {
    await withTimeout(c.set(PREFIX + key, buf, 'EX', ttl || DEFAULT_TTL), CMD_TIMEOUT, 'set')
    stats.sets++
    return true
  } catch (e) {
    stats.errors++
    off(e)
    return false
  }
}

async function del(key) {
  const c = await ensure()
  if (!c) return false
  try {
    await withTimeout(c.del(PREFIX + key), CMD_TIMEOUT, 'del')
    return true
  } catch (e) {
    stats.errors++
    off(e)
    return false
  }
}

function probe() {
  const cfg = loadCfg()
  return {
    state,
    configured: !!cfg,
    host: cfg ? cfg.host : '',
    port: cfg ? cfg.port : 0,
    prefix: PREFIX,
    ttl: DEFAULT_TTL,
    offReason,
    ...stats
  }
}

async function close() {
  const c = client
  client = null
  state = 'idle'
  if (!c) return
  try {
    await withTimeout(c.quit(), 1000, 'quit')
  } catch (e) {
    try { c.disconnect() } catch (e2) {}
  }
}

module.exports = { get, set, del, probe, close, PREFIX }