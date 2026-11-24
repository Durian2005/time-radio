#!/usr/bin/env node
/**
 * src/cache_redis.js 离线测试
 * ---------------------------
 * 这层是「可选加速」，出问题必须悄无声息地退回本地缓存。最怕两种错：
 *   ① 没配 Redis 就让合成报错；② 并发请求各连一次，自己把连接判死。
 * 用假 ioredis 驱动，不需要真实 Redis。
 *
 * 用法：node tools/cache_redis_test.js
 */

const Module = require('module')
const path = require('path')
const orig = Module._load

let connects = 0
let mode = 'ok' // ok | fail | hang

class FakeRedis {
  constructor(opts) {
    this.opts = opts || {}
    this.connected = false
  }
  on() { return this }
  connect() {
    connects++
    if (mode === 'fail') return Promise.reject(new Error('ECONNREFUSED'))
    if (this.connected) return Promise.reject(new Error('Redis is already connecting/connected'))
    this.connected = true
    return Promise.resolve()
  }
  getBuffer() {
    if (mode === 'hang') return new Promise(() => {})
    return Promise.resolve(Buffer.from('audio'))
  }
  set() { return Promise.resolve('OK') }
  del() { return Promise.resolve(1) }
  disconnect() { this.connected = false }
  quit() { return Promise.resolve() }
}

Module._load = function (req, parent, isMain) {
  if (req === 'ioredis') return FakeRedis
  return orig.call(this, req, parent, isMain)
}

process.env.REDIS_HOST = '127.0.0.1'
process.env.REDIS_CMD_TIMEOUT_MS = '50'

const ENTRY = path.resolve(__dirname, '../src/cache_redis.js')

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
function fresh() {
  delete require.cache[ENTRY]
  return require(ENTRY)
}

;(async () => {
  // 1. 并发只连一次 + 命中
  {
    connects = 0
    mode = 'ok'
    const c = fresh()
    const r = await Promise.all(Array.from({ length: 16 }, (_, i) => c.get('k' + i)))
    eq(connects, 1, '16 并发只 connect 一次')
    eq(r.filter(x => x instanceof Buffer).length, 16, '16 条都命中')
    eq(c.probe().hits, 16, 'stats.hits=16')
    eq(c.probe().state, 'ready', 'state=ready')

    eq(await c.set('k', Buffer.alloc(0)), false, '空 buffer 不写')
    eq(await c.set('k', Buffer.from('x')), true, '正常 buffer 写入成功')
    await c.close()
    eq(c.probe().state, 'idle', 'close 后 state=idle')
  }

  // 2. 命令超时：按 miss 处理并降级，不能拖住合成
  {
    connects = 0
    mode = 'hang'
    const c = fresh()
    const t0 = Date.now()
    const v = await c.get('slow')
    const ms = Date.now() - t0
    eq(v, null, '超时返回 null')
    ok(ms < 500, '50ms 超时不会久等', ms + 'ms')
    eq(c.probe().state, 'off', '超时后降级为 off')
  }

  // 3. 连接失败：不抛，当 miss
  {
    connects = 0
    mode = 'fail'
    const c = fresh()
    const v = await c.get('x')
    eq(v, null, '连不上返回 null')
    eq(c.probe().state, 'off', 'state=off')
    eq(c.probe().configured, true, 'configured=true')
    ok(!!c.probe().offReason, '记下 offReason')
  }

  // 4. 完全没配置：off 且 configured=false
  {
    delete process.env.REDIS_HOST
    const c = fresh()
    const v = await c.get('x')
    eq(v, null, '未配置返回 null')
    eq(c.probe().state, 'off', '未配置 state=off')
    eq(c.probe().configured, false, 'configured=false')
  }

  console.log('\n' + (fails.length ? '失败 ' + fails.length + ' 项' : '全部通过：' + pass + ' 项'))
  if (fails.length) {
    fails.forEach(f => console.log('  - ' + f))
    process.exit(1)
  }
})()