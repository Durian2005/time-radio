#!/usr/bin/env node
/**
 * 素材归集：把本机已生成好的 dist/ 与 samples/ 拷到 server/ 下的标准位置。
 *
 *   node src/pack_assets.js <素材源目录>
 *   ASSETS_SRC=<素材源目录> node src/pack_assets.js   # 源目录含中文时用这个更稳
 *
 * 源目录是「包含 dist/ 和 samples/ 的那一层」，由调用方传入，脚本里不写死任何本机路径。
 * 只补齐、不覆盖已有文件，重复跑是安全的。episodes/ 的 json 已在版本库里，这里不动。
 * 归集完成后会打印上传命令，服务器地址由使用者自己填。
 */
const fs = require('fs')
const path = require('path')

const src = process.argv[2] || process.env.ASSETS_SRC
if (!src) {
  console.error('用法: node src/pack_assets.js <素材源目录>')
  console.error('  或: ASSETS_SRC=<素材源目录> node src/pack_assets.js')
  console.error('源目录里应有 dist/ 与 samples/ 两个子目录')
  process.exit(1)
}

const DEST = path.resolve(__dirname, '..')
const ROOT = path.resolve(src)

// 不用 fs.cpSync：Windows + 中文源路径下它会让 Node 静默退出（实测 exit 127）。
// 逐文件复制还有个好处：能精确控制「只补齐、不覆盖」，并报出跳过数。
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true })
  let added = 0, skipped = 0
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (!e.isFile() && !e.isDirectory()) continue
    const s = path.join(from, e.name)
    const d = path.join(to, e.name)
    if (e.isDirectory()) {
      const sub = copyTree(s, d)
      added += sub.added; skipped += sub.skipped
    } else if (fs.existsSync(d)) {
      skipped++
    } else {
      fs.copyFileSync(s, d)
      added++
    }
  }
  return { added, skipped }
}

function count(dir) {
  let n = 0, bytes = 0
  if (!fs.existsSync(dir)) return { n, bytes }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      const sub = count(p)
      n += sub.n; bytes += sub.bytes
    } else if (e.isFile()) {
      n++; bytes += fs.statSync(p).size
    }
  }
  return { n, bytes }
}

let any = false
for (const name of ['dist', 'samples']) {
  const from = path.join(ROOT, name)
  const to = path.join(DEST, name)
  if (!fs.existsSync(from)) {
    console.warn('[跳过] 源目录缺少 ' + name + '/：' + from)
    continue
  }
  const r = copyTree(from, to)
  const c = count(to)
  console.log('[就位] server/' + name + '/  新增 ' + r.added + ' 个, 跳过已有 ' + r.skipped +
    ' 个, 合计 ' + c.n + ' 个文件 / ' + (c.bytes / 1048576).toFixed(1) + ' MB')
  any = true
}

if (!fs.existsSync(path.join(DEST, 'samples', 'fallback', 'fallback.mp3'))) {
  console.warn('[提醒] 缺少 samples/fallback/fallback.mp3 —— live 合成失败时 /audio/_fallback.mp3 会返回 404')
}

if (any) {
  console.log('\n上传到服务器（服务器地址自己填，不要写进仓库）：')
  console.log('  tar -czf assets.tar.gz -C server dist samples')
  console.log('  scp assets.tar.gz <user>@<server>:/path/to/')
  console.log('  # 服务器上，在 server/ 目录里：tar -xzf assets.tar.gz')
}
