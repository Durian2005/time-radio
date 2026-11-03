#!/usr/bin/env node
/**
 * 把 tools/llm.js 里内嵌的稿子导出成可读文档（稿子-16篇.md）。
 *
 * 为什么要有这个：稿子是写在 llm.js 的 MOCK_POOL 数组里的（不是独立文件），
 * 想给老师看、想贴进论文附录、想核对字数都看不见。导出一次即可。
 *
 * 用法：node tools/export_scripts.js
 */
const fs = require('fs')
const path = require('path')
const { MOCK_POOL } = require('./llm.js')

const RATE = 4.69           // 实测语速：字/秒（222 字 = 47.34 秒）
const OUT = path.join(__dirname, '..', '稿子-16篇.md')

const lines = []
lines.push('# 模拟「文档 → 语音」用的 ' + MOCK_POOL.length + ' 篇稿子')
lines.push('')
lines.push('> 来源：`tools/llm.js` 的 `MOCK_POOL` 数组（内嵌在代码里，不是独立文件）。')
lines.push('> 取稿方式是**发牌式**（一副牌发完再洗新的），所以连续两轮各 8 段之间**不重复**。')
lines.push('> 时长按实测语速 4.69 字/秒折算，仅作参考。')
lines.push('')
lines.push('| # | 字数 | 约时长 | 首句 |')
lines.push('|---|---|---|---|')
MOCK_POOL.forEach((t, i) => {
  lines.push('| ' + (i + 1) + ' | ' + t.length + ' | ' + (t.length / RATE).toFixed(1) + ' 秒 | ' + t.slice(0, 16) + '… |')
})
lines.push('')
lines.push('---')
lines.push('')
MOCK_POOL.forEach((t, i) => {
  lines.push('## ' + (i + 1) + '.　' + t.slice(0, 14) + '…')
  lines.push('')
  lines.push('*' + t.length + ' 字 · 约 ' + (t.length / RATE).toFixed(0) + ' 秒*')
  lines.push('')
  lines.push(t)
  lines.push('')
})
const total = MOCK_POOL.reduce((a, t) => a + t.length, 0)
lines.push('---')
lines.push('')
lines.push('合计 **' + MOCK_POOL.length + ' 篇 / ' + total + ' 字 / 约 ' + (total / RATE / 60).toFixed(1) + ' 分钟**。')
lines.push('')

fs.writeFileSync(OUT, lines.join('\n'), 'utf8')
console.log('已写入  ' + OUT)
console.log('         ' + (fs.statSync(OUT).size / 1024).toFixed(1) + ' KB，' +
  MOCK_POOL.length + ' 篇，共 ' + total + ' 字，约 ' + (total / RATE / 60).toFixed(1) + ' 分钟')
