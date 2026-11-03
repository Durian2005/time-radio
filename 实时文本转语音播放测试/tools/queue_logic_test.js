#!/usr/bin/env node
/**
 * pages/queue 逻辑离线测试（预取队列）
 * ------------------------------------
 * 没有手机也能验的四件事：
 *   1. 预取去重：同一段不会同时下两遍（弱网上双下会把带宽吃光）
 *   2. 已就绪走本地、未就绪走网络兜底
 *   3. 播完立刻切下一段，且优先用本地文件
 *   4. 本地文件播放失败时，退回网络地址而不让整条链断掉
 *
 * 用法：node tools/queue_logic_test.js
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

// ---------- 可控的 downloadFile ----------
let downloads = []
function resetDownloads() { downloads = [] }

// 假文件系统：默认把每个下载回来的文件都当成有效样音（480907 字节），
// 需要模拟「下回来是空文件」时用 smallFile() 单独设一个路径。
let fileSizes = {}
function resetFiles() { fileSizes = {} }
function smallFile(p, size) { fileSizes[p] = size }

function finishDownload(segIndex, filePath) {
  const d = downloads.find(x => !x._done && x.url.indexOf('/seg' + (segIndex + 1) + '.mp3') >= 0)
  if (!d) return false
  d._done = true
  d.success({ statusCode: 200, tempFilePath: filePath || ('/tmp/seg' + (segIndex + 1) + '.mp3') })
  return true
}
function failDownload(segIndex) {
  const d = downloads.find(x => !x._done && x.url.indexOf('/seg' + (segIndex + 1) + '.mp3') >= 0)
  if (!d) return false
  d._done = true
  d.fail({ errMsg: 'mock fail' })
  return true
}

// ---------- 受控定时器 ----------
// 失败降级路径里有「stop() → 等 80ms → 再挂 src」和「200ms 后重试」，
// 用真定时器会让测试变慢又不稳，这里收在手里手动触发。
const timers = []
global.setTimeout = (fn, ms) => {
  const t = { fn, ms, cleared: false }
  timers.push(t)
  return t
}
global.clearTimeout = (t) => { if (t) t.cleared = true }
function fireTimer(ms) {
  const t = timers.find(x => !x.cleared && x.ms === ms)
  if (!t) return false
  t.cleared = true
  t.fn()
  return true
}

// ---------- 假 BAM ----------
const handlers = {}
const bam = {
  _src: '',
  title: '', epname: '', singer: '',
  currentTime: 0,
  get src() { return this._src },
  set src(v) { this._src = v },
  play() {}, pause() {}, stop() {}, seek() {},
  onPlay(f) { handlers.play = f },
  onPause(f) { handlers.pause = f },
  onStop(f) { handlers.stop = f },
  onEnded(f) { handlers.ended = f },
  onWaiting(f) { handlers.waiting = f },
  onCanplay(f) { handlers.canplay = f },
  onTimeUpdate(f) { handlers.timeupdate = f },
  onError(f) { handlers.error = f }
}

global.wx = {
  getBackgroundAudioManager: () => bam,
  getStorageSync: () => null,
  setStorageSync: () => {},
  downloadFile: (opt) => { downloads.push(opt) },
  getFileSystemManager: () => ({
    statSync: (p) => ({ stats: { size: (p in fileSizes) ? fileSizes[p] : 480907 } })
  }),
  setClipboardData: () => {},
  showToast: () => {},
  request: () => {},
  getSystemInfoSync: () => ({ platform: 'devtools' })
}

let def = null
global.Page = (o) => { def = o }
require(path.resolve(__dirname, '../pages/queue/index.js'))

function boot() {
  resetDownloads()
  resetFiles()
  timers.length = 0
  Object.keys(handlers).forEach(k => delete handlers[k])
  const inst = {}
  Object.keys(def).forEach(k => {
    if (k === 'data') return
    inst[k] = typeof def[k] === 'function' ? def[k].bind(inst) : def[k]
  })
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) { Object.keys(patch).forEach(k => { this.data[k] = patch[k] }) }

  inst.host = 'http://10.20.0.1:7799'
  inst.q = {}
  inst.pending = {}
  inst.rows = []
  inst.prevEnded = 0
  inst.prefetched = 0
  inst.localPlays = 0
  inst.totalPlays = 0
  inst.cur = 0
  inst.running = true
  inst.bam = bam
  bam._src = ''
  inst.bindEvents()
  return inst
}

console.log('')
console.log('pages/queue 预取队列逻辑测试')
console.log('='.repeat(60))

// ============================================================
console.log('\n[1] 预取去重')
{
  const p = boot()
  p.ensureBuffered(0)
  eq(downloads.length, 2, '队列深度 2 → 起手只下 2 段')

  p.ensureBuffered(0)
  eq(downloads.length, 2, '重复调用不会重复下载（pending 去重）')

  finishDownload(0)
  p.ensureBuffered(0)
  eq(downloads.length, 2, '第 0 段就绪后，深度 2 仍然只要 0~1 两段，不多下')

  // 真正开始播第 1 段时，才把窗口推到 1~2
  p.playIdx(0)
  eq(downloads.length, 3, '开播后补下第 3 段（窗口前移）')
}

// ============================================================
console.log('\n[2] 就绪走本地 / 未就绪走网络')
{
  const p = boot()
  p.ensureBuffered(0)
  finishDownload(0, '/tmp/seg1.mp3')

  p.playIdx(0)
  eq(bam.src, '/tmp/seg1.mp3', '已预取 → 直接播本地临时文件')
  eq(p.mode, 'local', 'mode = local')
}
{
  const p = boot()
  p.ensureBuffered(0)
  // 故意不下完第 0 段
  p.playIdx(0)
  ok(/^http:\/\/10\.20\.0\.1:7799\/media\/samples\/gap\/seg1\.mp3$/.test(bam.src), '未预取 → 退回网络地址', bam.src)
  eq(p.mode, 'network', 'mode = network')
}

// ============================================================
console.log('\n[2b] 下回来是空文件 → 不算预取成功')
// 2026-10-27 真机踩过：两个 358 字节的空 mp3 被当成预取成功，
// 于是「命中 100%」是假的，而失败被推迟到换段那一刻，还连带把后面两段拖死。
{
  const p = boot()
  p.ensureBuffered(0)
  smallFile('/tmp/seg1.mp3', 358)
  finishDownload(0, '/tmp/seg1.mp3')

  eq(p.q[0], undefined, '358 字节不进队列')
  eq(p.invalid, 1, '记了一次无效下载')
  ok(p.data.logs.some(l => /文件无效/.test(l.v)), '日志点名「文件无效」')

  p.playIdx(0)
  eq(p.mode, 'network', '没有可用本地文件 → 直接走网络兜底')
  ok(/^http:.*seg1\.mp3$/.test(bam.src), 'src 是网络地址', bam.src)
}

// ============================================================
console.log('\n[3] 播完立刻切下一段')
{
  const p = boot()
  p.ensureBuffered(0)
  finishDownload(0, '/tmp/seg1.mp3')
  finishDownload(1, '/tmp/seg2.mp3')

  p.playIdx(0)
  handlers.play()
  eq(p.rows.length, 1, '第 1 段已记一行')
  eq(p.rows[0].mode, '本地', '第 1 段走本地')
  eq(p.rows[0].gapMs, null, '第 1 段没有间隙')

  handlers.ended()
  eq(bam.src, '/tmp/seg2.mp3', '播完立刻播第 2 段的本地文件（不等任何东西）')
  eq(p.mode, 'local', '第 2 段也是本地')
  ok(p.prevEnded > 0, '记下了播完时刻，用于算间隙')

  handlers.play()
  eq(p.rows.length, 2, '第 2 段已记一行')
  ok(typeof p.rows[1].gapMs === 'number', '第 2 段有间隙数值')
  ok(p.rows[1].gapMs >= 0 && p.rows[1].gapMs < 1000, '间隙在合理范围', String(p.rows[1].gapMs))
}

// ============================================================
console.log('\n[4] 本地播放失败 → 退回网络')
{
  const p = boot()
  p.ensureBuffered(0)
  finishDownload(0, '/tmp/seg1.mp3')
  p.playIdx(0)
  eq(p.mode, 'local', '先走本地')

  handlers.error({ errMsg: '本地文件读取失败' })
  eq(p.mode, 'network', '本地失败后标记为网络')
  eq(p.running, true, '整条链没有因为一次失败就停掉')
  ok(p.data.logs.some(l => /停掉后改走网络/.test(l.v)), '日志写明「停掉后改走网络」')

  // 关键：必须 stop() 之后延迟挂 src，直接覆盖会被 BAM 忽略
  fireTimer(80)
  ok(/^http:\/\/10\.20\.0\.1:7799\/media\/samples\/gap\/seg1\.mp3$/.test(bam.src), '80ms 后 src 才换成网络地址', bam.src)
}

// ============================================================
console.log('\n[5] 连续失败不拖死整条链')
{
  const p = boot()
  p.ensureBuffered(0)
  finishDownload(0, '/tmp/seg1.mp3')
  p.playIdx(0); handlers.play()
  handlers.ended()                     // → 第 2 段，未预取，走网络

  handlers.error({ errMsg: 'net fail 1' })
  ok(timers.some(t => !t.cleared && t.ms === 200), '第一次网络失败 → 排了 200ms 重试')
  fireTimer(200)
  ok(/retry=1/.test(bam.src), '重试用带标记的地址', bam.src)

  handlers.error({ errMsg: 'net fail 2' })
  ok(p.rows.some(r => r.mode === '失败跳过'), '连续失败后记一行「失败跳过」')
  ok(p.running === true, '跳过后继续往下走，没有整条链停掉')
}

// ============================================================
console.log('\n[6] 命中率与统计')
{
  const p = boot()
  p.ensureBuffered(0)
  finishDownload(0, '/tmp/seg1.mp3')
  finishDownload(1, '/tmp/seg2.mp3')
  p.playIdx(0); handlers.play()
  handlers.ended()
  p.playIdx(1); handlers.play()          // 本地
  handlers.ended()
  p.playIdx(2); handlers.play()          // 第 3 段没预取 → 网络

  eq(p.totalPlays, 3, '共播 3 段')
  eq(p.localPlays, 2, '其中 2 段走本地')
  eq(p.data.hitText, '67%', '命中率 67%')

  p.summarize()
  ok(/ms$/.test(p.data.avgGap), '平均间隙有值', p.data.avgGap)
  ok(p.data.verdict.length > 0, '给出了结论文案', p.data.verdict)
  ok(/本地命中 67%/.test(p.data.verdict), '命中率不满 100% 时结论里点名提醒')
}

// ============================================================
console.log('\n[7] 判据用「额外开销 = 间隙 - 起播」，不用固定阈值')
// 2026-10-27 鸿蒙实测：间隙 432ms / 起播 434ms。
// 如果按「间隙 ≤ 300ms」这种绝对阈值判，会被判成不达标 ——
// 但那 430ms 其实是本地文件起播的固定成本，跟预取没关系。
{
  // 起播慢（450ms）但预取吃满了 → 应该判绿
  const p = boot()
  p.rows = [
    { name: '第 1 段', mode: '本地', srcMs: 450, gapMs: null, aheadMs: null },
    { name: '第 2 段', mode: '本地', srcMs: 440, gapMs: 442, aheadMs: 40000 },
    { name: '第 3 段', mode: '本地', srcMs: 460, gapMs: 458, aheadMs: 80000 }
  ]
  p.totalPlays = 3; p.localPlays = 3
  p.summarize()
  eq(p.data.verdictKind, 'ok', '间隙虽大但额外开销≈0 → 判绿')
  ok(/≈0|额外开销 0ms/.test(p.data.verdict), '结论写的是额外开销≈0', p.data.verdict)
  ok(/架构定案/.test(p.data.verdict), '写明架构定案')
  ok(/ms$/.test(p.data.extraText), '额外开销有数值', p.data.extraText)
}
{
  // 起播很快（60ms）但间隙 1.2 秒 → 预取没吃满，必须判红
  const p = boot()
  p.rows = [
    { name: '第 1 段', mode: '本地', srcMs: 60, gapMs: null, aheadMs: null },
    { name: '第 2 段', mode: '网络', srcMs: 60, gapMs: 1260, aheadMs: null }
  ]
  p.totalPlays = 2; p.localPlays = 1
  p.summarize()
  eq(p.data.verdictKind, 'error', '额外开销 1.2s → 判红')
  ok(/预取排得太晚|没命中/.test(p.data.verdict), '结论指向预取而不是起播', p.data.verdict)
}
{
  // 中间地带
  const p = boot()
  p.rows = [
    { name: '第 1 段', mode: '本地', srcMs: 100, gapMs: null, aheadMs: null },
    { name: '第 2 段', mode: '本地', srcMs: 100, gapMs: 300, aheadMs: 5000 }
  ]
  p.totalPlays = 2; p.localPlays = 2
  p.summarize()
  eq(p.data.verdictKind, 'warn', '额外开销 200ms → 判黄')
}

// ============================================================
console.log('\n[8] 停止之后不许自己再响')
// 2026-11-01 修的两个口子：playIdx 没有 running 守卫、两个定时器没人清。
// 表现是「用户按了停止，过一会儿音频自己又起来」——真机上很吓人。
{
  const p = boot()
  p.ensureBuffered(0)
  finishDownload(0, '/tmp/seg1.mp3')
  p.playIdx(0)
  const src0 = bam.src

  p.running = false            // 用户按了停止
  p.playIdx(1)                 // 迟到的回调/定时器又来调它
  eq(bam.src, src0, '停止后 playIdx 不再换源')
  eq(p.cur, 0, 'cur 也没有被改走')
}
{
  const p = boot()
  p.waitTimer = setInterval(() => {}, 1000)
  p.bootTimer = setTimeout(() => {}, 5000)
  p.onStop()
  eq(p.waitTimer, null, 'onStop 清掉轮询定时器')
  eq(p.bootTimer, null, 'onStop 清掉首段兜底定时器')
  eq(p.running, false, '仍在停止态')
}
{
  const p = boot()
  p.alive = true
  p.onUnload()
  eq(p.alive, false, 'onUnload 标记页面已离开（下载回调不再 setData）')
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
