#!/usr/bin/env node
/**
 * src/family_plan.js 离线测试（C-1）
 * ----------------------------------
 * 这一层决定「家人的留言以什么形状、插在时间线的哪个位置」。
 * 它坏了不会崩：节目照播，只是留言永远轮不到——这正是最难发现的一类坏法。
 *
 * 所以这里钉死四件事：段形状对齐 §4.2、插在最前面、一天最多 1 条、
 * 以及「插入」≠「已听」（红线）。
 *
 * 用法：node tools/family_plan_test.js
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const tmp = path.join(os.tmpdir(), 'tm-fplan-test-' + process.pid)
fs.rmSync(tmp, { recursive: true, force: true })
process.env.TIME_RADIO_DATA_DIR = tmp

const fapi = require('../src/family_api.js')
const fplan = require('../src/family_plan.js')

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

const V = (id, from, dur) => ({ id, from, durSec: dur, createdAt: '2026-12-02T10:00:00+08:00' })
const TL = [
  { type: 'archive', name: '开场与报时', url: '/media/dist/archive/a1.mp3', dur: 84.5 },
  { type: 'live', name: '小事件一' },
  { type: 'music', name: '年代音乐一', url: '/media/dist/music/m1.mp3', dur: 38 }
]

console.log('\n[A] 段形状（对齐 FEATURES-V2 §4.2）')
{
  const s = fplan.buildFamilySegment(V('a1b2c3d4', 'daughter', 28.4), 'tok123')
  eq(s.type, 'family', 'type 是 family')
  eq(s.name, '女儿留言', 'name 是「身份 + 留言」')
  eq(s.url, '/voice/a1b2c3d4-intro.mp3?t=tok123', 'url 指向引入语地址并带令牌（小程序发不了自定义头）')
  eq(s.dur, 28, '时长四舍五入')
  eq(s.from, '女儿', '带身份中文标签')
  eq(s.ask, true, '带 ask 标记（§3.5 播前确认要用）')
  eq(s.voiceId, 'a1b2c3d4', '带 voiceId，便于回写插入状态')

  const noTok = fplan.buildFamilySegment(V('deadbeef', 'son', 10), '')
  eq(noTok.url, '/voice/deadbeef-intro.mp3', '没有令牌时不拼 ?t=')

  const noDur = fplan.buildFamilySegment({ id: 'ffffffff', from: 'grandchild' }, 't')
  eq(noDur.dur, 0, '缺时长时给 0，不给 undefined')
  eq(noDur.from, '孙辈', '孙辈标签正确')

  const unknown = fplan.buildFamilySegment({ id: 'eeeeeeee', from: 'nobody' }, '')
  eq(unknown.from, '家人', '不认识的身份兜底为「家人」')
}

console.log('\n[B] 插入位置与数量')
{
  const r1 = fplan.insertFamilySegments(TL, { voices: [V('a1b2c3d4', 'daughter', 30)], token: 't' })
  eq(r1.items.length, TL.length + 1, '插了一条')
  eq(r1.items[0].type, 'family', '插在第 0 位（第一段之前）')
  eq(r1.insertedIds.length, 1, '返回被插入的 id')
  eq(r1.insertedIds[0], 'a1b2c3d4', 'id 对得上')

  eq(TL.length, 3, '原数组没被改动（纯函数）')
  eq(TL[0].type, 'archive', '原数组第 0 段还是 archive')

  // 序号重排
  const idx = r1.items.map(x => x.i)
  eq(JSON.stringify(idx), JSON.stringify([0, 1, 2, 3]), '段号从 0 连续重排')

  // 一天最多 1 条
  const many = [V('11111111', 'son', 5), V('22222222', 'daughter', 6), V('33333333', 'grandchild', 7)]
  const r2 = fplan.insertFamilySegments(TL, { voices: many, token: 't' })
  eq(r2.insertedIds.length, 1, '默认一天只插 1 条，其余排队')
  eq(r2.items.filter(x => x.type === 'family').length, 1, '时间线里只有 1 条 family 段')

  const r3 = fplan.insertFamilySegments(TL, { voices: many, token: 't', maxPerDay: 2 })
  eq(r3.insertedIds.length, 2, 'maxPerDay 可覆盖')

  const r4 = fplan.insertFamilySegments(TL, { voices: [], token: 't' })
  eq(r4.items.length, TL.length, '没有留言时原样返回')
  eq(r4.insertedIds.length, 0, '没有留言时没有插入记录')

  // 插到第二段之后的位置（留给以后调顺序）
  const r5 = fplan.insertFamilySegments(TL, { voices: [V('a1b2c3d4', 'son', 9)], token: 't', position: 'after-first' })
  eq(r5.items[1].type, 'family', 'position=after-first 时插在第 1 位')

  // 空时间线也能插
  const r6 = fplan.insertFamilySegments([], { voices: [V('a1b2c3d4', 'son', 9)], token: 't' })
  eq(r6.items.length, 1, '空时间线插一条也不报错')

  // 回归：不得改写调用方传入的原数组元素（浅拷贝陷阱）
  // 旧实现 list.slice() 后直接 it.i = i，会连原数组元素的 i 一起改掉（纯函数承诺被破坏）。
  const src = [{ type: 'archive', i: 0 }, { type: 'live', i: 1 }]
  const rr = fplan.insertFamilySegments(src, { voices: [V('a1b2c3d4', 'son', 9)], token: 't' })
  eq(src[0].i, 0, '原数组元素 i 未被改写（第一段）')
  eq(src[1].i, 1, '原数组元素 i 未被改写（第二段）')
  ok(rr.items[1] !== src[0], '返回的时间线段是新对象，不复用原数组引用')
}

console.log('\n[C] 红线：插入 ≠ 已听')
{
  const s = fplan.buildFamilySegment(V('a1b2c3d4', 'daughter', 30), 't')
  const keys = Object.keys(s)
  ;['played', 'listened', 'heard', 'playedAt', 'listenedAt'].forEach(k => {
    ok(keys.indexOf(k) < 0, '段字段不含 ' + k)
  })
  ok(keys.indexOf('voiceId') >= 0, '但保留 voiceId（用于标记已插入）')
}

console.log('\n[D] planOnce + commit（接真存储）')
{
  eq(fplan.planOnce({ items: TL }).insertedIds.length, 0, '存储里没有留言时什么都不插')

  fapi.saveVoice(Buffer.from('voice-one'), 'audio/webm', 20, 'daughter')
  fapi.saveVoice(Buffer.from('voice-two'), 'audio/mp4', 30, 'son')

  const p1 = fplan.planOnce({ items: TL })
  eq(p1.insertedIds.length, 1, '有留言时插 1 条')
  eq(p1.items[0].type, 'family', '插在最前面')
  ok(/^\/voice\/[a-f0-9]{8}-intro\.mp3\?t=/.test(p1.items[0].url), 'url 带老人令牌且指向引入语地址')

  // 还没 commit，下次还能取到（说明"取"和"标记"是分开的，不会丢留言）
  eq(fplan.planOnce({ items: TL }).insertedIds.length, 1, '未 commit 前仍可取到同一条')

  eq(fplan.commit(p1.insertedIds), 1, 'commit 返回标记条数')
  eq(fplan.planOnce({ items: TL }).insertedIds.length, 1, '剩下的那条还能插')

  const rest = fplan.planOnce({ items: TL })
  fplan.commit(rest.insertedIds)
  eq(fplan.planOnce({ items: TL }).insertedIds.length, 0, '全部插入后就没了')

  // 再次确认红线：落盘里只有 insertedAt
  const meta = JSON.parse(fs.readFileSync(fapi.META_FILE, 'utf8'))
  ok(meta.voices.every(v => !!v.insertedAt), '两条留言都标记了 insertedAt')
  ok(meta.voices.every(v => !v.playedAt && !v.played && !v.listenedAt), '没有任何"已听"字段')

  // C-3a：拼好主持人引入语之后，family 段应该指向「引入语 + 留言」那一段
  const pv = fapi.saveVoice(Buffer.from('with-intro'), 'audio/webm', 5, 'daughter')
  const segBefore = fplan.buildFamilySegment({ id: pv.id, from: 'daughter', durSec: 5 }, 'tok')
  eq(segBefore.withIntro, false, '还没拼引入语时 withIntro=false（只是快照）')
  eq(segBefore.url, '/voice/' + pv.id + '-intro.mp3?t=tok', '还没拼时 URL 也指向引入语地址，由路由补拼')

  fs.writeFileSync(path.join(fapi.VOICE_DIR, pv.id + '-intro.mp3'), Buffer.from('x'))
  const segAfter = fplan.buildFamilySegment({ id: pv.id, from: 'daughter', durSec: 5 }, 'tok')
  eq(segAfter.withIntro, true, '拼好后 withIntro=true')
  eq(segAfter.url, '/voice/' + pv.id + '-intro.mp3?t=tok', '拼好后 url 指向引入语版本')
}

fs.rmSync(tmp, { recursive: true, force: true })

console.log('\n' + '-'.repeat(60))
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项 / 通过 ' + pass + ' 项')
  fails.forEach(f => console.log('  · ' + f))
  process.exit(1)
}
console.log('全部通过：' + pass + ' 项')
