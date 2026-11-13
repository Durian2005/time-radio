#!/usr/bin/env node
/**
 * 可播清单生成器
 * --------------
 * 扫 dist/ 下所有成品，合成 dist/manifest.json，供 pages/play 拉取。
 *
 * 为什么要有清单：
 *   播放页如果把集数、文件名、时长硬编码在 js 里，每生成一期就要改一次页面 ——
 *   改页面 = 动代码 = 要重新编译上传，而多生成一期本来是纯素材动作。
 *   清单把「有哪些可播的」从代码里摘出来，页面只管播放。
 *
 * 用法
 *   node tools/build_manifest.js
 *
 * 时长来源（依次尝试）：
 *   1. dist/<year>-report.json 的 duration —— 生成时就算好了，最准
 *   2. ffmpeg -i 读头信息 —— 兜底（本机无 ffprobe）
 *   3. 拿不到就写 null，页面显示「—」，不影响播放
 */

const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, 'dist')

function findFfmpeg() {
  const candidates = [
    process.env.FFMPEG_BIN,
    'E:\\ffmpeg\\bin\\ffmpeg.exe',
    'E:/ffmpeg/bin/ffmpeg.exe',
    'ffmpeg'
  ].filter(Boolean)
  for (const c of candidates) {
    const r = spawnSync(c, ['-version'], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0) return c
  }
  return null
}

const FFMPEG = findFfmpeg()

function probeDuration(file) {
  if (!FFMPEG) return null
  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', file], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024
  })
  const m = /Duration:\s*(\d+):(\d+):(\d+)\.(\d+)/.exec(r.stderr || '')
  if (!m) return null
  return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + (+('0.' + m[4]))
}

function mmss(sec) {
  if (sec == null) return '—'
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return m + ':' + String(s).padStart(2, '0')
}

function mb(bytes) {
  return (bytes / 1048576).toFixed(1) + ' MB'
}

function readReport(year) {
  const f = path.join(DIST, year + '-report.json')
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch (e) {
    return null
  }
}

const VARIANT_LABEL = { aged: '年代腔', dry: '干声' }

if (!fs.existsSync(DIST)) {
  console.error('找不到 dist/ 目录 —— 先用 node tools/build_episode.js episodes/<年> 生成一期')
  process.exit(1)
}

const files = fs.readdirSync(DIST).filter(f => /^\d{4}-episode(?:-[a-z]+)?\.mp3$/i.test(f))

if (!files.length) {
  console.error('dist/ 里没有成品 mp3')
  process.exit(1)
}

const episodes = []
for (const f of files) {
  const abs = path.join(DIST, f)
  const stat = fs.statSync(abs)
  const m = /^(\d{4})-episode(?:-([a-z]+))?\.mp3$/i.exec(f)
  const year = parseInt(m[1], 10)
  const variant = (m[2] || 'dry').toLowerCase()

  const report = readReport(year)
  let duration = null
  if (report && variant === 'dry' && report.duration) duration = report.duration
  else duration = probeDuration(abs)

  episodes.push({
    id: year + '-' + variant,
    year,
    variant,
    title: year + ' 年 · ' + (VARIANT_LABEL[variant] || variant),
    file: f,
    path: '/media/dist/' + encodeURIComponent(f),
    duration,
    durationText: mmss(duration),
    size: stat.size,
    sizeText: mb(stat.size),
    chars: report ? report.totalChars || null : null,
    voice: report ? report.voice || null : null,
    rate: report ? report.rate || null : null,
    // 台本是否还是占位稿 —— 由调用方自己判断，这里只如实记录来源
    fromReport: !!(report && variant === 'dry')
  })
}

// 同一年：年代腔排前面（那才是听到耳朵里的版本）
episodes.sort((a, b) => a.year - b.year || (a.variant === 'aged' ? -1 : 1))

const manifest = {
  generatedAt: new Date().toISOString(),
  note: '本清单由 tools/build_manifest.js 生成，不要手改；重新生成会自动覆盖',
  total: episodes.length,
  episodes
}

const out = path.join(DIST, 'manifest.json')
fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

// ---------- 自检：清单里的路径真的能取到文件吗 ----------
let bad = 0
for (const e of episodes) {
  const p = path.join(DIST, e.file)
  if (!fs.existsSync(p) || fs.statSync(p).size !== e.size) {
    console.error('  ✗ 校验失败：' + e.file)
    bad++
  }
}

console.log('')
console.log('可播清单已生成  ' + path.relative(ROOT, out))
console.log('-'.repeat(66))
episodes.forEach(e => {
  console.log(
    '  ' + e.title.padEnd(18) +
    e.durationText.padStart(7) +
    e.sizeText.padStart(9) +
    (e.voice ? '  ' + e.voice : '') +
    (e.fromReport ? '' : '  (时长来自 ffmpeg 探测)')
  )
})
console.log('-'.repeat(66))
console.log('  共 ' + episodes.length + ' 个成品' + (bad ? '，' + bad + ' 个校验失败' : '，校验通过'))
console.log('  ffmpeg  ' + (FFMPEG || '未找到（时长兜底不可用）'))
console.log('')
console.log('  播放页地址：http://<你的内网IP>:7799/media/dist/<文件名>')
console.log('')
