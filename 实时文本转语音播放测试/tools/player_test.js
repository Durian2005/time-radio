#!/usr/bin/env node
/**
 * pages/common/player.js 测试（取段层）
 * -------------------------------------
 * 这一层被 radio 与 live 共用，改错了是两个页面一起坏，所以单独测。
 *
 * 覆盖的都是踩过的坑：
 *   1. 200 就绪 → 拿到本地文件，字节数校验通过才算成功
 *   2. 202 → 继续轮询，直到 200
 *   3. 并发取同一段 → 只下载一次（弱网重复下单会把带宽吃光）
 *   4. 下载回来是 358 字节空壳 → 判失败，不写进缓存
 *   5. 兜底段 → fallback=true 且发 fallback 事件（页面据此显示"信号减弱"）
 *   6. 一直不就绪 → 到 deadline 发 timeout 事件并返回 null
 *   7. drop() 之后能重新取；reset() 清干净；越界立即返回 null
 *
 * 用法：node tools/player_test.js
 */

const path = require('path')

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

// ---------- 假服务端 ----------
// segResponses[i] = [{status, data}, ...]，用完后一直重复最后一个
let segResponses = {}
let fileSizes = {}
let sameFile = false          // true → 所有段都下到同一个文件（用来验证去重）
let segRequests = []
let downloads = []

function resetFakes() {
  segResponses = {}
  fileSizes = {}
  sameFile = false
  segRequests = []
  downloads = []
}

global.wx = {
  request(opt) {
    const m = /\/seg\?i=(\d+)/.exec(opt.url || '')
    const i = m ? Number(m[1]) : -1
    segRequests.push(i)
    const list = segResponses[i] || [{ status: 404, data: {} }]
    const r = list.length > 1 ? list.shift() : list[0]
    setTimeout(() => {
      if (opt.success) opt.success({ statusCode: r.status, data: r.data })
    }, 0)
  },
  downloadFile(opt) {
    downloads.push(opt.url)
    const name = sameFile ? 'shared' : String(downloads.length)
    setTimeout(() => {
      if (opt.success) opt.success({ statusCode: 200, tempFilePath: '/tmp/seg' + name + '.mp3' })
    }, 0)
  },
  getFileSystemManager: () => ({
    statSync: p => ({ stats: { size: (p in fileSizes) ? fileSizes[p] : 5000 } })
  })
}

const { createSegmentClient, fileSize, req } = require(path.resolve(__dirname, '../pages/common/player.js'))

function makeClient(extra) {
  const events = []
  const client = createSegmentClient(Object.assign({
    getHost: () => 'http://127.0.0.1:7797',
    getTotal: () => 16,
    isRunning: () => true,
    pollMs: 5,
    retryMs: 5,
    onEvent: (kind, e) => events.push({ kind, e })
  }, extra || {}))
  return { client, events }
}

function ready(i, extra) {
  return {
    status: 200,
    data: Object.assign({
      ready: true, i, type: 'live', name: '小事件', url: '/audio/a.mp3',
      dur: 70, synthMs: 120, chars: 200
    }, extra || {})
  }
}

async function main() {
  console.log('')
  console.log('pages/common/player.js 取段层测试')
  console.log('='.repeat(60))

  // ══════════ 1. 正常就绪 ══════════
  console.log('\n[1] 200 就绪')
  {
    resetFakes()
    segResponses[0] = [ready(0)]
    const { client, events } = makeClient()
    const item = await client.ensure(0, 300)

    ok(!!item, '拿到了 item')
    eq(item.path, '/tmp/seg1.mp3', 'item 指向本地临时文件')
    eq(item.size, 5000, '字节数已校验')
    eq(item.type, 'live', '类型透传')
    eq(item.dur, 70, '时长透传')
    eq(item.synthMs, 120, '合成耗时透传')
    eq(item.fallback, false, '不是兜底段')
    ok(typeof item.dlMs === 'number' && item.dlMs >= 0, '记下了下载耗时')
    eq(client.get(0), item, 'get() 能取到同一份')
    eq(client.stats().fetched, 1, '统计 +1')
    ok(events.some(x => x.kind === 'ready'), '发了 ready 事件')
  }

  // ══════════ 2. 202 → 轮询到 200 ══════════
  console.log('\n[2] 202 继续轮询')
  {
    resetFakes()
    segResponses[1] = [
      { status: 202, data: { ready: false, state: 'synthesizing' } },
      { status: 202, data: { ready: false, state: 'synthesizing' } },
      ready(1)
    ]
    const { client } = makeClient()
    const item = await client.ensure(1, 1000)
    ok(!!item, '最终拿到 item')
    ok(segRequests.length >= 3, '问了不止一次（' + segRequests.length + ' 次）')
  }

  // ══════════ 3. 并发去重 ══════════
  console.log('\n[3] 同一段并发只下一次')
  {
    resetFakes()
    sameFile = true
    segResponses[2] = [ready(2)]
    const { client } = makeClient()
    const [a, b] = await Promise.all([client.ensure(2, 500), client.ensure(2, 500)])
    eq(downloads.length, 1, '只下载了一次')
    eq(a, b, '两个调用拿到同一个 item 对象')
  }

  // ══════════ 4. 空壳文件 ══════════
  console.log('\n[4] 358 字节空壳不算成功')
  {
    resetFakes()
    // 让每次重试都下到同一个文件，否则第二次会拿到「默认 5000 字节」而误判成功
    sameFile = true
    segResponses[3] = [ready(3, { url: '/audio/bad.mp3' })]
    fileSizes['/tmp/segshared.mp3'] = 358
    const { client, events } = makeClient()
    const item = await client.ensure(3, 30)     // deadline 很短，重试几次后放弃

    eq(item, null, '没有可播的文件 → 返回 null')
    eq(client.get(3), null, '不写进缓存')
    ok(client.stats().invalid >= 1, '记了无效下载')
    ok(events.some(x => x.kind === 'invalid' && x.e.size === 358), '发了 invalid 事件并带字节数')
  }

  // ══════════ 5. 兜底段 ══════════
  console.log('\n[5] 兜底段')
  {
    resetFakes()
    segResponses[4] = [ready(4, { fallback: true, reason: 'TTS 超时', url: '/audio/_fallback.mp3' })]
    const { client, events } = makeClient()
    const item = await client.ensure(4, 300)

    ok(!!item, '兜底段也算拿到')
    eq(item.fallback, true, 'fallback = true')
    eq(item.reason, 'TTS 超时', '原因透传（页面要显示"信号减弱"）')
    eq(client.stats().fallbacks, 1, '兜底计数 +1')
    ok(events.some(x => x.kind === 'fallback'), '发了 fallback 事件')
    ok(events.some(x => x.kind === 'ready'), '兜底段同样发 ready')
  }

  // ══════════ 6. 超时 ══════════
  console.log('\n[6] 一直不就绪')
  {
    resetFakes()
    segResponses[5] = [{ status: 202, data: { ready: false, state: 'synthesizing' } }]
    const { client, events } = makeClient()
    const item = await client.ensure(5, 25)

    eq(item, null, '到 deadline 返回 null')
    const to = events.find(x => x.kind === 'timeout')
    ok(!!to, '发了 timeout 事件')
    if (to) eq(to.e.state, 'synthesizing', '事件里带上最后的状态')
  }

  // ══════════ 7. drop / reset / 越界 ══════════
  console.log('\n[7] 缓存失效与边界')
  {
    resetFakes()
    segResponses[6] = [ready(6)]
    const { client } = makeClient()
    await client.ensure(6, 300)
    eq(downloads.length, 1, '第一次下载')

    client.drop(6)                       // 模拟播放器报错：临时文件被系统回收
    eq(client.get(6), null, 'drop 后缓存没了')
    await client.ensure(6, 300)
    eq(downloads.length, 2, 'drop 后能重新取')

    client.reset()
    eq(client.get(6), null, 'reset 清空缓存')
    eq(client.stats().fetched, 0, 'reset 清零统计')

    const before = segRequests.length
    const out = await client.ensure(99, 100)
    eq(out, null, '越界（>= total）立即返回 null')
    eq(segRequests.length, before, '越界不会发请求')
  }

  // ══════════ 8. isRunning 关掉时不再取 ══════════
  console.log('\n[8] 页面已停止')
  {
    resetFakes()
    segResponses[7] = [ready(7)]
    const { client } = makeClient({ isRunning: () => false })
    const item = await client.ensure(7, 200)
    eq(item, null, 'isRunning=false 时直接返回 null')
    eq(segRequests.length, 0, '一个请求都不发')
  }

  // ══════════ 9. 工具函数 ══════════
  console.log('\n[9] 工具函数')
  {
    eq(fileSize('/tmp/seg1.mp3'), 5000, 'fileSize 读得到大小')
    resetFakes()
    fileSizes['/tmp/x.mp3'] = 0
    eq(fileSize('/tmp/x.mp3'), 0, '空文件返回 0')
    global.wx.getFileSystemManager = () => { throw new Error('no fs') }
    eq(fileSize('/tmp/y.mp3'), 0, '读不到时返回 0 而不是抛错')
    ok(typeof req === 'function', 'req 导出可用')
  }

  console.log('')
  console.log('-'.repeat(60))
  if (fails.length) {
    console.log('失败 ' + fails.length + ' 项 / 通过 ' + pass + ' 项')
    fails.forEach(f => console.log('  ✗ ' + f))
    process.exit(1)
  }
  console.log('全部通过：' + pass + ' 项')
  process.exit(0)
}

main().catch(e => {
  console.error('测试自己崩了：' + (e && e.stack || e))
  process.exit(1)
})
