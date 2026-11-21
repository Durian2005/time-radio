#!/usr/bin/env node
/**
 * RDS(MySQL) 元数据写入层
 * -----------------------
 * 用在 7797（gen_scheduler）：一期开始写 episodes，每个段落写/更新 segments。
 * 只存元数据（期次、段序、时长、引擎、是否命中缓存、合成耗时），音频本体不进来。
 *
 * 三条硬约束：
 *   1. RDS 连不上时**不许影响播出**。所有写操作返回 null/false，调度器照常跑。
 *   2. 依赖没装、配置没填都只打印一条警告然后转 off，服务照常启动。
 *   3. 表结构由 sql/schema.sql 创建，这里不做 DDL —— 启动时改表结构比不写还危险。
 *
 * 配置优先级：环境变量 MYSQL_HOST/PORT/USER/PASSWORD/DATABASE > secrets.json 的 rds 段。
 * 账号密码属于凭据，只放 secrets.json（项目目录之外）。
 */

const config = require('./config')

const RETRY_GAP = 30000
const WARN_GAP = 60000

let pool = null
let state = 'idle' // idle | ready | off
let offReason = ''
// 探测单飞：一期 16 个段会同时来写，别让它们各发一次 ping。
let connecting = null
let nextRetryAt = 0
let driver
let lastWarnAt = 0
let suppressed = 0

const stats = { episodes: 0, segments: 0, errors: 0 }

function loadCfg() {
  const j = (config.loadRaw() || {}).rds || {}
  const host = process.env.MYSQL_HOST || j.host || ''
  if (!host) return null
  return {
    host,
    port: Number(process.env.MYSQL_PORT || j.port || 3306),
    user: process.env.MYSQL_USER || j.user || '',
    password: process.env.MYSQL_PASSWORD || j.password || '',
    database: process.env.MYSQL_DATABASE || j.database || 'time_radio'
  }
}

function warn(msg) {
  const now = Date.now()
  if (now - lastWarnAt < WARN_GAP) {
    suppressed++
    return
  }
  const tail = suppressed ? `（同类日志已省略 ${suppressed} 条）` : ''
  console.warn('[rds] ' + msg + tail)
  lastWarnAt = now
  suppressed = 0
}

function loadDriver() {
  if (driver !== undefined) return driver
  try {
    driver = require('mysql2/promise')
  } catch (e) {
    driver = null
    warn('没装 mysql2，RDS 写入关闭（照常播出）：' + (e.code || e.message))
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
  if (state === 'ready') warn('断开，元数据写入暂停：' + msg)
  state = 'off'
  offReason = msg
  nextRetryAt = Date.now() + RETRY_GAP
  const p = pool
  pool = null
  // 池子必须收掉，否则每次重试都会新建一组连接
  try { if (p) p.end().catch(() => {}) } catch (e2) {}
}

async function ensure() {
  if (state === 'ready' && pool) return pool
  if (state === 'off' && Date.now() < nextRetryAt) return null

  const cfg = loadCfg()
  if (!cfg) {
    if (state !== 'off') warn('未配置 MYSQL_HOST / secrets.rds.host，元数据写入关闭（照常播出）')
    state = 'off'
    offReason = '未配置'
    nextRetryAt = Infinity
    return null
  }

  const mysql = loadDriver()
  if (!mysql) {
    state = 'off'
    offReason = '未安装 mysql2'
    nextRetryAt = Infinity
    return null
  }

  try {
    if (!pool) {
      pool = mysql.createPool({
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password: cfg.password,
        database: cfg.database,
        waitForConnections: true,
        connectionLimit: 2,
        queueLimit: 0,
        connectTimeout: 3000,
        charset: 'utf8mb4'
      })
    }
    // 单飞：一期 16 个段同时首次写入时，只发一次 ping。
    if (!connecting) {
      connecting = withTimeout(pool.query('SELECT 1'), 3000, 'ping')
        .then(() => {
          state = 'ready'
          offReason = ''
        })
        .finally(() => { connecting = null })
    }
    await connecting
    return pool
  } catch (e) {
    off(e)
    return null
  }
}

/**
 * 开一期。返回 episodeId；写不进返回 null（调用方把 null 原样传给 upsertSegment 即可）。
 */
async function startEpisode(meta = {}) {
  const p = await ensure()
  if (!p) return null
  try {
    const [r] = await withTimeout(
      p.execute(
        'INSERT INTO episodes (plan_no, year, provider, total_segments, total_dur, started_at) ' +
          'VALUES (?,?,?,?,?,NOW())',
        [
          meta.planNo || 0,
          meta.year || 0,
          String(meta.provider || '').slice(0, 32),
          meta.totalSegments || 0,
          meta.totalDur || 0
        ]
      ),
      4000,
      'startEpisode'
    )
    stats.episodes++
    return r.insertId
  } catch (e) {
    stats.errors++
    warn('写 episodes 失败：' + ((e && e.message) || e))
    off(e)
    return null
  }
}

/**
 * 写一个段落。同一 (episode_id, idx) 重复调用会覆盖成最新状态：
 * live 段先写骨架（engine 为空），合成完成后再写一次带 engine / cached / synth_ms 的。
 */
async function upsertSegment(episodeId, seg = {}) {
  if (!episodeId) return false
  const p = await ensure()
  if (!p) return false
  try {
    await withTimeout(
      p.execute(
        'INSERT INTO segments ' +
          '(episode_id, idx, type, name, chars, dur, engine, cached, synth_ms, tries, is_fallback) ' +
          'VALUES (?,?,?,?,?,?,?,?,?,?,?) ' +
          'ON DUPLICATE KEY UPDATE type=VALUES(type), name=VALUES(name), chars=VALUES(chars), ' +
          'dur=VALUES(dur), engine=VALUES(engine), cached=VALUES(cached), ' +
          'synth_ms=VALUES(synth_ms), tries=VALUES(tries), is_fallback=VALUES(is_fallback)',
        [
          episodeId,
          seg.idx || 0,
          String(seg.type || '').slice(0, 16),
          String(seg.name || '').slice(0, 64),
          seg.chars || 0,
          seg.dur || 0,
          String(seg.engine || '').slice(0, 16),
          seg.cached ? 1 : 0,
          seg.synthMs || 0,
          seg.tries || 0,
          seg.isFallback ? 1 : 0
        ]
      ),
      4000,
      'upsertSegment'
    )
    stats.segments++
    return true
  } catch (e) {
    stats.errors++
    warn('写 segments 失败（第 ' + (seg.idx + 1) + ' 段）：' + ((e && e.message) || e))
    off(e)
    return false
  }
}

/**
 * 收尾：把实际总时长写回 episodes。失败不影响播出。
 */
async function finishEpisode(episodeId, totalDur) {
  if (!episodeId) return false
  const p = await ensure()
  if (!p) return false
  try {
    await withTimeout(
      p.execute('UPDATE episodes SET total_dur=? WHERE id=?', [totalDur || 0, episodeId]),
      4000,
      'finishEpisode'
    )
    return true
  } catch (e) {
    stats.errors++
    warn('更新 episodes 失败：' + ((e && e.message) || e))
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
    database: cfg ? cfg.database : '',
    offReason,
    ...stats
  }
}

async function close() {
  const p = pool
  pool = null
  state = 'idle'
  if (!p) return
  try {
    await withTimeout(p.end(), 2000, 'end')
  } catch (e) {}
}

module.exports = { startEpisode, upsertSegment, finishEpisode, probe, close }