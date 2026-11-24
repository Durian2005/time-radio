#!/usr/bin/env node
/**
 * 自动验收（答辩证据）
 * --------------------
 * 把 A/B/C/D 里「机器能验的」串成一条命令，输出 eval/acceptance.md。
 *
 * 三种状态，含义写死：
 *   PASS —— 脚本实测满足判据
 *   FAIL —— 实测不满足（服务没起、端口暴露了、表没建）
 *   SKIP —— 缺凭据 / 缺实例 / 缺人工输入，没验
 *
 * **SKIP 不是 PASS。** 没有华为 AK、没有 RDS/Redis、没有真机记录时一律 SKIP，
 * 绝不用 0 或推测值顶上。这是这个脚本存在的唯一理由。
 *
 * 用法：
 *   npm run demo                        # 先起 7788 + 7797
 *   npm run accept                      # 本地验收
 *   node src/accept.js --eip=1.2.3.4    # 加公网三项（ECS 部署后）
 *   node src/accept.js --host=http://127.0.0.1:7797 --tts=http://127.0.0.1:7788
 *
 * 退出码：有 FAIL → 1；全是 PASS/SKIP → 0。
 */

require('./load_env')
const fs = require('fs')
const path = require('path')
const http = require('http')
const https = require('https')
const config = require('./config')

const ROOT = path.resolve(__dirname, '..')
const argv = process.argv.slice(2)

function arg(name, def) {
  const hit = argv.find(a => a.startsWith('--' + name + '='))
  return hit ? hit.slice(name.length + 3) : def
}

const HOST = arg('host', 'http://127.0.0.1:7797').replace(/\/+$/, '')
const TTS = arg('tts', 'http://127.0.0.1:7788').replace(/\/+$/, '')
const EIP = arg('eip', '').replace(/^https?:\/\//, '').replace(/\/+$/, '')
const OUT = path.resolve(ROOT, arg('out', 'eval/acceptance.md'))
const TIMEOUT = Math.max(1000, parseInt(arg('timeout', '4000'), 10))
const TOKEN = process.env.SERVER_TOKEN || ''

const results = []

function record(id, desc, status, evidence, note) {
  const r = { id, desc, status, evidence: evidence || '', note: note || '' }
  results.push(r)
  const mark = status === 'PASS' ? '✓' : status === 'SKIP' ? '·' : '✗'
  console.log('  ' + mark + ' ' + id.padEnd(22) + status.padEnd(5) + ' ' + (evidence || ''))
}

function secrets() {
  try {
    return config.loadRaw() || {}
  } catch (e) {
    return {}
  }
}

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    return null
  }
}

function httpGet(url, headers) {
  return new Promise(resolve => {
    const mod = url.startsWith('https:') ? https : http
    const started = Date.now()
    let settled = false
    const done = v => {
      if (settled) return
      settled = true
      resolve(v)
    }
    const req = mod.get(url, { timeout: TIMEOUT, headers: headers || {} }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', d => { raw += d })
      res.on('end', () => done({ ok: true, status: res.statusCode, body: raw, ms: Date.now() - started }))
    })
    req.on('timeout', () => {
      req.destroy()
      done({ ok: false, error: 'timeout', ms: Date.now() - started })
    })
    req.on('error', e => done({ ok: false, error: e.code || e.message, ms: Date.now() - started }))
  })
}

async function getJSON(url) {
  const r = await httpGet(url, TOKEN ? { 'X-Demo-Token': TOKEN } : {})
  if (!r.ok) return r
  try {
    r.json = JSON.parse(r.body)
  } catch (e) {
    r.json = null
  }
  return r
}

// ---------------------------------------------------------------------------
// 服务可达性（本地 7797 / 7788）
// ---------------------------------------------------------------------------
async function checkServices() {
  const sched = await getJSON(HOST + '/health')
  if (sched.ok && sched.status === 200) {
    record('SVC-7797', '7797 调度器 /health 可达', 'PASS', '200 ' + sched.ms + 'ms')
  } else {
    record('SVC-7797', '7797 调度器 /health 可达', 'FAIL',
      sched.ok ? '状态码 ' + sched.status : sched.error,
      sched.status === 401
        ? '带 X-Demo-Token 仍 401：检查 .env 的 SERVER_TOKEN 与 client/config.js 是否一致'
        : '先 npm run demo 起服务')
  }

  const tts = await getJSON(TTS + '/health')
  if (tts.ok && tts.status === 200) {
    record('SVC-7788', '7788 TTS /health 可达', 'PASS', '200 ' + tts.ms + 'ms')
  } else {
    record('SVC-7788', '7788 TTS /health 可达', 'FAIL',
      tts.ok ? '状态码 ' + tts.status : tts.error,
      tts.status === 401
        ? '带 X-Demo-Token 仍 401：检查 .env 的 TTS_TOKEN 是否与调用方一致'
        : '先 npm run demo 起服务')
  }

  return { sched, tts }
}

// ---------------------------------------------------------------------------
// A. 华为云 SIS
// ---------------------------------------------------------------------------
function checkHuaweiCreds() {
  const hw = secrets().huawei || {}
  const ready = ['ak', 'sk', 'projectId'].every(k => hw[k] && String(hw[k]).length > 0)
  record('A-HUAWEI-CREDS', '华为云 SIS 凭据就绪', ready ? 'PASS' : 'SKIP',
    ready ? 'ak / sk / projectId 已填' : 'ak / sk / projectId 未填全',
    ready ? '' : '凭据为空时 huawei 从未真实调用过；填好后重跑')
}

function checkChain(tts) {
  if (!tts.ok || !tts.json) {
    record('A-CHAIN', 'TTS 回退链正确', 'SKIP', '7788 不可达，无法读取')
    return
  }
  const e = tts.json.engines || {}
  const chain = Array.isArray(e.chain) ? e.chain : []
  const ok = chain.length >= 2 && chain.includes('tencent') && chain.includes('edge')
  record('A-CHAIN', 'TTS 回退链正确', ok ? 'PASS' : 'FAIL',
    'chain=[' + chain.join(',') + '] 默认=' + (e.default || '?'),
    ok ? (chain.includes('huawei') ? '' : 'huawei 未在链上（凭据缺失，属正常降级）')
      : '链必须包含 tencent 与 edge 两级兜底')
}

// ---------------------------------------------------------------------------
// B. RDS + Redis
// ---------------------------------------------------------------------------
async function checkRedis() {
  const j = secrets().redis || {}
  const host = process.env.REDIS_HOST || j.host || ''
  if (!host) {
    record('B-REDIS', 'Redis 连通', 'SKIP', '未配置 REDIS_HOST / secrets.redis.host')
    return
  }
  let Redis
  try {
    Redis = require('ioredis')
  } catch (e) {
    record('B-REDIS', 'Redis 连通', 'SKIP', '未安装 ioredis')
    return
  }
  const C = Redis.default || Redis
  const port = Number(process.env.REDIS_PORT || j.port || 6379)
  const c = new C({
    host,
    port,
    password: process.env.REDIS_PASSWORD || j.password || undefined,
    db: Number(process.env.REDIS_DB || j.db || 0),
    lazyConnect: true,
    connectTimeout: 2000,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: () => null
  })
  const t0 = Date.now()
  try {
    await c.connect()
    const pong = await c.ping()
    record('B-REDIS', 'Redis 连通', pong === 'PONG' ? 'PASS' : 'FAIL',
      host + ':' + port + ' PING=' + pong + ' ' + (Date.now() - t0) + 'ms')
  } catch (e) {
    record('B-REDIS', 'Redis 连通', 'FAIL', '连接失败：' + e.message)
  } finally {
    try { c.disconnect() } catch (e) {}
  }
}

async function checkRds() {
  const j = secrets().rds || {}
  const host = process.env.MYSQL_HOST || j.host || ''
  if (!host) {
    record('B-RDS', 'RDS 连通且表可读', 'SKIP', '未配置 MYSQL_HOST / secrets.rds.host')
    return
  }
  let mysql
  try {
    mysql = require('mysql2/promise')
  } catch (e) {
    record('B-RDS', 'RDS 连通且表可读', 'SKIP', '未安装 mysql2')
    return
  }
  let conn
  try {
    conn = await mysql.createConnection({
      host,
      port: Number(process.env.MYSQL_PORT || j.port || 3306),
      user: process.env.MYSQL_USER || j.user || '',
      password: process.env.MYSQL_PASSWORD || j.password || '',
      database: process.env.MYSQL_DATABASE || j.database || 'time_radio',
      connectTimeout: 3000
    })
    const [rows] = await conn.query(
      'SELECT (SELECT COUNT(*) FROM episodes) AS episodes, (SELECT COUNT(*) FROM segments) AS segments'
    )
    record('B-RDS', 'RDS 连通且表可读', 'PASS',
      'episodes=' + rows[0].episodes + ' segments=' + rows[0].segments)
  } catch (e) {
    record('B-RDS', 'RDS 连通且表可读', 'FAIL', '查询失败：' + e.message,
      '先执行 mysql < sql/schema.sql')
  } finally {
    if (conn) {
      try { await conn.end() } catch (e) {}
    }
  }
}

function checkDegrade(services) {
  const s = services.sched
  const t = services.tts
  if (!s.ok || !s.json) {
    record('B-DEGRADE-STATE', '降级状态可见', 'SKIP', '7797 不可达')
    return
  }
  const rds = s.json.rds || {}
  const redis = (t.ok && t.json && t.json.redis) || null
  const parts = []
  if (rds.configured) parts.push('rds=' + rds.state)
  else parts.push('rds=未配置')
  if (!redis) parts.push('redis=不可查（7788 不可达）')
  else if (redis.configured) parts.push('redis=' + redis.state)
  else parts.push('redis=未配置')

  // 只要「服务在缺云的情况下仍然活着」就算过；真正的「停实例后播完 16 段」要人工做
  record('B-DEGRADE-STATE', '缺云时服务仍可用', 'PASS',
    parts.join(' '),
    '仅证明降级状态；「停掉 Redis 后播完 16 段」仍需人工演练')
}

// ---------------------------------------------------------------------------
// C. 公网暴露面（需要 --eip）
// ---------------------------------------------------------------------------
async function checkPublic() {
  if (!EIP) {
    record('C-PUBLIC-7797', '公网 7797 /health 返回 200', 'SKIP', '未传 --eip')
    record('C-PUBLIC-7788', '公网 7788 应超时/拒绝', 'SKIP', '未传 --eip')
    return
  }
  const p = await getJSON('http://' + EIP + ':7797/health')
  record('C-PUBLIC-7797', '公网 7797 /health 返回 200',
    p.ok && p.status === 200 ? 'PASS' : 'FAIL',
    p.ok ? '状态码 ' + p.status : p.error)

  // 7788 的「不可达」只有在 7797 可达时才有意义：
  // ECS 整机没起时两个端口都不通，不能拿它证明「7788 被刻意关闭」。
  if (!p.ok) {
    record('C-PUBLIC-7788', '公网 7788 应超时/拒绝', 'SKIP',
      '7797 不可达，无法判断 7788 是安全组关掉还是整机没起')
    return
  }

  const q = await httpGet('http://' + EIP + ':7788/health')
  record('C-PUBLIC-7788', '公网 7788 应超时/拒绝',
    q.ok ? 'FAIL' : 'PASS',
    q.ok ? '端口对外开放了，必须立刻关掉' : '不可达（' + q.error + '）')
}

// ---------------------------------------------------------------------------
// D. 评测证据
// ---------------------------------------------------------------------------
function checkEval() {
  const dir = path.join(ROOT, 'eval')

  const metricsFile = path.join(dir, 'metrics.csv')
  if (fs.existsSync(metricsFile)) {
    const lines = fs.readFileSync(metricsFile, 'utf8').trim().split('\n')
    record('D-METRICS', '评测结果存在', 'PASS', (lines.length - 1) + ' 个指标')
  } else {
    record('D-METRICS', '评测结果存在', 'FAIL', '缺 eval/metrics.csv', '先 node src/eval_metrics.js')
  }

  const meta = readJSON(path.join(dir, 'run_meta.json'))
  record('D-META', '评测输入可复现', meta && meta.timeline_sha1 ? 'PASS' : 'FAIL',
    meta && meta.timeline_sha1 ? '时间线 sha1 ' + String(meta.timeline_sha1).slice(0, 12) : '缺 run_meta.json')

  const base = readJSON(path.join(dir, 'baseline.json'))
  const facts = base && Array.isArray(base.facts) ? base.facts : []
  record('D-BASELINE', '人工预审基准', facts.length ? 'PASS' : 'SKIP',
    facts.length ? facts.length + ' 条事实' : '缺 eval/baseline.json',
    facts.length ? '' : '需 M3 人工预审后填写，脚本不代写')

  const pb = readJSON(path.join(dir, 'playback.json'))
  record('D-PLAYBACK', '真机播放记录', pb ? 'PASS' : 'SKIP',
    pb ? (pb.source || '已提供') : '缺 eval/playback.json',
    pb ? '' : '空档率需要真机整期记录，模拟器数据不能替代')

  const mos = path.join(dir, 'mos_template.csv')
  record('D-MOS', 'MOS 评分表模板', fs.existsSync(mos) ? 'PASS' : 'FAIL',
    fs.existsSync(mos) ? '模板就绪（不含分数）' : '缺 eval/mos_template.csv')
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
function writeReport() {
  const counts = { PASS: 0, FAIL: 0, SKIP: 0 }
  results.forEach(r => { counts[r.status]++ })

  const md = []
  md.push('# 自动验收结果')
  md.push('')
  md.push('> 由 `node src/accept.js` 生成，**不要手改**。')
  md.push('> 时间 ' + new Date().toISOString() + ' ｜ 7797 `' + HOST + '` ｜ 7788 `' + TTS + '` ｜ EIP ' + (EIP || '未指定'))
  md.push('> **PASS ' + counts.PASS + ' ｜ FAIL ' + counts.FAIL + ' ｜ SKIP ' + counts.SKIP + '**')
  md.push('')
  md.push('**SKIP 不是 PASS。** 缺凭据 / 缺实例 / 缺人工输入时写 SKIP，不用 0 或推测值顶替。')
  md.push('')
  md.push('| 判据 | 说明 | 状态 | 证据 |')
  md.push('|---|---|---|---|')
  for (const r of results) {
    md.push('| `' + r.id + '` | ' + r.desc + ' | **' + r.status + '** | ' +
      (r.evidence || '—') + (r.note ? '<br>' + r.note : '') + ' |')
  }
  md.push('')
  md.push('## 状态含义')
  md.push('')
  md.push('- **PASS**：脚本实测满足判据，可直接引用。')
  md.push('- **FAIL**：实测不满足，先修再答辩。')
  md.push('- **SKIP**：缺凭据 / 实例 / 人工输入，**未验证**，不能写成已完成。')
  md.push('')
  md.push('## 仍需人工完成的验收')
  md.push('')
  md.push('| 项 | 为什么脚本做不了 |')
  md.push('|---|---|')
  md.push('| A2 三引擎听感对比 | 必须人耳盲听，脚本只能准备样音 |')
  md.push('| A3 关掉华为凭据后播 16 段 | 要改 secrets 并起服务，属人工演练 |')
  md.push('| B2 停掉 Redis 后播 16 段 | 要操作云实例，脚本只能看降级状态 |')
  md.push('| C3 从外部完整播一期 | 需要手机或 `sim_player --host`，脚本只验健康检查 |')
  md.push('| D 事实正确率 / MOS | 必须人工预审与真人评分 |')
  md.push('')
  md.push('## 复跑')
  md.push('')
  md.push('```bash')
  md.push('npm run demo                              # 先起 7788 + 7797')
  md.push('npm run accept                            # 本地验收')
  md.push('node src/accept.js --eip=<ECS 公网 IP>    # 加公网三项')
  md.push('```')
  md.push('')

  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, md.join('\n'), 'utf8')
  return counts
}

;(async () => {
  console.log('')
  console.log('自动验收  ' + new Date().toISOString())
  console.log('-'.repeat(70))

  const services = await checkServices()
  checkHuaweiCreds()
  checkChain(services.tts)
  await checkRedis()
  await checkRds()
  checkDegrade(services)
  await checkPublic()
  checkEval()

  const counts = writeReport()

  console.log('-'.repeat(70))
  console.log('PASS ' + counts.PASS + ' ｜ FAIL ' + counts.FAIL + ' ｜ SKIP ' + counts.SKIP)
  console.log('报告 → ' + path.relative(ROOT, OUT))
  console.log('')

  process.exit(counts.FAIL ? 1 : 0)
})().catch(e => {
  console.error('验收脚本自身失败：' + e.message)
  process.exit(2)
})