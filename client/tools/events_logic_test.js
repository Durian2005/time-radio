#!/usr/bin/env node
/**
 * pages/common/events.js 离线测试
 * --------------------------------
 * 事件流是「播放之外的旁路」：它出问题不能影响播放，但也正因为旁路，
 * 出错了没人看得见。所以这里把缓冲、批量、上限、失败保留、停止后不再收
 * 这几条全部钉死。
 *
 * 用法：node tools/events_logic_test.js
 */

const { createEventQueue } = require('../pages/common/events.js')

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

function tick() {
  return new Promise(r => setTimeout(r, 0))
}

;(async () => {
  // 1. 基本入队
  {
    const q = createEventQueue({ send: () => Promise.resolve(), getHost: () => 'http://h', flushMs: 0 })
    eq(q.add('seg_play', { i: 3 }), true, '合法事件返回 true')
    eq(q.size(), 1, '入队 1 条')

    await q.flush()
    eq(q.size(), 0, '发送成功后清空')
    eq(q.stats().sent, 1, '统计 sent=1')
    eq(q.add('', {}), false, '空事件名被拒')
  }

  // 2. 批量触发
  {
    const calls = []
    const q = createEventQueue({
      send: (url, body) => { calls.push({ url, body }); return Promise.resolve() },
      getHost: () => 'http://h', maxBatch: 2, flushMs: 0
    })
    q.add('seg_play', { i: 0 })
    q.add('seg_skip', { i: 1 })
    await tick()
    eq(calls.length, 1, '凑满 2 条立即发一次')
    eq(calls[0].body.events.length, 2, '一次带 2 条')
    eq(calls[0].url, 'http://h/events', '发到 /events')
    eq(q.size(), 0, '发完清空')
  }

  // 3. 失败保留
  {
    let n = 0
    const q = createEventQueue({
      send: () => { n++; return Promise.reject(new Error('boom')) },
      getHost: () => 'http://h', maxBatch: 10, flushMs: 0
    })
    q.add('seg_play', { i: 0 })
    await q.flush()
    eq(q.size(), 1, '失败后事件仍在队列')
    eq(q.stats().failed, 1, '统计 failed=1')
    await q.flush()
    eq(n, 2, '下次 flush 会再试')
  }

  // 4. 上限丢最旧
  {
    const q = createEventQueue({
      send: () => Promise.resolve(), getHost: () => 'http://h',
      maxBatch: 99, maxBuffer: 3, flushMs: 0
    })
    for (let i = 0; i < 5; i++) q.add('seg_play', { i })
    eq(q.size(), 3, '缓冲上限 3')
    eq(q.stats().dropped, 2, '丢弃 2 条最旧的')
  }

  // 5. 未配对直接丢
  {
    let called = 0
    const q = createEventQueue({
      send: () => { called++; return Promise.resolve() },
      getHost: () => '', maxBatch: 10, flushMs: 0
    })
    q.add('seg_play', { i: 0 })
    await q.flush()
    eq(called, 0, '没有 host 不发请求')
    eq(q.size(), 0, '未配对的事件直接丢弃')
    eq(q.stats().dropped, 1, '计入 dropped')
  }

  // 6. stop 后不再收，但已收的会尝试发
  {
    let sent = 0
    const q = createEventQueue({
      send: () => { sent++; return Promise.resolve() },
      getHost: () => 'http://h', maxBatch: 10, flushMs: 0
    })
    q.add('seg_play', { i: 0 })
    await q.stop()
    eq(q.add('seg_skip', { i: 1 }), false, 'stop 后 add 返回 false')
    eq(q.size(), 0, 'stop 时把已收的发出去了')
    eq(sent, 1, 'stop 触发一次发送')
  }

  // 7. 事件字段
  {
    const calls = []
    const q = createEventQueue({
      send: (url, body) => { calls.push(body); return Promise.resolve() },
      getHost: () => 'http://h', maxBatch: 10, flushMs: 0, now: () => 1700000000000
    })
    q.add('volume_up', { meta: { from: 40, to: 55 } })
    q.add('session_end', { meta: { played: 16 } })
    await q.flush()
    eq(calls[0].events[0].ts, 1700000000000, '带上注入的时间戳')
    eq(calls[0].events[0].meta.from, 40, 'meta 原样带上')
    eq(calls[0].events[1].name, 'session_end', '第二条事件名正确')
  }

  console.log('\n' + (fails.length ? '失败 ' + fails.length + ' 项' : '全部通过：' + pass + ' 项'))
  if (fails.length) {
    fails.forEach(f => console.log('  - ' + f))
    process.exit(1)
  }
})()