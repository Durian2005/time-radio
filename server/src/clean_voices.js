#!/usr/bin/env node
/**
 * 清理旧留言（磁盘增长治理）
 * --------------------------
 * 留言文件在 server/data/voices/，每条 1–2 个（原文 + 引入语版本）。
 * 服务跑着时，sweep() 每次上传/列表都会顺手清一次；
 * 这个脚本给"服务没起、或者想手动扫一遍"的场景用。
 *
 * 用法：
 *   node src/clean_voices.js            只统计，不删（默认，安全）
 *   node src/clean_voices.js --yes      真的删
 *
 * 只清「已发出 / 已过期 / 没能送出」且超过保留天数的；排队中的不碰。
 */
const fs = require('fs')
const fapi = require('./family_api')

const YES = process.argv.includes('--yes')
const DAYS = parseInt(process.env.VOICE_RETAIN_DAYS || '7', 10)

const meta = fs.existsSync(fapi.META_FILE)
  ? JSON.parse(fs.readFileSync(fapi.META_FILE, 'utf8'))
  : { voices: [], tokens: [] }

const cutoff = Date.now() - DAYS * 24 * 3600 * 1000
const going = meta.voices.filter(v => {
  const st = fapi.voiceStatus(v)
  const created = Date.parse(v.createdAt || '') || 0
  return (st === 'aired' || st === 'expired' || st === 'dropped') && created && created < cutoff
})

let bytes = 0
for (const v of going) {
  for (const f of fapi.filesOfVoice(v)) {
    try { bytes += fs.statSync(f).size } catch (e) {}
  }
}

const all = fs.existsSync(fapi.VOICE_DIR) ? fs.readdirSync(fapi.VOICE_DIR) : []
console.log('  data/voices: ' + all.length + ' 个文件')
console.log('  保留天数:   ' + DAYS + ' 天')
console.log('  可清理:     ' + going.length + ' 条留言，约 ' + Math.round(bytes / 1024) + ' KB')
going.slice(0, 10).forEach(v => {
  console.log('    - ' + v.id + '  ' + v.from + '  ' + String(v.createdAt).slice(0, 10) + '  ' + fapi.voiceStatus(v))
})

if (!going.length) {
  console.log('  没有可清理的。')
  process.exit(0)
}
if (!YES) {
  console.log('')
  console.log('  这是预演。真的删请加 --yes：')
  console.log('    node src/clean_voices.js --yes')
  process.exit(0)
}

const n = fapi.purgeVoices({ retainDays: DAYS })
console.log('  已清理 ' + n + ' 条留言（文件与元数据）')
