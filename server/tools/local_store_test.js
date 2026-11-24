#!/usr/bin/env node
/**
 * src/local_store.js 离线测试
 * ---------------------------
 * 这一层管的是「用户数据」：家庭码、台本记忆、事件流。它坏了不会让服务挂掉，
 * 但会悄悄丢数据或把家庭码换掉——比崩溃更难发现。所以这里把默认值、字段校验、
 * 原子写、白名单、按天切文件全部钉死。
 *
 * 用临时目录，不碰 server/data 里的真实家庭码。
 *
 * 用法：node tools/local_store_test.js
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const tmp = path.join(os.tmpdir(), 'tm-store-test-' + process.pid)
fs.rmSync(tmp, { recursive: true, force: true })
process.env.TIME_RADIO_DATA_DIR = tmp

const store = require('../src/local_store.js')
const STORE_PATH = require.resolve('../src/local_store.js')

let pass = 0
const fails = []
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); return }
  fails.push(name + (extra ? '  → ' + extra : ''))
  console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''))
}
function eq(a, b, name) {
  ok(a === b, name, 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a))
}

// 1. 默认值
{
  const m = store.getMemory()
  eq(m.year, 0, '默认 year=0')
  eq(m.remember, true, '默认 remember=true')
  eq(m.place, '', '默认 place 为空')
}

// 2. 写入与字段校验
{
  const m = store.patchMemory({ year: 1965, place: '南昌', craft: '纺织' })
  eq(m.year, 1965, '写 year')
  eq(m.place, '南昌', '写 place')
  ok(!!m.updatedAt, '写入带上 updatedAt')
  eq(store.getMemory().year, 1965, '重新读取仍是 1965')

  eq(store.patchMemory({ place: 'x'.repeat(40) }).place.length, 32, 'place 截断到 32')
  eq(store.patchMemory({ year: 1948 }).year, 1965, '1948 被忽略')
  eq(store.patchMemory({ year: 2031 }).year, 1965, '2031 被忽略')
  eq(store.patchMemory({ year: 1965.5 }).year, 1965, '非整数被忽略')
  eq(store.patchMemory({ remember: false }).remember, false, 'remember 可关闭')
}

// 3. 原子写不留半截文件
{
  const left = fs.readdirSync(tmp).filter(f => f.endsWith('.tmp'))
  eq(left.length, 0, '没有 .tmp 残留')
}

// 4. 家庭码：6 位、稳定、重启不变
{
  const a = store.getFamily()
  ok(/^\d{6}$/.test(a.code), '家庭码是 6 位数字', a.code)
  const b = store.getFamily()
  eq(b.code, a.code, '第二次取到同一个码')
  eq(b.createdAt, a.createdAt, 'createdAt 不变')

  delete require.cache[STORE_PATH]
  const again = require('../src/local_store.js')
  eq(again.getFamily().code, a.code, '重启后家庭码不变')
}

// 5. 事件白名单与按天切文件
{
  const now = new Date(2026, 10, 21, 10, 0, 0).getTime() // 本地时间 2026-11-21
  const r = store.appendEvents([
    { name: 'seg_play', i: 2, ts: 1700000000000 },
    { name: 'bad_name', i: 3 },
    { name: 'volume_up', meta: { from: 40, to: 55 } }
  ], now)
  eq(r.saved, 2, '白名单内 2 条')
  eq(r.ignored, 1, '白名单外 1 条')

  const file = path.join(tmp, 'events-2026-11-21.jsonl')
  ok(fs.existsSync(file), '按传入日期切文件', file)
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  eq(lines.length, 2, '落盘 2 行')
  eq(lines[0].name, 'seg_play', '第一行事件名')
  eq(lines[0].i, 2, '带 i')
  eq(lines[1].meta.to, 55, '带 meta')
  ok(!!lines[0].at, '自动补服务端时间 at')
}

// 6. 超大 meta 丢掉、事件本身保留
{
  const r = store.appendEvents([
    { name: 'seg_play', i: 0, meta: { s: 'x'.repeat(600) } }
  ], new Date(2026, 10, 22).getTime())
  eq(r.saved, 1, '事件仍保存')
  const e = JSON.parse(fs.readFileSync(path.join(tmp, 'events-2026-11-22.jsonl'), 'utf8').trim())
  eq(e.meta, undefined, '超过 512B 的 meta 被丢弃')
}

// 7. 非法输入
{
  eq(store.appendEvents(null).saved, 0, 'null 返回 saved=0')
  eq(store.appendEvents([]).saved, 0, '空数组返回 saved=0')
  eq(store.appendEvents('nope').saved, 0, '字符串返回 saved=0')
}

fs.rmSync(tmp, { recursive: true, force: true })

console.log('\n' + (fails.length ? '失败 ' + fails.length + ' 项' : '全部通过：' + pass + ' 项'))
if (fails.length) {
  fails.forEach(f => console.log('  - ' + f))
  process.exit(1)
}