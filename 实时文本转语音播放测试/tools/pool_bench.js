/**
 * 常驻池 vs 冷启动 对比基准
 * ========================
 * 用法：node tools/pool_bench.js
 *
 * 量三件事：
 *   1. 冷启动（每次 spawn python -m edge_tts）单次耗时 —— 基线
 *   2. 常驻池单次耗时 —— 省下多少
 *   3. 长文本按句并发 —— 串行 vs 并发
 */
const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { TtsPool } = require('./tts_pool')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ttsbench-'))
const VOICE = 'zh-CN-YunyangNeural'
const RATE = '-10%'

const SHORT = '现在播送一条来自 1962 年的消息。'
const LONG = [
  '现在播送一条来自一九六二年的消息。',
  '那一年，全国很多地方的收音机里都在放同一支曲子。',
  '街上的人们穿着蓝色的衣服，排着队买粮食。',
  '孩子们在巷子里跑，手里拿着铁环和弹弓。',
  '到了晚上，一家人围坐在一盏灯下面。',
  '这就是那个年代的日常。'
]

function fmt(ms) { return String(ms).padStart(6) + 'ms' }

/** 包一层：跨境连接会偶发 WinError 64，基准要容忍失败才能跑完 */
async function once(pool, payload) {
  const t0 = Date.now()
  try {
    const r = await pool.run(payload)
    return { ok: true, ms: Date.now() - t0, inner: r.ms }
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, err: e.message }
  }
}

/** 冷启动基线：完全照旧的方式 */
function coldOnce(text, i) {
  return new Promise((resolve) => {
    const out = path.join(TMP, `cold${i}.mp3`)
    const t0 = Date.now()
    const p = spawn('python', [
      '-m', 'edge_tts', '--text', text, '--voice', VOICE,
      '--rate=' + RATE, '--write-media', out
    ], { windowsHide: true })
    p.on('close', () => resolve(Date.now() - t0))
    p.on('error', () => resolve(-1))
  })
}

async function main() {
  console.log('')
  console.log('TTS 延迟基准（每项都会真的联网合成，文本各不相同以避免缓存）')
  console.log('='.repeat(62))

  // ---------- 1. 冷启动 ----------
  const cold = []
  for (let i = 0; i < 3; i++) {
    const ms = await coldOnce(`${SHORT}冷启${i}`, i)
    cold.push(ms)
    console.log(`  冷启动 #${i + 1}  ${fmt(ms)}`)
  }
  const coldAvg = Math.round(cold.reduce((a, b) => a + b, 0) / cold.length)

  // ---------- 2. 常驻池 ----------
  const pool = new TtsPool({ size: 3, onLog: m => console.log('  [pool] ' + m) })
  const tStart = Date.now()
  await pool.start()
  const readyMs = Date.now() - tStart
  console.log(`  池启动到就绪 ${fmt(readyMs)}（这是唯一一次付费的启动开销）`)

  const warm = []
  let warmFail = 0
  for (let i = 0; i < 3; i++) {
    const r = await once(pool, {
      id: 'w' + i,
      text: `${SHORT}常驻${i}`,
      voice: VOICE, rate: RATE,
      out: path.join(TMP, `warm${i}.mp3`)
    })
    if (r.ok) {
      warm.push(r.ms)
      console.log(`  常驻池 #${i + 1}  ${fmt(r.ms)}  (worker 内部 ${r.inner}ms)`)
    } else {
      warmFail++
      console.log(`  常驻池 #${i + 1}  失败 ${fmt(r.ms)}  ${r.err.slice(0, 60)}`)
    }
  }
  const warmAvg = warm.length ? Math.round(warm.reduce((a, b) => a + b, 0) / warm.length) : 0

  // ---------- 3. 长文本：串行 vs 并发 ----------
  const serialStart = Date.now()
  for (let i = 0; i < LONG.length; i++) {
    await once(pool, {
      id: 's' + i, text: LONG[i] + `串${i}`, voice: VOICE, rate: RATE,
      out: path.join(TMP, `s${i}.mp3`)
    })
  }
  const serialMs = Date.now() - serialStart

  const parStart = Date.now()
  const settled = await Promise.allSettled(LONG.map((t, i) => once(pool, {
    id: 'p' + i, text: t + `并${i}`, voice: VOICE, rate: RATE,
    out: path.join(TMP, `p${i}.mp3`)
  })))
  const parMs = Date.now() - parStart
  const parOk = settled.filter(x => x.status === 'fulfilled' && x.value.ok).length

  console.log('')
  console.log('-'.repeat(62))
  console.log(`  冷启动平均        ${fmt(coldAvg)}`)
  if (warmAvg) {
    console.log(`  常驻池平均        ${fmt(warmAvg)}   省 ${fmt(coldAvg - warmAvg)}` +
      `（${Math.round((1 - warmAvg / coldAvg) * 100)}%）` + (warmFail ? `  失败 ${warmFail}` : ''))
  }
  console.log(`  ${LONG.length} 句串行        ${fmt(serialMs)}`)
  console.log(`  ${LONG.length} 句并发        ${fmt(parMs)}   快 ${(serialMs / Math.max(1, parMs)).toFixed(1)}×` +
    `，成功 ${parOk}/${LONG.length}`)
  console.log('-'.repeat(62))
  console.log(`  池状态 ${JSON.stringify(pool.stats())}`)
  console.log('')

  pool.stop()
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (e) {}
  process.exit(0)
}

main().catch(e => { console.error('基准失败: ' + e.message); process.exit(1) })
