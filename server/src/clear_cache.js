#!/usr/bin/env node
/**
 * 清空 TTS 磁盘缓存（tools/.tts-cache/*.mp3）
 *
 * 为什么需要它：
 *   缓存 key = sha1(engine|voice|rate|text)，跨进程持久。同一篇稿子第二次合成
 *   会直接命中磁盘文件，synthMs 变成 0–8ms。
 *   演示时台上说「现在现场合成这一段」，如果缓存是热的，观众看到的是 0ms ——
 *   那不是错，但也不诚实。**演示前清一次，让 8 段都是真合成（每段约 2.3 秒，
 *   相对 84–210 秒的缓冲窗口有 30–90 倍余量）。**
 *
 * 用法：
 *   node tools/clear_cache.js            只扫描，列出会删什么（默认，安全）
 *   node tools/clear_cache.js --yes      真的删
 *
 * 只删 .tts-cache 下的 *.mp3，不碰任何其它目录。合成产物可随时重建。
 */
const fs = require('fs')
const path = require('path')

const CACHE = path.join(__dirname, '.tts-cache')
const CONFIRM = process.argv.includes('--yes')

if (!fs.existsSync(CACHE)) {
  console.log('缓存目录不存在：' + CACHE)
  process.exit(0)
}

const all = fs.readdirSync(CACHE)
const mp3 = all.filter(f => f.toLowerCase().endsWith('.mp3'))
const others = all.filter(f => !f.toLowerCase().endsWith('.mp3'))

let bytes = 0
const rows = []
for (const f of mp3) {
  const p = path.join(CACHE, f)
  const st = fs.statSync(p)
  bytes += st.size
  rows.push({ f, kb: Math.round(st.size / 1024), at: new Date(st.mtime) })
}
rows.sort((a, b) => a.at - b.at)

console.log('缓存目录  ' + CACHE)
console.log('mp3 文件  ' + mp3.length + ' 个，共 ' + (bytes / 1024 / 1024).toFixed(1) + ' MB')
if (others.length) console.log('其它文件  ' + others.length + ' 个（不动）')
console.log('')

if (!mp3.length) {
  console.log('缓存已经是空的 —— 下次播放每段都会真合成。')
  process.exit(0)
}

// 只列最近 5 个和最老 2 个，避免刷屏
const show = rows.length > 7 ? rows.slice(0, 2).concat([null]).concat(rows.slice(-5)) : rows
for (const r of show) {
  if (!r) { console.log('   … 中间省略 ' + (rows.length - 7) + ' 个 …'); continue }
  console.log('  ' + r.at.toLocaleString('zh-CN', { hour12: false }) + '  ' +
    String(r.kb).padStart(5) + 'KB  ' + r.f)
}

if (!CONFIRM) {
  console.log('')
  console.log('以上只是扫描，没有删任何东西。')
  console.log('确认要清，加 --yes 重跑：  node tools/clear_cache.js --yes')
  process.exit(0)
}

let n = 0
for (const r of rows) {
  try { fs.unlinkSync(path.join(CACHE, r.f)); n++ } catch (e) { console.log('删不掉 ' + r.f + '：' + e.message) }
}
console.log('')
console.log('已删除 ' + n + ' 个文件。')
console.log('')
console.log('⚠ 必须重启调度器！')
console.log('   调度器内存里记着每段的 key，文件删了它会继续发 /audio/<key>.mp3，')
console.log('   结果是 404 —— 播到那一段就断。')
console.log('   步骤：Ctrl+C 关掉调度器窗口 → 重新 node tools\\gen_scheduler.js 7797')
console.log('')
console.log('之后每段都会真合成（约 2.3 秒/段，在 84–210 秒的缓冲窗口内，余量 30–90 倍）。')
