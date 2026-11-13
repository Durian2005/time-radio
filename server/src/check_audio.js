#!/usr/bin/env node
/**
 * 样音体检：把 samples/ 和 dist/ 下所有音频过一遍，挑出「文件存在但根本不能播」的。
 *
 * 为什么需要这个：
 *   2026-10-27 真机测试连着两轮在第 4 段失败，查了半天代码，
 *   最后发现是 ffmpeg 用 -ss 900 去截一个只有 892 秒的音频 —— 越过文件末尾，
 *   ffmpeg 不报错，只吐一个 358 字节的 mp3 头。文件在、大小不为 0、HTTP 200，
 *   但 BAM 拿到它只能报 errCode 0 / errMsg ""，看不出任何原因。
 *
 * 判据：
 *   · 小于 MIN_BYTES   → 空壳（多半是 -ss 越界或编码中断）
 *   · ffprobe/ffmpeg 读不出时长 → 容器损坏
 *   · 时长 < MIN_SEC   → 疑似截断（默认 0.5 秒）
 *
 * 用法：
 *   node tools/check_audio.js            # 体检 samples/ 与 dist/
 *   node tools/check_audio.js --fix-hint # 顺便打印出问题文件的重生成建议
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const MIN_BYTES = 4096
const MIN_SEC = 0.5

const FFMPEG = process.env.FFMPEG || 'ffmpeg'
const DIRS = ['samples', 'dist']

function walk(dir, out) {
  let names
  try { names = fs.readdirSync(dir) } catch (e) { return }
  for (const name of names) {
    const abs = path.join(dir, name)
    let st
    try { st = fs.statSync(abs) } catch (e) { continue }
    if (st.isDirectory()) walk(abs, out)
    else if (/\.(mp3|m4a|wav|aac)$/i.test(name)) out.push(abs)
  }
}

/** 用 ffmpeg 读时长（不依赖 ffprobe，本机只有 ffmpeg） */
function duration(file) {
  try {
    const out = execFileSync(FFMPEG, ['-hide_banner', '-i', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return parseDuration(out)
  } catch (e) {
    // ffmpeg 读文件信息时会以非 0 退出（因为没有输出文件），
    // 但 stderr 里已经有 Duration 了，所以这里必须继续解析
    const text = (e.stderr || '') + (e.stdout || '')
    return parseDuration(text)
  }
}

function parseDuration(text) {
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text || '')
  if (!m) return null
  return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3])
}

function fmt(sec) {
  if (sec == null) return '?'
  const m = Math.floor(sec / 60)
  const s = sec - m * 60
  return `${m}:${s.toFixed(2).padStart(5, '0')}`
}

const files = []
DIRS.forEach(d => walk(path.join(ROOT, d), files))
files.sort()

if (!files.length) {
  console.log('没找到音频文件')
  process.exit(0)
}

let badBytes = 0
let badDuration = 0
let badRead = 0
const rows = []

for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/')
  const size = fs.statSync(f).size
  const dur = size < MIN_BYTES ? null : duration(f)

  let status = 'ok'
  let why = ''
  if (size < MIN_BYTES) {
    status = 'EMPTY'
    why = `${size} 字节（< ${MIN_BYTES}）`
    badBytes++
  } else if (dur == null) {
    status = 'UNREAD'
    why = 'ffmpeg 读不出时长，容器可能损坏'
    badRead++
  } else if (dur < MIN_SEC) {
    status = 'SHORT'
    why = `只有 ${fmt(dur)}，疑似截断`
    badDuration++
  }

  rows.push({ rel, size, dur, status, why })
}

const W = Math.max(...rows.map(r => r.rel.length))
console.log('')
console.log('样音体检  目录: ' + DIRS.join(' / '))
console.log('='.repeat(W + 34))
for (const r of rows) {
  const mark = r.status === 'ok' ? '✓' : '✗'
  const kb = (r.size / 1024).toFixed(0).padStart(6) + 'KB'
  console.log(`${mark} ${r.rel.padEnd(W)}  ${kb}  ${fmt(r.dur).padStart(6)}  ${r.status === 'ok' ? '' : r.why}`)
}
console.log('='.repeat(W + 34))
console.log(`共 ${rows.length} 个文件，问题 ${badBytes + badDuration + badRead} 个` +
  (badBytes ? `（空壳 ${badBytes}` : '（空壳 0') +
  `，损坏 ${badRead}，过短 ${badDuration}）`)

if (badBytes || badDuration || badRead) {
  console.log('')
  console.log('常见成因：')
  console.log('  · ffmpeg -ss 越过源文件末尾 → 只输出 mp3 头，几百字节，不报错')
  console.log('    例如源只有 892 秒，却用 -ss 900 去截')
  console.log('  · 编码过程被打断（Ctrl+C / 磁盘满）→ 文件留下但时长不足')
  console.log('  · 用 ffmpeg -i 确认源文件时长，再把 -ss 控制在 (总长 - 片段长) 以内')
  process.exit(1)
}
