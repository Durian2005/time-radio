#!/usr/bin/env node
/**
 * 评测脚本（答辩证据）
 * --------------------
 * 一句硬话：没有脚本跑出来的数字，不能上答辩。手填的一律视为造假。
 *
 * 用法
 *   node src/eval_metrics.js
 *   node src/eval_metrics.js --rounds=5 --n=8
 *   node src/eval_metrics.js --playback=eval/playback.json
 *   node src/eval_metrics.js --baseline=eval/baseline.json
 *   node src/eval_metrics.js --provider=mock --delay=0 --out=eval
 *
 * 输入文件（都可选；缺了对应指标写 skipped，不写 0）
 *   eval/playback.json   真机或模拟播放记录，两种写法二选一：
 *     a) 逐次：{ "source": "...", "segments": 16, "gapsMs": [111, 139, ...], "fallback": 0 }
 *     b) 汇总：{ "source": "...", "segments": 16,
 *               "summary": { "count": 15, "avgMs": 112, "maxMs": 140, "over200": 0 } }
 *     汇总口径标 measured_summary，不会冒充逐次数据。
 *   eval/baseline.json   人工预审基准（M3 提供）
 *     { "version": "2026-11-21.m3", "source": "人工预审台本",
 *       "facts": [ { "id": "F1", "must_include": ["供销社", "酱油"] } ] }
 *
 * 输出（固定文件名，便于入库与对比）
 *   eval/metrics.csv       每行一个指标：metric,value,unit,status,definition
 *   eval/metrics.md        同一批指标 + 定义 + 输入版本
 *   eval/rounds.csv        重排逐轮明细
 *   eval/run_meta.json     运行元信息（seed / 版本 / 输入哈希）
 *   eval/mos_template.csv  可懂度评分表模板（只收评分，不录人声）
 *
 * 三条原则
 *   1. 缺输入就写 skipped，绝不写 0 —— 0 会被读成"正确率 0%"。
 *   2. 每个指标都带 status，说明它是实测、规则近似、模拟还是设计估算。
 *   3. 结果可复现：固定 seed、记录输入版本与哈希。
 */

require('./load_env')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const llm = require('./llm')

const ROOT = path.resolve(__dirname, '..')
const args = process.argv.slice(2)

function arg(name, def) {
  const hit = args.find(a => a.startsWith('--' + name + '='))
  return hit ? hit.slice(name.length + 3) : def
}

const OUT_DIR = path.resolve(ROOT, arg('out', 'eval'))
fs.mkdirSync(OUT_DIR, { recursive: true })
const TIMELINE = process.env.TIMELINE || path.join(ROOT, 'episodes', 'timeline-1962-20min.json')
const SEED = parseInt(arg('seed', '20261121'), 10)
const ROUNDS = Math.max(1, parseInt(arg('rounds', '3'), 10))
const PROVIDER = arg('provider', null)
const DELAY = arg('delay', null)
const PLAYBACK = path.resolve(ROOT, arg('playback', 'eval/playback.json'))
const BASELINE = path.resolve(ROOT, arg('baseline', 'eval/baseline.json'))

const timeline = JSON.parse(fs.readFileSync(TIMELINE, 'utf8'))
const YEAR = parseInt(
  arg('year', (String(timeline.id || '').match(/\d{4}/) || [])[0] || '0'),
  10
)
const LIVE_N = timeline.liveCount || timeline.items.filter(x => x.type === 'live').length
const LIVE_EST = timeline.liveDurEstimate || 58

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex')
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function csvCell(v) {
  let s = v == null ? '' : String(v)
  // 防公式注入：文本单元格以 = + - @ 开头时，Excel / Sheets 会当公式执行。
  // 数字不加前缀，否则负值会被变成文本。
  if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = "'" + s
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}

function writeCsv(file, header, rows) {
  const lines = [header.map(csvCell).join(',')]
  for (const r of rows) lines.push(r.map(csvCell).join(','))
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

// 形如 18xx / 19xx / 20xx 的四位数字，按年份提及处理。
// 前后不能再接数字，避免把编号、电话、数量算成年份。
const YEAR_RE = /(?:^|[^\d])((?:18|19|20)\d{2})(?!\d)/g

function yearMentions(text) {
  const out = []
  YEAR_RE.lastIndex = 0
  let m
  while ((m = YEAR_RE.exec(text))) out.push(parseInt(m[1], 10))
  return out
}

function ngrams(text, n) {
  const s = String(text).replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i + n <= s.length; i++) set.add(s.slice(i, i + n))
  return set
}

function jaccard(a, b) {
  if (!a.size && !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

// ---------------------------------------------------------------------------
// 指标容器
// ---------------------------------------------------------------------------
const metrics = []

function add(metric, value, unit, status, definition, note) {
  metrics.push({ metric, value, unit, status, definition, note: note || '' })
}

// ---------------------------------------------------------------------------
// 1. 时间线（设计层，不是实测）
// ---------------------------------------------------------------------------
const items = timeline.items || []
const fixedDur = items.filter(x => x.type !== 'live').reduce((a, x) => a + (x.dur || 0), 0)
const totalSec = fixedDur + LIVE_N * LIVE_EST

add('timeline_segments', items.length, 'count', 'design', '时间线段数')
add('timeline_live_segments', LIVE_N, 'count', 'design', '现场合成段数')
add('timeline_total_sec', Math.round(totalSec), 's', 'design',
  '各段时长之和；live 段按时长预算估算，不等于实测音频总长')
add('timeline_total_min', Math.round(totalSec / 6) / 10, 'min', 'design',
  '同上，换算成分钟；验收门槛 ≥20 分钟必须用实测音频结论，不能用这个值')

// ---------------------------------------------------------------------------
// 2. 空档率（需要真机/模拟播放记录）
// ---------------------------------------------------------------------------
let playback = null
if (fs.existsSync(PLAYBACK)) {
  try {
    playback = JSON.parse(fs.readFileSync(PLAYBACK, 'utf8'))
  } catch (e) {
    console.warn('[eval] playback 文件解析失败，按缺失处理：' + e.message)
  }
}

const GAP_THRESHOLD = 200
const gaps = playback && Array.isArray(playback.gapsMs)
  ? playback.gapsMs.map(Number).filter(n => Number.isFinite(n))
  : []
const sum = playback && playback.summary && typeof playback.summary === 'object' ? playback.summary : null

if (gaps.length) {
  const expected = playback.segments ? Number(playback.segments) - 1 : gaps.length
  if (expected !== gaps.length) {
    add('perceptible_gap_rate', '', 'ratio', 'invalid_input',
      '可感知停顿占比 = gap>' + GAP_THRESHOLD + 'ms 的次数 / 换段次数',
      'playback.segments=' + playback.segments + ' 但 gapsMs 有 ' + gaps.length + ' 个，输入不自洽，拒绝计算')
  } else {
    const bad = gaps.filter(g => g > GAP_THRESHOLD).length
    add('perceptible_gap_count', bad, 'count', 'measured',
      '相邻段间隙 > ' + GAP_THRESHOLD + 'ms 的次数（可感知阈值的现行判据）',
      '来源：' + (playback.source || path.relative(ROOT, PLAYBACK)))
    add('perceptible_gap_rate', Math.round((bad / gaps.length) * 1000) / 1000, 'ratio', 'measured',
      '可感知停顿占比 = 上述次数 / 换段次数')
    add('gap_max_ms', Math.max(...gaps), 'ms', 'measured', '最大换段间隙')
    add('gap_avg_ms', Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length), 'ms', 'measured',
      '平均换段间隙')
    if (playback.fallback != null) {
      add('fallback_segments', Number(playback.fallback), 'count', 'measured',
        '走兜底段的段数（来自同一份播放记录）')
    }
  }
} else if (sum && Number.isFinite(Number(sum.count)) && Number.isFinite(Number(sum.over200)) && Number(sum.count) > 0) {
  // 汇总口径：只有当时记下的次数/均值/最大值，没有逐次数组。
  // 不能从汇总值倒推逐次分布，所以状态单独标 measured_summary，定义里写明是汇总值。
  const count = Number(sum.count)
  const expected = playback.segments ? Number(playback.segments) - 1 : count
  if (expected !== count) {
    add('perceptible_gap_rate', '', 'ratio', 'invalid_input',
      '可感知停顿占比 = gap>' + GAP_THRESHOLD + 'ms 的次数 / 换段次数',
      'playback.segments=' + playback.segments + ' 但 summary.count=' + count + '，输入不自洽')
  } else {
    const bad = Number(sum.over200)
    const src = '来源：' + (playback.source || path.relative(ROOT, PLAYBACK))
    add('perceptible_gap_count', bad, 'count', 'measured_summary',
      '相邻段间隙 > ' + GAP_THRESHOLD + 'ms 的次数（真机汇总值，非逐次数据）', src)
    add('perceptible_gap_rate', Math.round((bad / count) * 1000) / 1000, 'ratio', 'measured_summary',
      '可感知停顿占比 = 上述次数 / 换段次数（汇总口径）')
    if (Number.isFinite(Number(sum.maxMs))) {
      add('gap_max_ms', Number(sum.maxMs), 'ms', 'measured_summary', '最大换段间隙（汇总值）')
    }
    if (Number.isFinite(Number(sum.avgMs))) {
      add('gap_avg_ms', Math.round(Number(sum.avgMs)), 'ms', 'measured_summary', '平均换段间隙（汇总值）')
    }
    if (playback.fallback != null) {
      add('fallback_segments', Number(playback.fallback), 'count', 'measured_summary',
        '走兜底段的段数（来自同一份播放记录）')
    }
  }
} else {
  add('perceptible_gap_rate', '', 'ratio', 'skipped',
    '可感知停顿占比 = gap>' + GAP_THRESHOLD + 'ms 的次数 / 换段次数',
    '缺少 ' + path.relative(ROOT, PLAYBACK) + '（需要 gapsMs 逐次数组或 summary 汇总）。不写 0：没有播放记录不等于没有停顿')
}

// ---------------------------------------------------------------------------
// 3. 跨段一致性（规则近似，不是事实正确率）
// 主逻辑包一层 async main：顶层 await 会让 Node 误判成 ESM，require 就失效了。
// ---------------------------------------------------------------------------
async function main() {
async function generateRound() {
  const opts = { n: LIVE_N, year: YEAR }
  if (PROVIDER) opts.provider = PROVIDER
  if (DELAY != null) opts.delay = parseInt(DELAY, 10)
  const t0 = Date.now()
  const r = await llm.generate(opts)
  return { provider: r.provider, model: r.model || '', ms: r.ms, texts: r.texts, wallMs: Date.now() - t0 }
}

const rounds = []
for (let k = 1; k <= ROUNDS; k++) {
  const r = await generateRound()
  rounds.push(r)
  // 发牌式取稿：轮次之间本来就应该换一批；这里不重置，靠 llm 自己的牌堆
}

const last = rounds[rounds.length - 1]
const texts = last ? last.texts : []

const allMentions = []
const nearMentions = []
for (const t of texts) {
  for (const y of yearMentions(t)) {
    allMentions.push(y)
    if (Math.abs(y - YEAR) <= 10) nearMentions.push(y)
  }
}

if (allMentions.length) {
  add('year_mentions_total', allMentions.length, 'count', 'rule_based',
    '从当期 live 文本中抽出的四位年份提及数')
  add('year_consistency_rate', Math.round((nearMentions.length / allMentions.length) * 1000) / 1000,
    'ratio', 'rule_based',
    '与期次年份相差 ≤10 年的提及占比。规则近似，只回答「有没有把人带回同一时代」，不判断史实真假')
} else {
  add('year_consistency_rate', '', 'ratio', 'skipped',
    '同上', '本轮文本里没有出现四位年份，无法计算')
}

// 4-gram 重复：同一期不同段之间是否在说同一件事（越低越好）
const grams = texts.map(t => ngrams(t, 4))
const pairs = []
for (let i = 0; i < grams.length; i++) {
  for (let j = i + 1; j < grams.length; j++) pairs.push(jaccard(grams[i], grams[j]))
}
if (pairs.length) {
  add('cross_segment_ngram_overlap', Math.round((pairs.reduce((a, b) => a + b, 0) / pairs.length) * 1000) / 1000,
    'ratio', 'rule_based',
    '同轮各段两两 4-gram Jaccard 相似度均值。越接近 0 说明各段越不重复')
} else {
  add('cross_segment_ngram_overlap', '', 'ratio', 'skipped', '同上', 'live 段不足 2 段')
}

// ---------------------------------------------------------------------------
// 4. 重排耗时与改动段数
// ---------------------------------------------------------------------------
const roundRows = []
let prev = null
let changedSum = 0
let overlapSum = 0
let msSum = 0
for (let i = 0; i < rounds.length; i++) {
  const r = rounds[i]
  const overlap = prev ? r.texts.filter(t => prev.texts.includes(t)).length : ''
  const changed = prev ? r.texts.filter((t, k) => t !== prev.texts[k]).length : ''
  if (prev) {
    changedSum += changed
    overlapSum += overlap
  }
  msSum += r.ms
  roundRows.push([
    i + 1,
    r.provider + (r.model ? '/' + r.model : ''),
    r.ms,
    r.texts.length,
    r.texts.reduce((a, t) => a + t.length, 0),
    changed,
    overlap
  ])
  prev = r
}

const compared = Math.max(1, rounds.length - 1)
add('reorder_rounds', rounds.length, 'count', 'measured', '重排样本轮数')
add('reorder_changed_segments_avg', Math.round((changedSum / compared) * 10) / 10, 'count',
  last && last.provider === 'mock' ? 'simulated' : 'measured',
  '相邻两轮之间逐位置文本不同的段数均值（整期 live 段视为一次重排）')
add('reorder_plan_ms_avg', Math.round(msSum / rounds.length), 'ms',
  last && last.provider === 'mock' ? 'simulated' : 'measured',
  '平均规划耗时。provider=mock 时含人为 delay，不是真实模型延迟',
  last && last.provider === 'mock' ? '当前 provider=mock；接真模型后重跑才可作为实测' : '')

// ---------------------------------------------------------------------------
// 5. 事实正确率（必须有 M3 的人工预审基准）
// ---------------------------------------------------------------------------
if (fs.existsSync(BASELINE)) {
  try {
    const base = JSON.parse(fs.readFileSync(BASELINE, 'utf8'))
    const facts = Array.isArray(base.facts) ? base.facts : []
    if (!facts.length) {
      // 模板已建、内容还没填：这是「未完成」，不是「基准坏了」，所以是 skipped
      add('fact_accuracy', '', 'ratio', 'skipped',
        '基准事实里 must_include 关键词全部命中的条数占比',
        '基准文件存在但 facts 为空（待 M3 填写）。不写 0')
    } else {
      const corpus = texts.join('\n')
      let hit = 0
      const missRows = []
      for (const f of facts) {
        const words = Array.isArray(f.must_include) ? f.must_include : []
        const ok = words.length > 0 && words.every(w => corpus.includes(w))
        if (ok) hit++
        else missRows.push(f.id || '?')
      }
      add('fact_accuracy', Math.round((hit / facts.length) * 1000) / 1000, 'ratio', 'rule_based',
        '基准事实里 must_include 关键词全部命中的条数占比；基准来自 ' + (base.source || 'baseline.json'),
        missRows.length ? '未命中：' + missRows.join(', ') : '')
      add('fact_baseline_version', base.version || 'unknown', 'text', 'rule_based', '人工预审基准的版本号')
    }
  } catch (e) {
    add('fact_accuracy', '', 'ratio', 'invalid_input',
      '同上', '基准文件无法使用：' + e.message)
  }
} else {
  add('fact_accuracy', '', 'ratio', 'skipped',
    '基准事实里 must_include 关键词全部命中的条数占比',
    '缺少 ' + path.relative(ROOT, BASELINE) + '（需 M3 的人工预审基准）。不写 0')
}

// ---------------------------------------------------------------------------
// 6. MOS（只收评分表，不录人声）
// ---------------------------------------------------------------------------
add('mos', '', 'score_1_5', 'manual_only',
  '可懂度主观评分均值。脚本只产出评分表模板，不生成、不推断任何分数')
writeCsv(path.join(OUT_DIR, 'mos_template.csv'),
  ['listener_id', 'segment', 'score_1_5', 'note'],
  [])

// ---------------------------------------------------------------------------
// 写出
// ---------------------------------------------------------------------------

const meta = {
  generated_at: new Date().toISOString(),
  seed: SEED,
  // mock 的取稿顺序由 llm.js 内部牌堆决定，seed 目前不参与抽样；接真模型后可作抽样种子
  seed_applied: false,
  node: process.version,
  server_version: (() => {
    try { return require(path.join(ROOT, 'package.json')).version } catch (e) { return '' }
  })(),
  timeline: path.relative(ROOT, TIMELINE),
  timeline_id: timeline.id || '',
  timeline_sha1: sha1(fs.readFileSync(TIMELINE)),
  year: YEAR,
  live_n: LIVE_N,
  live_dur_estimate: LIVE_EST,
  rounds: ROUNDS,
  llm_provider: last ? last.provider : '',
  playback_input: playback ? path.relative(ROOT, PLAYBACK) : '',
  playback_mode: gaps.length ? 'gaps' : (sum ? 'summary' : ''),
  baseline_input: fs.existsSync(BASELINE) ? path.relative(ROOT, BASELINE) : ''
}

fs.writeFileSync(path.join(OUT_DIR, 'run_meta.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
writeCsv(path.join(OUT_DIR, 'metrics.csv'),
  ['metric', 'value', 'unit', 'status', 'definition', 'note'],
  metrics.map(m => [m.metric, m.value, m.unit, m.status, m.definition, m.note]))
writeCsv(path.join(OUT_DIR, 'rounds.csv'),
  ['round', 'provider', 'plan_ms', 'segments', 'total_chars', 'changed_segments', 'overlap_segments'],
  roundRows)

const STATUS_NOTE = {
  design: '设计估算，不能当实测结论',
  measured: '脚本实测（含真实播放记录或真实模型）',
  measured_summary: '真机实测的汇总值（次数/均值/最大值），不是逐次数据',
  rule_based: '规则近似，定义见右栏；不等于人工判定',
  simulated: 'mock 环境模拟，接真模型/真机后需重跑',
  skipped: '缺输入，未计算（不是 0）',
  invalid_input: '输入不自洽，拒绝计算',
  manual_only: '人工评分，脚本不填'
}

const md = []
md.push('# 评测结果（脚本生成）')
md.push('')
md.push('> 本文件由 `node src/eval_metrics.js` 生成，**不要手改**。')
md.push('> 生成时间 ' + meta.generated_at + ' ｜ seed ' + meta.seed + '（仅记录，未参与抽样）｜ Node ' + meta.node +
  ' ｜ server ' + meta.server_version)
md.push('> 时间线 ' + meta.timeline_id + '（sha1 `' + meta.timeline_sha1.slice(0, 12) + '`）' +
  ' ｜ provider ' + meta.llm_provider + ' ｜ live 段 ' + meta.live_n)
md.push('')
md.push('| 指标 | 值 | 单位 | 状态 | 定义 | 备注 |')
md.push('|---|---|---|---|---|---|')
for (const m of metrics) {
  md.push('| `' + m.metric + '` | ' + (m.value === '' ? '—' : m.value) + ' | ' + m.unit + ' | ' +
    m.status + ' | ' + m.definition + ' | ' + (m.note || '') + ' |')
}
md.push('')
md.push('## 状态含义')
md.push('')
for (const k of Object.keys(STATUS_NOTE)) {
  md.push('- **' + k + '**：' + STATUS_NOTE[k])
}
md.push('')
md.push('## 重排逐轮')
md.push('')
md.push('| 轮 | provider | 规划 ms | 段数 | 总字数 | 改动段数 | 与上轮重叠段数 |')
md.push('|---|---|---|---|---|---|---|')
for (const r of roundRows) {
  md.push('| ' + r[0] + ' | ' + r[1] + ' | ' + r[2] + ' | ' + r[3] + ' | ' + r[4] + ' | ' +
    (r[5] === '' ? '—' : r[5]) + ' | ' + (r[6] === '' ? '—' : r[6]) + ' |')
}
md.push('')
md.push('## 还缺什么')
md.push('')
md.push('- `fact_accuracy`：需要 M3 的人工预审基准（`eval/baseline.json`），脚本只做关键词命中比对。')
md.push('- `perceptible_gap_rate`：已有 `eval/playback.json` 的汇总口径；若要逐次分布，需补 `gapsMs` 数组。')
md.push('- `mos`：需要真人评分表（`eval/mos_template.csv`），**不录原始人声**。')
md.push('')

fs.writeFileSync(path.join(OUT_DIR, 'metrics.md'), md.join('\n'), 'utf8')

// ---------------------------------------------------------------------------
// 控制台摘要
// ---------------------------------------------------------------------------
console.log('评测完成 → ' + path.relative(ROOT, OUT_DIR) + '/')
for (const m of metrics) {
  const v = m.value === '' ? '—' : m.value
  console.log('  ' + m.metric.padEnd(32) + String(v).padStart(8) + ' ' + m.unit.padEnd(10) + m.status)
}
console.log('')
console.log('  provider=' + meta.llm_provider + '  seed=' + meta.seed + '（仅记录）' +
  '  时间线=' + meta.timeline_id + '(' + meta.timeline_sha1.slice(0, 8) + ')')
}

main().catch(e => {
  console.error('评测失败：' + e.message)
  process.exit(1)
})