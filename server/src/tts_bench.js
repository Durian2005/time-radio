#!/usr/bin/env node
/**
 * TTS 引擎与音色对比
 * ------------------
 * 四件事一起做，省得来回切：
 *   1. 同一段文本，华为云 / 腾讯云 / edge-tts 的延迟对比（p50 / p95）
 *   2. 多个候选音色各生成一条样音，供人耳挑选（这是 M1 的决定，不是技术决定）
 *   3. 三引擎同句样音落盘，替换默认引擎前必须先听
 *   4. 生成结果落在 samples/voices/，可直接连着听
 *
 * 用法
 *   node src/tts_bench.js                # 只做延迟对比（默认每组 5 次）
 *   node src/tts_bench.js --rounds=10    # 加大样本量，p95 更有意义
 *   node src/tts_bench.js --samples      # 延迟对比 + 三引擎同句样音
 *   node src/tts_bench.js --voices       # 延迟对比 + 腾讯云候选音色样音
 *   node src/tts_bench.js --voices --only=101013,101021
 */

require('./load_env')
const fs = require('fs')
const path = require('path')
const tencent = require('./tts_tencent')
const huawei = require('./tts_huawei')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = path.join(ROOT, 'samples', 'voices')

const args = process.argv.slice(2)
const WANT_VOICES = args.includes('--voices')
const WANT_SAMPLES = args.includes('--samples')
const ONLY = (args.find(a => a.startsWith('--only=')) || '').split('=')[1]
const ROUNDS = Math.max(1, parseInt((args.find(a => a.startsWith('--rounds=')) || '').split('=')[1] || '5', 10))

// 候选音色：从官方音色列表里挑的，全部属于「男声 + 播音/阅读/新闻」这一档
const VOICES = [
  { id: 101013, name: '智辉-新闻男声', note: '精品音色 · 800万免费包', kind: '精品' },
  { id: 101021, name: '智瑞-新闻男声', note: '精品音色 · 800万免费包', kind: '精品' },
  { id: 101004, name: '智云-通用男声', note: '精品音色 · 800万免费包', kind: '精品' },
  { id: 101030, name: '智柯-通用男声', note: '精品音色 · 800万免费包', kind: '精品' },
  { id: 101054, name: '智友-通用男声', note: '精品音色 · 800万免费包', kind: '精品' },
  { id: 501000, name: '智斌-阅读男声', note: '大模型音色 · 只有10万字符', kind: '大模型' },
  { id: 501003, name: '智宇-阅读男声', note: '大模型音色 · 只有10万字符', kind: '大模型' }
]

// 用来做延迟对比的文本：长度接近真实的一条小事件开场（约 40 字）
const BENCH_TEXT =
  '一九六二年的冬天来得早，街边的梧桐叶子落了大半，供销社门口的队伍已经排到了巷口。'

// 用来做音色试听的文本：带年代感，能听出播音腔和情绪
const VOICE_TEXT =
  '各位听众，晚上好。现在是中央人民广播电台，第一套节目。' +
  '下面播送今天的新闻。国务院今日发出通知，要求各地做好冬季物资供应工作，' +
  '确保城乡人民生活安定。'

function fmtMs(n) {
  return String(Math.round(n)).padStart(6) + 'ms'
}

function pct(arr, p) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  const i = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))
  return s[i]
}

async function benchOne(engine, text, tag) {
  const out = path.join(__dirname, '.tts-cache', `bench-${engine}-${Date.now()}.mp3`)
  const t0 = Date.now()
  let r
  if (engine === 'tencent') {
    r = await tencent.synthesize(text, { out })
  } else if (engine === 'huawei') {
    r = await huawei.synthesize(text, { out })
  } else {
    const { spawnSync } = require('child_process')
    const res = spawnSync('python', [
      '-m', 'edge_tts',
      '--text', text,
      '--voice', 'zh-CN-YunyangNeural',
      '--rate=-10%',
      '--write-media', out
    ], { windowsHide: true, timeout: 120000 })
    if (res.status !== 0) throw new Error('edge-tts 失败')
    r = { ms: Date.now() - t0, bytes: fs.statSync(out).size }
  }
  try { fs.unlinkSync(out) } catch (e) {}
  return r
}

async function latencyCompare() {
  console.log('')
  console.log('延迟对比（同一段文本，' + BENCH_TEXT.length + ' 字，每组 ' + ROUNDS + ' 次）')
  console.log('-'.repeat(72))
  console.log('  文本：' + BENCH_TEXT.slice(0, 28) + '…')

  const defs = [
    { key: 'huawei', name: '华为云', ready: huawei.hasCreds(), why: '没有华为云凭据' },
    { key: 'tencent', name: '腾讯云', ready: tencent.hasCreds(), why: '没有腾讯云凭据' },
    { key: 'edge', name: 'edge-tts', ready: true, why: '' }
  ]

  const results = {}
  for (const d of defs) {
    if (!d.ready) {
      console.log('  ' + d.name.padEnd(10) + 'SKIP（' + d.why + '）')
      continue
    }
    results[d.key] = []
    console.log('')
    for (let i = 0; i < ROUNDS; i++) {
      // 加序号避免命中缓存——每次都真的合成，否则量到的是 0ms
      const text = BENCH_TEXT + '（第' + (i + 1) + '次）'
      try {
        const t = await benchOne(d.key, text)
        results[d.key].push(t.ms)
        console.log('  ' + d.name.padEnd(10) + '第 ' + String(i + 1).padStart(2) + ' 次  ' +
          fmtMs(t.ms) + (t.chunks ? '  ' + t.chunks + ' 段' : '') +
          '  ' + (t.bytes / 1024).toFixed(0) + 'KB')
      } catch (e) {
        console.log('  ' + d.name.padEnd(10) + '第 ' + String(i + 1).padStart(2) + ' 次  失败：' + e.message)
      }
    }
  }

  console.log('')
  console.log('-'.repeat(72))
  const row = (name, arr) => {
    if (!arr || !arr.length) return console.log('  ' + name.padEnd(10) + '无有效数据')
    console.log('  ' + name.padEnd(10) +
      'p50 ' + fmtMs(pct(arr, 50)) +
      '   p95 ' + fmtMs(pct(arr, 95)) +
      '   max ' + fmtMs(Math.max(...arr)) +
      '   平均 ' + fmtMs(arr.reduce((a, b) => a + b, 0) / arr.length) +
      '   成功 ' + arr.length + '/' + ROUNDS)
  }
  for (const d of defs) row(d.name, results[d.key])

  const pairs = [
    ['华为云', '腾讯云', results.huawei, results.tencent],
    ['腾讯云', 'edge-tts', results.tencent, results.edge],
    ['华为云', 'edge-tts', results.huawei, results.edge]
  ]
  for (const [aName, bName, a, b] of pairs) {
    if (a && b && a.length && b.length) {
      const pa = pct(a, 50)
      const pb = pct(b, 50)
      const faster = pa <= pb ? aName : bName
      const ratio = Math.max(pa, pb) / Math.max(1, Math.min(pa, pb))
      console.log('')
      console.log('  ' + faster + ' 更快 ' + ratio.toFixed(1) + ' 倍（按 p50）')

    }
  }
  console.log('-'.repeat(72))
}

async function engineSamples() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  console.log('')
  console.log('三引擎同句样音（文本 ' + VOICE_TEXT.length + ' 字）')
  console.log('-'.repeat(72))

  const list = [
    { key: 'huawei', name: '华为云', ready: huawei.hasCreds(), why: '没有华为云凭据' },
    { key: 'tencent', name: '腾讯云', ready: tencent.hasCreds(), why: '没有腾讯云凭据' },
    { key: 'edge', name: 'edge-tts', ready: true, why: '' }
  ]
  const made = []

  for (const d of list) {
    if (!d.ready) {
      console.log('  ' + d.name.padEnd(10) + 'SKIP（' + d.why + '）')
      continue
    }
    const out = path.join(OUT_DIR, 'compare-' + d.key + '.mp3')
    try {
      const t0 = Date.now()
      if (d.key === 'huawei') {
        await huawei.synthesize(VOICE_TEXT, { out })
      } else if (d.key === 'tencent') {
        await tencent.synthesize(VOICE_TEXT, { out })
      } else {
        const { spawnSync } = require('child_process')
        const res = spawnSync('python', [
          '-m', 'edge_tts',
          '--text', VOICE_TEXT,
          '--voice', 'zh-CN-YunyangNeural',
          '--rate=-10%',
          '--write-media', out
        ], { windowsHide: true, timeout: 120000 })
        if (res.status !== 0) throw new Error('edge-tts 失败')
      }
      const kb = (fs.statSync(out).size / 1024).toFixed(0)
      console.log('  ' + d.name.padEnd(10) + 'OK  ' + kb.padStart(4) + 'KB  ' +
        fmtMs(Date.now() - t0) + '  ' + out)
      made.push(out)
    } catch (e) {
      console.log('  ' + d.name.padEnd(10) + '失败：' + e.message)
    }
  }

  if (made.length) {
    console.log('')
    console.log('  连着听这几条，比较「像不像当年的广播、老人听着费不费劲」：')
    made.forEach(f => console.log('    ' + f))
    console.log('  听完再决定 TTS_PROVIDER 要不要切 huawei。')
  }
}

async function voiceSamples() {
  const cfg = tencent.loadSecrets()
  if (!cfg) {
    console.log('\n✗ 没有密钥，无法生成音色样音。')
    return
  }

  let list = VOICES
  if (ONLY) {
    const ids = ONLY.split(',').map(s => parseInt(s.trim(), 10))
    list = VOICES.filter(v => ids.includes(v.id))
  }

  fs.mkdirSync(OUT_DIR, { recursive: true })
  console.log('')
  console.log('音色试听样音（文本 ' + VOICE_TEXT.length + ' 字）')
  console.log('-'.repeat(64))

  const made = []
  for (const v of list) {
    const out = path.join(OUT_DIR, `${v.id}-${v.name}.mp3`)
    try {
      // 大模型音色支持 24k，精品只支持 16k；按音色类型自动选采样率
      const useCfg = { ...cfg, sampleRate: v.kind === '精品' ? 16000 : 24000 }
      const t0 = Date.now()
      const r = await tencent.synthesize(VOICE_TEXT, { out, cfg: useCfg, voiceType: v.id })
      const ms = Date.now() - t0
      console.log('  ' + String(v.id).padEnd(7) + v.name.padEnd(14) + fmtMs(ms) +
        '  ' + (r.bytes / 1024).toFixed(0).padStart(4) + 'KB   ' + v.note)
      made.push(out)
    } catch (e) {
      console.log('  ' + String(v.id).padEnd(7) + v.name.padEnd(14) + '失败：' + e.message)
    }
  }

  if (made.length) {
    console.log('')
    console.log('  样音在 ' + OUT_DIR)
    console.log('  连着听，挑一个「像八十年代广播、老人听着不费劲」的就定了。')
  }
}

;(async () => {
  console.log('')
  console.log('TTS 对比工具')
  console.log('  ffmpeg   ' + (tencent.hasFfmpeg() ? '已找到（多段会无损拼接）' : '未找到（多段退化为字节拼接）'))
  console.log('  华为云   ' + (huawei.hasCreds() ? '已配置' : '未配置'))
  console.log('  腾讯云   ' + (tencent.hasCreds() ? '已配置' : '未配置'))
  console.log('  edge     ' + '可用（需要 Python 3 + edge-tts）')

  await latencyCompare()
  if (WANT_SAMPLES) await engineSamples()
  if (WANT_VOICES) await voiceSamples()

  console.log('')
})().catch(e => {
  console.error('出错：' + e.message)
  process.exit(1)
})
