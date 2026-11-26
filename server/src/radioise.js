#!/usr/bin/env node
/**
 * 年代腔音效链 —— 把一段干净的语音/音乐做成「1960 年代半导体收音机」
 *
 * 用法：
 *   node src/radioise.js <输入音频>            # 同目录产出 -dry.mp3 和 -aged.mp3
 *   node src/radioise.js <输入音频> --out <目录>
 *   node src/radioise.js <输入音频> --no-noise # 不加底噪
 *
 * 设计依据（D-04）：
 *   年代感来自「频带 + 底噪 + 轻失真」，不来自模型音色。
 *   所以 TTS 只要把字念清楚，剩下的交给这条 ffmpeg 链。
 *
 * 链路的每一步都在模拟一个真实的物理限制：
 *   highpass 300 / lowpass 3400  —— AM 中波广播的带宽只有 ~5kHz
 *   equalizer 1800Hz +3dB        —— 老收音机小喇叭的中频鼻音
 *   acompressor                  —— 广播端的自动增益（声音被「压平」）
 *   asoftclip tanh               —— 电子管/喇叭的软削波
 *   tremolo 0.35Hz               —— 轻微衰落（fading），像信号不稳
 *   anoisesrc pink               —— 底噪，安静时能听见的「沙沙」
 *   loudnorm                     —— 统一响度，方便盲测对比
 */

const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

// ---------- 找 ffmpeg ----------
// 不再写死本机盘符：优先 .env / 环境变量里的 FFMPEG，其次同目录的 ffprobe，最后 PATH。
// 部署机与同事机器的路径不同，写死 E:\ 只会在别人那里静默失败。
function candidates(name) {
  const list = []
  const env = process.env.FFMPEG || ''
  if (env) {
    const ext = process.platform === 'win32' ? '.exe' : ''
    list.push(path.join(path.dirname(env), name + ext))
    list.push(env)
  }
  list.push(name)
  return list
}

function findTool(name) {
  for (const c of candidates(name)) {
    try {
      const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 15000 })
      if (r.status === 0) return c
    } catch (e) { /* 继续试下一个 */ }
  }
  return null
}

const FFMPEG = findTool('ffmpeg')
if (!FFMPEG) {
  console.error('❌ 找不到 ffmpeg。请安装并把 ffmpeg 加进 PATH，或在环境变量 FFMPEG 里写完整路径。')
  process.exit(1)
}

// ---------- 滤镜链 ----------
// 2026-11-21 P0（FEATURES-V2 §6）：压缩 3.5→2、软削波 0.85→0.92、
// 颤音 0.12→0.05、响度 -16→-14 LUFS。目标是让老人听清，代价是年代感略淡。
const AGED_FULL =
  '[0:a]aformat=channel_layouts=mono,' +
  'highpass=f=300,lowpass=f=3400,' +
  'equalizer=f=1800:width_type=q:w=1.2:g=3,' +
  'acompressor=threshold=-20dB:ratio=2:attack=5:release=80,' +
  'asoftclip=type=tanh:threshold=0.92,' +
  'tremolo=f=0.35:d=0.05[voice];' +
  'anoisesrc=color=pink:amplitude=0.0035:sample_rate=44100[nz];' +
  '[voice][nz]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,' +
  'loudnorm=I=-14:TP=-1.5:LRA=11[out]'

const AGED_NO_NOISE =
  '[0:a]aformat=channel_layouts=mono,' +
  'highpass=f=300,lowpass=f=3400,' +
  'equalizer=f=1800:width_type=q:w=1.2:g=3,' +
  'acompressor=threshold=-20dB:ratio=2:attack=5:release=80,' +
  'asoftclip=type=tanh:threshold=0.92,' +
  'tremolo=f=0.35:d=0.05,' +
  'loudnorm=I=-14:TP=-1.5:LRA=11[out]'

// 老版本 ffmpeg 缺 asoftclip / tremolo 时的退路
const AGED_FALLBACK =
  '[0:a]aformat=channel_layouts=mono,' +
  'highpass=f=300,lowpass=f=3400,' +
  'equalizer=f=1800:width_type=q:w=1.2:g=3,' +
  'loudnorm=I=-14:TP=-1.5:LRA=11[out]'

const DRY =
  '[0:a]aformat=channel_layouts=mono,' +
  'loudnorm=I=-14:TP=-1.5:LRA=11[out]'

// ---------- 参数 ----------
const argv = process.argv.slice(2)
if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
  console.log(`
年代腔音效链

  node src/radioise.js <输入音频> [选项]

选项
  --out <目录>     输出目录（默认与输入同目录）
  --no-noise       不加底噪
  --dry-only       只产出干声，不做出年代腔

产出
  <名字>-dry.mp3   只有响度标准化（对照组）
  <名字>-aged.mp3  年代腔（实验组）
`)
  process.exit(0)
}

const input = path.resolve(argv[0])
if (!fs.existsSync(input)) {
  console.error('❌ 文件不存在：' + input)
  process.exit(1)
}

let outDir = path.dirname(input)
for (let i = 1; i < argv.length; i++) {
  if (argv[i] === '--out' && argv[i + 1]) outDir = path.resolve(argv[++i])
}
const dryOnly = argv.includes('--dry-only')
const noNoise = argv.includes('--no-noise')

fs.mkdirSync(outDir, { recursive: true })
const base = path.basename(input, path.extname(input))
const dryOut = path.join(outDir, base + '-dry.mp3')
const agedOut = path.join(outDir, base + '-aged.mp3')

// ---------- 执行 ----------
function run(outPath, filter) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input,
    '-filter_complex', filter,
    '-map', '[out]',
    '-ac', '1',
    '-ar', '44100',
    '-c:a', 'libmp3lame', '-b:a', '96k',
    outPath
  ]
  const r = spawnSync(FFMPEG, args, { encoding: 'utf8' })
  return { ok: r.status === 0, stderr: (r.stderr || '').trim() }
}

function probe(file) {
  const p = findTool('ffprobe')
  if (!p) return null
  const r = spawnSync(p, [
    '-v', 'error', '-show_entries', 'format=duration,size',
    '-of', 'default=nw=1:nk=1', file
  ], { encoding: 'utf8' })
  if (r.status !== 0) return null
  const [dur, size] = r.stdout.trim().split('\n')
  return { dur: parseFloat(dur), size: parseInt(size, 10) }
}

function report(label, file) {
  const info = probe(file)
  if (!info) {
    console.log(`  ${label}  ${path.basename(file)}`)
    return
  }
  const kb = (info.size / 1024).toFixed(0)
  const mm = Math.floor(info.dur / 60)
  const ss = (info.dur % 60).toFixed(1)
  console.log(`  ${label}  ${path.basename(file)}   ${mm}:${ss.padStart(4, '0')}  ${kb} KB`)
}

console.log('\n输入：' + input + '\n')

// 干声
let r = run(dryOut, DRY)
if (!r.ok) {
  console.error('❌ 干声生成失败：\n' + r.stderr)
  process.exit(1)
}
report('干声  ', dryOut)

if (!dryOnly) {
  let chain = noNoise ? AGED_NO_NOISE : AGED_FULL
  r = run(agedOut, chain)

  if (!r.ok) {
    console.warn('⚠  完整链路失败，退回简化链路（可能是 ffmpeg 版本较老）')
    console.warn('   ' + r.stderr.split('\n')[0])
    chain = AGED_FALLBACK
    r = run(agedOut, chain)
  }

  if (!r.ok) {
    console.error('❌ 年代腔生成失败：\n' + r.stderr)
    process.exit(1)
  }
  report('年代腔', agedOut)
}

console.log('\n完成。两条音轨响度已对齐（-14 LUFS），可以直接 A/B 盲测。\n')
