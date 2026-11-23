#!/usr/bin/env node
/**
 * 整期节目生成流水线
 * ------------------
 * episode.json  ->  分段 TTS  ->  拼接（含间奏与停顿）  ->  年代腔  ->  成品 mp3 + 报告
 *
 * 用法：
 *   node src/build_episode.js episodes/1962
 *   node src/build_episode.js episodes/1962 --no-aged   # 只出干声，跳过音效链（快）
 *
 * episode.json 结构：
 * {
 *   "year": 1962,
 *   "voice": "zh-CN-YunyangNeural",
 *   "rate": "-10%",
 *   "sections": [
 *     { "type": "speech", "name": "开场", "text": "..." },
 *     { "type": "music",  "name": "间奏", "file": "music/placeholder.mp3", "gain": -10 },
 *     { "type": "gap",    "name": "停顿", "seconds": 1.2 }
 *   ]
 * }
 *
 * 为什么分段合成：
 *   15 分钟一次合成风险高（超时/失败重来代价大），且段间要插停顿与音乐。
 *   实测单次建连费 ~1.6s，8~10 段完全可接受。
 */

const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const PYTHON = process.env.TTS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
const SR = '44100'
const BR = '96k'

// 2026-11-21 P0（FEATURES-V2 §6）：压缩 3.5→2、软削波 0.85→0.92、
// 颤音 0.12→0.05、响度 -16→-14 LUFS。目标是让老人听清，代价是年代感略淡。
const AGED_CHAIN =
  '[0:a]aformat=channel_layouts=mono,' +
  'highpass=f=300,lowpass=f=3400,' +
  'equalizer=f=1800:width_type=q:w=1.2:g=3,' +
  'acompressor=threshold=-20dB:ratio=2:attack=5:release=80,' +
  'asoftclip=type=tanh:threshold=0.92,' +
  'tremolo=f=0.35:d=0.05[voice];' +
  'anoisesrc=color=pink:amplitude=0.0035:sample_rate=44100[nz];' +
  '[voice][nz]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,' +
  'loudnorm=I=-14:TP=-1.5:LRA=11[out]'

const DRY_CHAIN = '[0:a]aformat=channel_layouts=mono,loudnorm=I=-14:TP=-1.5:LRA=11[out]'

// 段首「换台噪声」：把 BAM 起播那 350–430ms 的空档，改性质成「收音机在换台」
// 详见 src/trans_noise.js 与 README 第十三节
function transChain(ms) {
  const sec = Math.max(0.06, ms / 1000)
  const fadeOutAt = Math.max(0, sec - 0.06).toFixed(3)
  return [
    'anoisesrc=color=pink:amplitude=0.05:sample_rate=44100:seed=20261027,',
    'highpass=f=300,lowpass=f=3400,',
    `afade=t=in:st=0:d=0.03,afade=t=out:st=${fadeOutAt}:d=0.06,`,
    `atrim=0:${sec.toFixed(3)},aformat=sample_rates=44100:channel_layouts=mono[nz];`,
    '[0:a]aformat=sample_rates=44100:channel_layouts=mono,afade=t=in:st=0:d=0.12[voice];',
    '[nz][voice]concat=n=2:v=0:a=1,loudnorm=I=-14:TP=-1.5:LRA=11[out]'
  ].join('')
}

// ---------- 工具 ----------
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts })
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '' }
}

function duration(file) {
  const r = run(FFMPEG, ['-hide_banner', '-i', file])
  const m = /Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/.exec(r.err)
  if (!m) return 0
  return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+('0.' + m[4]))
}

function fmt(sec) {
  if (sec == null || !isFinite(sec)) return '—'
  const neg = sec < 0
  const a = Math.abs(sec)
  let m = Math.floor(a / 60)
  let s = Math.round(a % 60)
  // 59.7 秒会被四舍五入成 60 秒，得进位，否则打印出「0分60秒」
  if (s === 60) { m += 1; s = 0 }
  return (neg ? '-' : '') + `${m}分${String(s).padStart(2, '0')}秒`
}

function tts(text, voice, rate, outFile) {
  const t0 = Date.now()
  // 缓存：同样的 voice+rate+文本只合成一次，改台本时不必全部重来
  const key = require('crypto').createHash('sha1')
    .update([voice, rate, text].join('|')).digest('hex').slice(0, 16)
  const cached = path.join(WORK_CACHE, key + '.mp3')
  if (fs.existsSync(cached) && fs.statSync(cached).size > 0) {
    fs.copyFileSync(cached, outFile)
    return { ok: true, ms: 0, cached: true }
  }
  const r = run(PYTHON, [
    '-m', 'edge_tts',
    '--text', text,
    '--voice', voice,
    '--rate=' + rate,
    '--write-media', outFile
  ])
  const ok = r.ok && fs.existsSync(outFile)
  if (ok) fs.copyFileSync(outFile, cached)
  return { ok, ms: Date.now() - t0, cached: false, err: r.err }
}

function normalize(src, dst) {
  return run(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', src,
    '-ar', SR, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', BR,
    dst
  ]).ok
}

// 带换台噪声的归一化：一次过完成「限带 + 淡入 + 接噪声 + 统一响度」
function normalizeWithTransition(src, dst, ms) {
  return run(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', src,
    '-filter_complex', transChain(ms),
    '-map', '[out]',
    '-ar', SR, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', BR,
    dst
  ]).ok
}

function silence(dst, seconds) {
  return run(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `anullsrc=r=${SR}:cl=mono`,
    '-t', String(seconds),
    '-c:a', 'libmp3lame', '-b:a', BR,
    dst
  ]).ok
}

// 把若干同参数片段拼成一个文件。优先 -c copy（快），失败再重编码兜底。
function concatClips(files, dst) {
  const list = path.join(work, 'blk.txt')
  fs.writeFileSync(list, files.map(f => `file '${f.replace(/\\/g, '/')}'`).join('\n'), 'utf8')
  const copy = run(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', list,
    '-c', 'copy', dst
  ])
  if (copy.ok) return true
  return run(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', list,
    '-ar', SR, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', BR,
    dst
  ]).ok
}

function applyChain(src, dst, chain, label) {
  const t0 = Date.now()
  const r = run(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', src,
    '-filter_complex', chain,
    '-map', '[out]',
    '-ar', SR, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', BR,
    dst
  ])
  if (!r.ok) {
    console.error(`  ✗ ${label} 失败：` + r.err.split('\n')[0])
    return null
  }
  return Date.now() - t0
}

// ---------- 主流程 ----------
const args = process.argv.slice(2)
const dir = args.find(a => !a.startsWith('--'))
if (!dir) {
  console.error('用法：node src/build_episode.js <episode 目录> [--no-aged]')
  process.exit(1)
}
const noAged = args.includes('--no-aged')

// 段首换台噪声：命令行优先（--trans-noise 或 --trans-noise=250），否则读 episode.json 的 transitionNoise
const transArg = args.find(a => a === '--trans-noise' || a.startsWith('--trans-noise='))

const cfgPath = path.resolve(dir, 'episode.json')
if (!fs.existsSync(cfgPath)) {
  console.error('找不到 ' + cfgPath)
  process.exit(1)
}

const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
const voice = cfg.voice || 'zh-CN-YunyangNeural'
const rate = cfg.rate || '-10%'
const year = cfg.year || path.basename(path.resolve(dir))

let transMs = cfg.transitionNoise != null ? Number(cfg.transitionNoise) || 0 : 0
if (transArg) {
  // 注意 --trans-noise=0 是有效值（关掉噪声做 A/B），不能被 || 兜成默认值
  if (transArg === '--trans-noise') {
    transMs = 200
  } else {
    const v = parseInt(transArg.split('=')[1], 10)
    transMs = isNaN(v) ? 200 : Math.max(0, v)
  }
}

// 合并段：把连续 N 段语音在生成时就拼成一个音频文件。
// 播放侧换源次数随之变成 1/N，于是「0.42 秒静音 + 换台噪声」的出现次数也降到 1/N。
// 这是频次问题，不是时长问题 —— 700ms 噪声每 40 秒响一次会变成规律性噪音，每 2 分钟响一次才是换台。
const mergeArg = args.find(a => a === '--merge-blocks' || a.startsWith('--merge-blocks='))
let mergeBlocks = cfg.mergeBlocks != null ? Number(cfg.mergeBlocks) || 0 : 0
if (mergeArg) {
  mergeBlocks = mergeArg === '--merge-blocks' ? 3 : (parseInt(mergeArg.split('=')[1], 10) || 0)
}
if (!(mergeBlocks > 1)) mergeBlocks = 0

const work = path.resolve(dir, '.work')
const WORK_CACHE = path.join(work, 'cache')
const outDir = path.resolve('dist')
fs.mkdirSync(WORK_CACHE, { recursive: true })
fs.mkdirSync(outDir, { recursive: true })

console.log('')
console.log('='.repeat(74))
console.log(`整期生成  ${year} 年  voice=${voice}  rate=${rate}  共 ${cfg.sections.length} 段` +
  (transMs ? `  段首换台 ${transMs}ms` : '') +
  (mergeBlocks ? `  合并 ${mergeBlocks} 段/块` : ''))
console.log('='.repeat(74))

const clips = []
const report = []
let totalChars = 0
let ttsTotalMs = 0
let speechDur = 0

// ---------- 合并段的收口 ----------
// 连续语音先进 block，等「凑满 N 段」或「遇到非语音段」时才真正拼成一个文件。
// 为什么不当场拼：拼完才能知道这一块到底包含几段；而 clips 的先后顺序必须在遇到
// 下一个非语音段之前补上，否则整期顺序会乱。
let block = []
let blockCount = 0        // 落地了多少块（含只有 1 段的块）—— 这才等于播放时的换源次数

function flushBlock() {
  if (!block.length) return
  blockCount++
  const head = block[0]
  const plainSum = block.reduce((a, b) => a + b.plainDur, 0)

  let file = head.fin
  if (block.length > 1) {
    const merged = path.join(work, 'blk-' + head.no + '.mp3')
    if (!concatClips(block.map(b => b.fin), merged)) {
      console.error('\n块拼接失败：' + head.tag + '（' + block.length + ' 段）')
      process.exit(1)
    }
    file = merged
  }

  // 换台噪声只加在块的头上，块内部不加 —— 省下来的正是「次数」
  let final = file
  if (head.trans > 0) {
    final = path.join(work, 'blk-' + head.no + '-n.mp3')
    if (!normalizeWithTransition(file, final, head.trans)) {
      console.error('\n块换台处理失败：' + head.tag)
      process.exit(1)
    }
  }

  const dFinal = duration(final)
  speechDur += dFinal - plainSum          // 各段的纯语音时长前面已累加，这里只补噪声增量
  clips.push(final)

  // 把块头真实加的换台时长记回那一段的明细里（单段块也要记）
  for (let k = report.length - 1; k >= 0; k--) {
    if (report[k].type === 'speech' && report[k].tag === head.tag) {
      report[k].transMs = head.trans
      break
    }
  }

  if (block.length > 1) {
    report.push({
      tag: '块 ' + head.no + '–' + block[block.length - 1].no,
      type: 'block',
      count: block.length,
      chars: block.reduce((a, b) => a + b.chars, 0),
      dur: dFinal,
      transMs: head.trans
    })
    console.log(`\r块 ${head.no}–${block[block.length - 1].no}  合并 ${block.length} 段  ` +
      `${fmt(dFinal)}${head.trans ? '  换台' + head.trans + 'ms 加在块头' : ''}        `)
  }
  block = []
}

for (let i = 0; i < cfg.sections.length; i++) {
  const s = cfg.sections[i]
  const no = String(i + 1).padStart(2, '0')
  const tag = `[${no}] ${s.name || s.type}`

  // 非语音段出现，说明这一块语音到头了，先把块收口再继续
  if (s.type !== 'speech') flushBlock()

  if (s.type === 'speech') {
    const raw = path.join(work, `${no}-raw.mp3`)
    const fin = path.join(work, `${no}.mp3`)
    process.stdout.write(`${tag}  合成中…`)
    const r = tts(s.text, voice, rate, raw)
    if (!r.ok) {
      console.log('  ✗')
      console.error('  edge-tts 失败：' + r.err.split('\n').slice(-3).join(' | '))
      process.exit(1)
    }

    // 段首换台噪声（可用 s.transitionNoise=false 给大事件段单独关掉）
    const trans = s.transitionNoise === false ? 0 : transMs

    if (!mergeBlocks) {
      const okNorm = trans > 0 ? normalizeWithTransition(raw, fin, trans) : normalize(raw, fin)
      if (!okNorm) {
        console.log('  ✗ 转码失败')
        process.exit(1)
      }
      const d = duration(fin)
      totalChars += s.text.length
      ttsTotalMs += r.ms
      speechDur += d
      clips.push(fin)
      report.push({ tag, type: 'speech', chars: s.text.length, dur: d, ttsMs: r.ms, cached: !!r.cached, transMs: trans })
      console.log(`\r${tag}  ${fmt(d)}  ${s.text.length}字  ${r.cached ? '缓存' : '合成' + r.ms + 'ms'}${trans ? '  换台' + trans + 'ms' : ''}        `)
      continue
    }

    // ---- 合并模式 ----
    // 先按「纯语音」转码，噪声等整块拼好之后再加一次
    if (!normalize(raw, fin)) {
      console.log('  ✗ 转码失败')
      process.exit(1)
    }
    const dPlain = duration(fin)
    totalChars += s.text.length
    ttsTotalMs += r.ms
    speechDur += dPlain
    report.push({ tag, type: 'speech', chars: s.text.length, dur: dPlain, ttsMs: r.ms, cached: !!r.cached, transMs: 0, inBlock: true })
    console.log(`\r${tag}  ${fmt(dPlain)}  ${s.text.length}字  ${r.cached ? '缓存' : '合成' + r.ms + 'ms'}        `)

    // transitionNoise:false 的段（大事件）自成一块，且不给它加噪声
    const solo = s.transitionNoise === false
    if (solo) flushBlock()
    block.push({ fin, plainDur: dPlain, chars: s.text.length, trans: solo ? 0 : trans, no, tag })
    if (solo || block.length >= mergeBlocks) flushBlock()
    continue
  }

  if (s.type === 'music') {
    const src = path.resolve(dir, s.file)
    if (!fs.existsSync(src)) {
      console.log(`${tag}  ⚠ 缺失：${s.file}（已跳过）`)
      report.push({ tag, type: 'music', missing: true })
      continue
    }
    const fin = path.join(work, `${no}.mp3`)
    const gain = s.gain != null ? s.gain : -8
    const ok = run(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', src,
      '-af', `volume=${gain}dB`,
      '-ar', SR, '-ac', '1', '-c:a', 'libmp3lame', '-b:a', BR,
      fin
    ]).ok
    if (!ok) { console.log(`${tag}  ✗ 转码失败`); continue }
    const d = duration(fin)
    clips.push(fin)
    report.push({ tag, type: 'music', dur: d })
    console.log(`${tag}  ${fmt(d)}`)
    continue
  }

  if (s.type === 'gap') {
    const fin = path.join(work, `${no}.mp3`)
    if (!silence(fin, s.seconds || 1)) { console.log(`${tag}  ✗`); continue }
    clips.push(fin)
    report.push({ tag, type: 'gap', dur: s.seconds || 1 })
    console.log(`${tag}  ${(s.seconds || 1).toFixed(1)}s 静音`)
  }
}

// 收尾：最后一块语音也要落地
flushBlock()

if (!clips.length) {
  console.error('没有任何可用片段')
  process.exit(1)
}

// ---------- 拼接 ----------
const listFile = path.join(work, 'concat.txt')
fs.writeFileSync(listFile, clips.map(f => `file '${f.replace(/\\/g, '/')}'`).join('\n'), 'utf8')

const joined = path.join(work, 'joined.mp3')
process.stdout.write('拼接中…')
const jr = run(FFMPEG, [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'concat', '-safe', '0', '-i', listFile,
  '-c:a', 'libmp3lame', '-b:a', BR,
  joined
])
if (!jr.ok) {
  console.error('\n拼接失败：' + jr.err.split('\n')[0])
  process.exit(1)
}
const joinedDur = duration(joined)
console.log(`\r拼接完成  ${fmt(joinedDur)}            `)

// ---------- 干声 / 年代腔 ----------
const dryOut = path.join(outDir, `${year}-episode-dry.mp3`)
const agedOut = path.join(outDir, `${year}-episode-aged.mp3`)

process.stdout.write('输出干声…')
const dryMs = applyChain(joined, dryOut, DRY_CHAIN, '干声')
if (dryMs == null) process.exit(1)
console.log(`\r干声    ${path.basename(dryOut)}  ${fmt(duration(dryOut))}`)

let agedMs = null
if (!noAged) {
  process.stdout.write('套年代腔…')
  agedMs = applyChain(joined, agedOut, AGED_CHAIN, '年代腔')
  if (agedMs == null) process.exit(1)
  console.log(`\r年代腔  ${path.basename(agedOut)}  ${fmt(duration(agedOut))}  耗时${agedMs}ms`)
}

// ---------- 报告 ----------
const finalDur = duration(dryOut)
const cpm = totalChars && speechDur ? (totalChars / (speechDur / 60)) : 0
// 间奏 = 总时长 - 口播 - 静音。没有间奏的期数会因为 mp3 padding 算出 -0.06 这种小数，
// 不夹一下就会打印「间奏 -1分00秒」（真踩过）
const musicDur = Math.max(0, finalDur - speechDur - (report.filter(r => r.type === 'gap').reduce((a, r) => a + r.dur, 0)))

console.log('')
console.log('-'.repeat(74))
console.log(`总时长      ${fmt(finalDur)}   (${finalDur.toFixed(1)} s)`)
console.log(`  口播      ${fmt(speechDur)}   ${totalChars} 字`)
console.log(`  间奏      ${fmt(musicDur)}`)
console.log(`合成耗时    ${(ttsTotalMs / 1000).toFixed(1)} s`)
if (cpm) {
  console.log(`口播语速    ${cpm.toFixed(0)} 字/分钟`)
  const target = 900
  const need = Math.ceil(cpm * (target - finalDur) / 60)
  console.log(`补到 15 分钟 还差 ${fmt(Math.max(0, target - finalDur))}，` +
    (need > 0 ? `用口播补需约 ${need} 字` : `已达标`))
}
console.log(`文件大小    干声 ${(fs.statSync(dryOut).size / 1048576).toFixed(1)} MB` +
  (agedMs != null ? ` / 年代腔 ${(fs.statSync(agedOut).size / 1048576).toFixed(1)} MB` : ''))
console.log('-'.repeat(74))
console.log('分段明细')
report.forEach(r => {
  const d = r.dur ? fmt(r.dur) : '—'
  let extra = r.missing ? '缺失' : (r.chars ? `${r.chars}字` : '')
  if (r.type === 'block') extra = `${r.count} 段合并 · ${r.chars}字` + (r.transMs ? ` · 换台${r.transMs}ms` : '')
  console.log(`  ${r.tag.padEnd(22)}${d.padStart(9)}  ${extra}`)
})
console.log('')

const blockRows = report.filter(r => r.type === 'block')
const speechRows = report.filter(r => r.type === 'speech')
if (mergeBlocks) {
  console.log(`合并结果    语音段 ${speechRows.length} → 块 ${blockCount}` +
    `（每 ${mergeBlocks} 段一块），播放时换源/换台次数 ${speechRows.length} → ${blockCount} 次`)
  console.log('')
}

fs.writeFileSync(path.join(outDir, `${year}-report.json`), JSON.stringify({
  year, voice, rate, totalChars, duration: finalDur, cpm, ttsTotalMs, agedMs,
  transMs, mergeBlocks,
  blocks: blockCount,
  mergedBlocks: blockRows.length,
  speechSections: speechRows.length,
  report
}, null, 2), 'utf8')
