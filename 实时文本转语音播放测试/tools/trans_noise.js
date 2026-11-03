#!/usr/bin/env node
/**
 * 段首「换台噪声」
 * ----------------
 * 解决的是这个数：预取之后两段之间仍有 350–430ms 的空档（本地文件起播的固定成本）。
 * 技术上是 BAM 起播开销，消不掉。但产品上可以改性质 ——
 * 让这 0.2 秒听起来是「收音机正在换台」，而不是「卡了一下」。
 *
 * 做法：在语音前面接一小段带通粉噪（300–3400Hz，和 AM 中波同一个带宽），
 * 再让语音淡入 0.12 秒盖上去。听感是「沙——」然后人声进来。
 *
 * 用法
 *   node tools/trans_noise.js <输入.mp3> [毫秒=200] [-o 输出.mp3]
 *   node tools/trans_noise.js samples/1962-script.mp3 150 -o samples/trans/n150.mp3
 *
 * 参数可调（都在下面 AMP / BAND 里）：
 *   AMP 噪声音量，0.03 偏轻、0.05 中等、0.08 明显
 *   BAND 带宽，越窄越"远"，300–3400 是中波的真实带宽
 */

const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const AMP = 0.05
const SR = 44100

function findFfmpeg() {
  const c = [process.env.FFMPEG_BIN, 'E:\\ffmpeg\\bin\\ffmpeg.exe', 'E:/ffmpeg/bin/ffmpeg.exe', 'ffmpeg'].filter(Boolean)
  for (const p of c) {
    const r = spawnSync(p, ['-version'], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0) return p
  }
  return null
}

const FFMPEG = findFfmpeg()

// ---------- 参数 ----------
const argv = process.argv.slice(2)
let input = null
let out = null
let ms = 200

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '-o' || a === '--out') { out = argv[++i]; continue }
  if (/^\d+$/.test(a)) { ms = parseInt(a, 10); continue }
  if (!input) input = a
}

if (!input) {
  console.error('用法：node tools/trans_noise.js <输入.mp3> [毫秒=200] [-o 输出.mp3]')
  process.exit(1)
}
if (!fs.existsSync(input)) {
  console.error('找不到输入文件：' + input)
  process.exit(1)
}
if (!FFMPEG) {
  console.error('找不到 ffmpeg（可用环境变量 FFMPEG_BIN 指定）')
  process.exit(1)
}

const sec = Math.max(0.06, ms / 1000)
const fadeOutAt = Math.max(0, sec - 0.06).toFixed(3)
if (!out) {
  const dir = path.dirname(input)
  const base = path.basename(input, path.extname(input))
  out = path.join(dir, base + '-trans' + ms + '.mp3')
}
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })

// 噪声段：粉噪 → 限带 → 淡入淡出 → 截到 ms
// 语音段：淡入 0.12 秒，让"沙——"之后人声是盖上来而不是硬切
// 两段 concat，再统一响度（-16 LUFS，与整期一致）
const CHAIN = [
  `anoisesrc=color=pink:amplitude=${AMP}:sample_rate=${SR}:seed=20261027,`,
  'highpass=f=300,lowpass=f=3400,',
  `afade=t=in:st=0:d=0.03,afade=t=out:st=${fadeOutAt}:d=0.06,`,
  `atrim=0:${sec.toFixed(3)},aformat=sample_rates=${SR}:channel_layouts=mono[nz];`,
  `[0:a]aformat=sample_rates=${SR}:channel_layouts=mono,afade=t=in:st=0:d=0.12[voice];`,
  '[nz][voice]concat=n=2:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=11[out]'
].join('')

const t0 = Date.now()
const r = spawnSync(FFMPEG, [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-i', input,
  '-filter_complex', CHAIN,
  '-map', '[out]',
  '-ar', String(SR), '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k',
  out
], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })

if (r.status !== 0) {
  console.error('失败：' + (r.stderr || '').split('\n')[0])
  process.exit(1)
}

function dur(f) {
  const p = spawnSync(FFMPEG, ['-hide_banner', '-i', f], { encoding: 'utf8', windowsHide: true })
  const m = /Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/.exec(p.stderr || '')
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+('0.' + m[4])) : 0
}

const before = dur(input)
const after = dur(out)

console.log('')
console.log('段首换台噪声   ' + ms + 'ms · 振幅 ' + AMP)
console.log('  输入  ' + input + '  ' + before.toFixed(2) + 's')
console.log('  输出  ' + out + '  ' + after.toFixed(2) + 's')
console.log('  增量  +' + (after - before).toFixed(2) + 's   耗时 ' + (Date.now() - t0) + 'ms')
console.log('')
