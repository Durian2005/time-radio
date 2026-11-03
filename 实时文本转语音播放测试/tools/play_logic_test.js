#!/usr/bin/env node
/**
 * pages/play 逻辑离线测试
 * -----------------------
 * 为什么要有这个文件：本机跑不了小程序，真机验证又要等手机。
 * 但「断连恢复」这段逻辑是纯状态机 —— 可以用假 BAM 把事件流灌进去，
 * 在没有手机的情况下先把它按在地上跑一遍。
 *
 * 它测的不是 UI，是三个会真正让功能失效的地方：
 *   1. 防重入锁写错 → 5 次重试额度只用得上 1 次，永远恢复不了
 *   2. onTimeUpdate 无条件清 stallSince → 看门狗永不触发
 *   3. userStopped 没守住 → 用户点了停止，它自己又续播起来（很吓人）
 *
 * 用法：node tools/play_logic_test.js
 * 退出码 0 = 全过；1 = 有失败项
 */

const path = require('path')

// ---------- 极简断言 ----------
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

// ---------- 假定时器：把 setTimeout 收在手里，想什么时候触发就什么时候触发 ----------
const timers = []
const realSetTimeout = global.setTimeout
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
let srcSets = []
const bam = {
  _src: '',
  title: '',
  epname: '',
  singer: '',
  currentTime: 0,
  get src() { return this._src },
  set src(v) { this._src = v; srcSets.push(v) },
  play() {}, pause() {}, stop() { this.currentTime = 0 }, seek() {},
  onPlay(fn) { handlers.play = fn },
  onPause(fn) { handlers.pause = fn },
  onStop(fn) { handlers.stop = fn },
  onEnded(fn) { handlers.ended = fn },
  onWaiting(fn) { handlers.waiting = fn },
  onCanplay(fn) { handlers.canplay = fn },
  onTimeUpdate(fn) { handlers.timeupdate = fn },
  onError(fn) { handlers.error = fn }
}

// ---------- 假 wx ----------
const storage = {}
global.wx = {
  getBackgroundAudioManager: () => bam,
  getStorageSync: (k) => storage[k],
  setStorageSync: (k, v) => { storage[k] = v },
  setClipboardData: () => {},
  showToast: () => {},
  request: () => {}
}

// ---------- 载入页面 ----------
let def = null
global.Page = (obj) => { def = obj }
require(path.resolve(__dirname, '../pages/play/index.js'))

if (!def) {
  console.error('页面没有被 Page() 注册 —— 检查 pages/play/index.js')
  process.exit(1)
}

// 造一个实例：拷一份 data，自带 setData
function makePage() {
  const inst = Object.create(null)
  Object.keys(def).forEach(k => {
    if (k === 'data') return
    inst[k] = typeof def[k] === 'function' ? def[k].bind(inst) : def[k]
  })
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) {
    Object.keys(patch).forEach(k => { this.data[k] = patch[k] })
  }
  return inst
}

function boot() {
  srcSets = []
  // 每个用例都换一个干净的定时器队列 —— 否则上一个用例遗留的 1s 定时器会抢先被 fireTimer 抓到，
  // 触发的是另一个页面实例（假 BAM 是共享的，于是 src 断言还会假通过）
  timers.length = 0
  Object.keys(handlers).forEach(k => delete handlers[k])
  const p = makePage()

  // 手动跑 onLoad 里除 timer 之外的部分
  p.state = 'idle'
  p.userPaused = false
  p.userStopped = false
  p.retry = 0
  p.recoverPending = false
  p.pendingSeek = null
  p.lastCur = 0
  p.stallSince = 0
  p.buffering = false
  p.playedSec = 0
  p.lastPersist = 0
  p.bam = bam
  bam.currentTime = 0
  p.data.host = 'http://localhost:7799'
  p.data.episodes = [{
    id: '1962-aged', year: 1962, variant: 'aged', title: '1962 年 · 年代腔',
    path: '/media/dist/1962-episode-aged.mp3', duration: 892.34, durationText: '14:52',
    size: 10708472, sizeText: '10.2 MB', chars: 2016, voice: 'zh-CN-YunyangNeural'
  }]
  p.data.idx = 0
  p.bindEvents()
  return p
}

console.log('')
console.log('pages/play 逻辑测试')
console.log('='.repeat(60))

// ============================================================
// 1. 起播：title 必须先于 src 设置
// ============================================================
console.log('\n[1] 起播')
{
  const p = boot()
  p.playAt(0)
  eq(bam.title, '1962 年 · 年代腔', 'title 已设置（iOS 锁屏控制条依赖它）')
  ok(/1962-episode-aged\.mp3$/.test(bam.src), 'src 指向成品地址', bam.src)
  eq(p.state, 'loading', 'state = loading')
}
{
  // 带位置起播 → 应在 canplay 后 seek
  const p = boot()
  p.playAt(120)
  ok(p.pendingSeek === 120, 'pendingSeek 记下了 120 秒')
  handlers.canplay()
  ok(p.pendingSeek === null, 'canplay 后 pendingSeek 被消费')
}

// ============================================================
// 2. 看门狗：时间不动就是断了
// ============================================================
console.log('\n[2] 看门狗')
{
  const p = boot()
  p.playAt(0)
  handlers.canplay()
  handlers.play()
  eq(p.state, 'playing', '正常起播')

  // 时间前进 → 不判定中断
  bam.currentTime = 30
  handlers.timeupdate()
  eq(p.lastCur, 30, 'currentTime 前进后基准线跟到 30')

  // 停摆 9 秒（超过 STALL_MS=8s）
  p.stallSince = Date.now() - 9000
  bam.currentTime = 30
  p.tick()
  eq(p.state, 'recovering', '9 秒不前进 → 判定中断')
  eq(p.retry, 1, 'retry = 1')
  ok(p.data.stateText.indexOf('中断') === 0, '状态栏文案以「中断」开头', p.data.stateText)
}
{
  // 关键回归：停摆时 onTimeUpdate 仍按同样 currentTime 反复触发，不能把看门狗清零
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  bam.currentTime = 30
  handlers.timeupdate()
  p.stallSince = Date.now() - 9000

  handlers.timeupdate()   // 停摆，currentTime 没变
  handlers.timeupdate()
  ok(p.stallSince !== 0, '停摆期间的 onTimeUpdate 不清 stallSince')
  p.tick()
  eq(p.state, 'recovering', '看门狗依然触发（这条要是挂了，蓝牙断开会永远无感）')
}

// ============================================================
// 3. 防重入 + 退避 + 放弃
// ============================================================
console.log('\n[3] 重试机制')
{
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  p.scheduleRecover('测试', 60)

  const before = p.retry
  p.scheduleRecover('测试2', 60)
  eq(p.retry, before, 'recoverPending 期间再触发不会重复计数（防重入）')

  fireTimer(1000)
  eq(p.recoverPending, false, '1s 后执行 replay，锁被释放')
  ok(/\?n=1-/.test(bam.src), 'replay 重挂了带变化量的 src', bam.src)
}
{
  // 连续失败 5 次后应转 error，且不再重试
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  let count = 0
  for (let i = 0; i < 6; i++) {
    p.scheduleRecover('连续失败', 60)
    const delay = Math.min(1000 * Math.pow(2, p.retry - 1), 16000)
    if (fireTimer(delay)) count++
  }
  eq(p.retry, 5, 'retry 停在上限 5')
  eq(p.state, 'error', '第 6 次转 error，不再硬撑')
  ok(p.data.stateKind === 'error', '状态色为 error')
}
{
  // 退避序列必须是 1/2/4/8/16，不能是固定间隔
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  const delays = []
  for (let i = 1; i <= 5; i++) {
    timers.length = 0
    p.scheduleRecover('退避', 10)
    delays.push(timers[0] && timers[0].ms)
    fireTimer(timers[0] && timers[0].ms)
  }
  eq(delays.join(','), '1000,2000,4000,8000,16000', '退避序列 1/2/4/8/16 秒')
}

// ============================================================
// 4. 用户意图优先：点了停止就不该自己又响
// ============================================================
console.log('\n[4] 用户意图')
{
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  p.stop(false)
  eq(p.state, 'idle', '手动停止后 state = idle')

  p.scheduleRecover('系统停止', 30)
  eq(p.retry, 0, '用户停止后不再排重试')
  eq(p.state, 'idle', '状态没有被恢复逻辑拉走')
}
{
  // 手动停止会触发 onStop 回调，不能因此触发恢复
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  p.stop(false)
  handlers.stop()
  eq(p.state, 'idle', 'onStop 回调被 userStopped 挡住')
}
{
  // 暂停状态不应触发看门狗
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  p.pause()
  p.stallSince = Date.now() - 60000
  p.tick()
  eq(p.state, 'paused', '暂停 60 秒也不会被误判成中断')
}

// ============================================================
// 5. 已播时长只认 playing
// ============================================================
console.log('\n[5] 已播时长')
{
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  p.tick(); p.tick(); p.tick()
  eq(p.playedSec, 3, '播放中 3 次 tick → 3 秒')

  p.pause()
  p.tick(); p.tick()
  eq(p.playedSec, 3, '暂停后不再累加（墙钟会涨，这里不会）')
}

// ============================================================
// 6. 持久化：续播点不能被手动刷新覆盖，也不能跨集乱套
// ============================================================
console.log('\n[6] 续播点')
{
  const p = boot()
  storage['play_v1'] = { idx: 0, id: '1962-aged', pos: 402, recoverCount: 2, breakText: '06:42' }
  p.restore()
  eq(p.lastCur, 402, 'restore 把续播点写回 lastCur')

  // 拉清单会调 selectIndex(idx, false)，不能把续播点清零
  p.selectIndex(0, false)
  eq(p.lastCur, 402, '刷新清单不清续播点')
  ok(/06:42/.test(p.data.resumeText), '同一期显示「上次停在 06:42」', p.data.resumeText)
}
{
  // 换一期：不能把上一期的位置套上来
  const p = boot()
  p.data.episodes.push({
    id: '1963-aged', year: 1963, variant: 'aged', title: '1963 年 · 年代腔',
    path: '/media/dist/1963-episode-aged.mp3', duration: 900, durationText: '15:00',
    size: 9000000, sizeText: '8.6 MB', chars: 2100, voice: 'zh-CN-YunyangNeural'
  })
  storage['play_v1'] = { idx: 0, id: '1962-aged', pos: 402, recoverCount: 0, breakText: '06:42' }
  p.restore()

  p.selectIndex(1, true)
  eq(p.data.resumeText, '', '换到另一期时清空「接着听」提示（否则会从别人的位置起播）')

  p.selectIndex(0, true)
  ok(/06:42/.test(p.data.resumeText), '切回同一期时提示又回来了', p.data.resumeText)
}

// ============================================================
// 汇总
// ============================================================
// ============================================================
// 7. 中途断连 → 从断点恢复，不是从头
// 改之前：onError 用 this.lastCur 当恢复点，而 replay() 刚把它清零，
// 于是第 5 分钟蓝牙断开 → 回来从 0 开始重播。
// ============================================================
console.log('\n[7] 断点恢复')
{
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()

  bam.currentTime = 300
  handlers.timeupdate()
  eq(p.anchor, 300, '播到 300 秒时记下锚点')

  // 模拟系统把播放器停掉：currentTime 归零，lastCur 也被清零
  bam.currentTime = 0
  p.lastCur = 0
  handlers.error({ errMsg: '蓝牙断开' })

  eq(p.pendingSeek, 300, '恢复点用的是 anchor（不是被清零的 lastCur）')
  eq(p.retry, 1, '进入第 1 次重试')
  ok(/中断/.test(p.data.stateText), '状态文案写明中断', p.data.stateText)
}
{
  // 看门狗也要用 anchor：停摆时 currentTime 可能已经是 0
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  bam.currentTime = 420
  handlers.timeupdate()
  bam.currentTime = 0
  p.lastCur = 0
  p.stallSince = Date.now() - 9000
  p.tick()
  eq(p.pendingSeek, 420, '看门狗判定中断时也用 anchor 当恢复点')
}
{
  // 续播点要落盘：杀掉小程序再进来还能接着听
  const p = boot()
  p.playAt(0)
  handlers.canplay(); handlers.play()
  bam.currentTime = 222
  handlers.timeupdate()
  delete storage['play_v1']
  p.persist()
  const saved = storage['play_v1']
  ok(!!saved, 'persist 写了 storage')
  if (saved) eq(saved.pos, 222, '存的是 anchor（222）而不是被清零的 lastCur')
}

// ============================================================
// 8. 模板能读到的 state（播放按钮的文字全靠它）
// 之前 wxml 写 {{state}}，但 state 只在页面实例上，模板读不到，
// 按钮永远显示「播放」——暂停时也不变。
// ============================================================
console.log('\n[8] 按钮状态同步')
{
  const p = boot()
  eq(p.data.state, 'idle', '初始 idle（按钮「播放」）')

  p.playAt(0)
  handlers.canplay(); handlers.play()
  eq(p.data.state, 'playing', '播放中（按钮「暂停」）')

  p.pause()
  eq(p.data.state, 'paused', '暂停后（按钮「继续」）')

  p.stop(false)
  eq(p.data.state, 'idle', '停止后回到 idle')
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
