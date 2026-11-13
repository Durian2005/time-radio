#!/usr/bin/env node
/**
 * pages/radio 逻辑离线测试（真机首页）
 * ------------------------------------
 * 这一页是用户唯一会看到的界面，但它一个测试都没有 —— 之前每次改动都靠
 * "起服务 + 假 wx 手跑一遍"，跑完脚本就删了，等于没有回归网。
 *
 * 这里只测**纯逻辑**（不碰网络、不碰真实播放器）：
 *   1. 节目单翻译：技术名 → 电台节目名，编号与时长
 *   2. 状态后缀轮转：音乐段被反复标记后，music 修饰类不能丢
 *      （2026-11-01 修过的真 bug，样式会降级成普通条目）
 *   3. 播完汇总：同一段重播只算一次，时长不重复累加
 *   4. 续播：收台后按开机真的从第 N 段开始，而不是嘴上说说
 *   5. 年份映射与地址校验的边界
 *
 * 用法：node tools/radio_logic_test.js
 * 退出码 0 = 全过；1 = 有失败项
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

// ---------- 假 BAM ----------
const handlers = {}
const bam = {
  _src: '', title: '', epname: '', singer: '', currentTime: 0, paused: true, volume: 1,
  get src() { return this._src },
  set src(v) { this._src = v },
  play() {}, pause() {}, stop() {}, seek() {},
  onPlay(fn) { handlers.play = fn },
  onPause(fn) { handlers.pause = fn },
  onStop(fn) { handlers.stop = fn },
  onEnded(fn) { handlers.ended = fn },
  onTimeUpdate(fn) { handlers.timeupdate = fn },
  onError(fn) { handlers.error = fn }
}

// ---------- 假 wx ----------
const storage = {}
const toasts = []
global.wx = {
  getBackgroundAudioManager: () => bam,
  getSystemInfoSync: () => ({ statusBarHeight: 47, platform: 'ios', windowWidth: 390 }),
  getStorageSync: k => storage[k],
  setStorageSync: (k, v) => { storage[k] = v },
  removeStorageSync: k => { delete storage[k] },
  showToast: o => toasts.push(o && o.title),
  showLoading: () => {},
  hideLoading: () => {},
  navigateTo: () => {},
  request: () => {},
  createSelectorQuery: () => {
    const q = { in: () => q, select: () => q, boundingClientRect: () => q, exec: () => {} }
    return q
  },
  getFileSystemManager: () => ({ statSync: () => ({ size: 10000 }) })
}

// ---------- 载入页面 ----------
let def = null
global.Page = obj => { def = obj }
require(path.resolve(__dirname, '../pages/radio/index.js'))
if (!def) {
  console.error('页面没有被 Page() 注册 —— 检查 pages/radio/index.js')
  process.exit(1)
}

function makePage() {
  const inst = Object.create(null)
  Object.keys(def).forEach(k => {
    if (k === 'data') return
    inst[k] = typeof def[k] === 'function' ? def[k].bind(inst) : def[k]
  })
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch, cb) {
    Object.keys(patch).forEach(k => { this.data[k] = patch[k] })
    if (typeof cb === 'function') cb()
  }
  inst.bam = bam
  inst.segs = makeFakeSegs()
  return inst
}

// 假的取段客户端：只做一张内存表，够验证页面怎么用它
function makeFakeSegs() {
  const cache = Object.create(null)
  return {
    get: i => cache[i] || null,
    put: (i, item) => { cache[i] = item },
    drop: i => { delete cache[i] },
    reset: () => { Object.keys(cache).forEach(k => delete cache[k]) },
    stats: () => ({ fetched: Object.keys(cache).length, fallbacks: 0, invalid: 0, failures: 0 }),
    ensure: async i => cache[i] || null
  }
}

// 造一份 4 段的时间线：开场 / 小事件 / 民乐 / 小事件
const ITEMS = [
  { i: 0, type: 'archive', name: '开场与报时', dur: 84 },
  { i: 1, type: 'live', name: '小事件一' },
  { i: 2, type: 'music', name: '年代音乐一', dur: 38 },
  { i: 3, type: 'live', name: '小事件二' }
]

async function main() {
  // ══════════ 1. 节目单翻译 ══════════
  console.log('\n【节目单翻译】')
  {
    const P = makePage()
    const list = P.buildPrograms(ITEMS)
    eq(list.length, 4, '段数与原时间线一致')
    eq(list[0].name, '开场与报时', '开场段用原名（含"开场"）')
    eq(list[1].name, '街头巷尾 · 之一', 'live 段翻译成「街头巷尾」并编号')
    eq(list[2].name, '民乐选播 · 之一', 'music 段翻译成「民乐选播」，独立编号')
    eq(list[3].name, '街头巷尾 · 之二', '第二个 live 段编号递增')
    eq(list[0].durText, '1:24', '时长格式 mm:ss')
    eq(list[1].durText, '', 'live 段还没合成时不编时长')
    eq(list[2].cls, 'music', '音乐段带 music 修饰类')
  }

  // ══════════ 2. 状态后缀轮转（回归：music 被吃掉） ══════════
  console.log('\n【节目单状态轮转】')
  {
    const P = makePage()
    P.data.programs = P.buildPrograms(ITEMS)
    P.markPrograms(2)          // 播到第 3 条（音乐段）为止
    eq(P.data.programs[0].cls, 'done', '播过的开场段 = done')
    eq(P.data.programs[1].cls, 'done', '播过的 live 段 = done')
    eq(P.data.programs[2].cls, 'music cur', '当前段的音乐修饰类还在')
    eq(P.data.programs[3].cls, '', '还没播到的段没有状态类')
    eq(P.data.programs[2].mark, '▸', '当前段标记为 ▸')

    P.markPrograms(3)          // 往后播到第 4 条
    eq(P.data.programs[2].cls, 'music done', '播过的音乐段必须仍是 music done（不能被降级成 done）')
    eq(P.data.programs[2].mark, '✓', '播过的段打勾')

    // 回退再重播（模拟点「上一段」）
    P.markPrograms(2)
    eq(P.data.programs[2].cls, 'music cur', '回退后音乐段仍是 music cur')
    eq(P.data.programs[3].cls, '', '回退后后面的段状态被清干净（不残留 cur）')
  }

  // ══════════ 3. onPlay 去重 ══════════
  console.log('\n【播完汇总不重复计数】')
  {
    const P = makePage()
    P.running = true
    P.total = 16
    P.cur = 3
    P.segs.put(3, { type: 'live', dur: 70, fallback: false })
    P.data.nowName = '街头巷尾 · 之三'
    P.data.programs = P.buildPrograms(ITEMS)
    P.rows = []
    P.playedSet = {}
    P.bindEvents()

    handlers.play()               // 第一次出声
    P.cur = 3
    handlers.play()               // 同一段重播（本地文件失效 → 重取 → 再出声）
    eq(P.rows.length, 1, '同一段播两次，只记一行')
    eq(P.rows[0].dur, 70, '记下的是这段的时长')

    P.cur = 4
    P.segs.put(4, { type: 'music', dur: 38, fallback: false })
    handlers.play()
    eq(P.rows.length, 2, '换一段会正常新增一行')
    P.running = false
  }

  // ══════════ 4. 播完汇总 ══════════
  console.log('\n【播完汇总】')
  {
    const P = makePage()
    P.running = true
    P.total = 5
    P.planSec = 900
    P.rows = [
      { i: 0, type: 'archive', name: '开场与报时', dur: 84, fallback: false },
      { i: 1, type: 'archive', name: '新闻和报纸摘要', dur: 600, fallback: false },
      { i: 2, type: 'live', name: '街头巷尾 · 之一', dur: 70, fallback: false },
      { i: 3, type: 'music', name: '民乐选播 · 之一', dur: 38, fallback: false },
      { i: 4, type: 'live', name: '街头巷尾 · 之二', dur: 70, fallback: true }
    ]
    P.data.programs = P.buildPrograms(ITEMS)
    P.finish()

    eq(P.data.stage, 'ended', '进入播完屏')
    eq(P.data.playedCount, 5, '共 5 段（含 1 段兜底）')
    eq(P.data.lostCount, 1, '兜底段计 1')
    eq(P.data.playedText, '13:12', '总时长按实际播的累加（84+600+70+38 秒）')

    const names = P.data.endSummary.map(r => r.n)
    ok(names.indexOf('备用节目顶替') >= 0, '汇总里有「备用节目顶替」一行')
    const fb = P.data.endSummary.find(r => r.n === '备用节目顶替')
    eq(fb.v, '1 段', '兜底段数正确')
    ok(P.data.programs.every(p => p.mark === '✓'), '播完后所有条目都打勾')
    eq(P.data.programs[0].cls, 'done', '普通段 cls = done')
    eq(P.data.programs[2].cls, 'music done', '音乐段播完保持 music done')
    eq(P.lastIdx, 0, '播完了就不再记「上次听到」，避免下次只播最后一段')
  }

  // ══════════ 5. 续播 ══════════
  console.log('\n【续播】')
  {
    const P = makePage()
    P.running = false
    P.startSteps = () => {}
    P.begin = () => {}

    P.cur = 4
    P.onStop()                       // 停在第 5 段
    eq(P.data.resumeText, '上次听到 第 5 段', '收台后待机屏显示续播提示')
    eq(P.lastIdx, 4, '记下停在第 5 段（0 基）')

    P.running = false
    P.startPlay()
    eq(P.startFrom, 4, '按开机时真的从第 5 段开始')
    // 故意不在这里清：规划一旦失败（网断了、服务没起），人还得能接着听
    eq(P.lastIdx, 4, '规划成功前保留续播点')
    eq(P.data.resumeText, '上次听到 第 5 段', '规划成功前提示还在')

    // 规划成功 → 这时才消费续播点。
    // 前面为了不联网把 begin stub 掉了，这里换回真的。
    P.begin = def.begin.bind(P)
    P.running = true
    P.waitPlan = async () => ({ total: 16, items: ITEMS, estimateSec: 100 })
    P.playIdx = () => {}
    await P.begin()
    eq(P.lastIdx, 0, '真正开播后清空')
    eq(P.data.resumeText, '', '开播后不再显示续播提示')

    P.running = false
    P.startPlay(0)
    eq(P.startFrom, 0, '「再听一遍」显式从第 1 段开始')
  }

  // ══════════ 6. begin 的越界夹取 ══════════
  console.log('\n【越界夹取】')
  {
    const P = makePage()
    P.running = true
    P.host = 'http://127.0.0.1:7797'
    P.waitPlan = async () => ({ total: 16, items: ITEMS, estimateSec: 100 })
    P.playIdx = i => { P.startedAt = i }
    P.startFrom = 99
    await P.begin()
    eq(P.startedAt, 15, '续播索引超过总段数时夹到最后一集')

    P.startFrom = -3
    await P.begin()
    eq(P.startedAt, 0, '负数夹到第 1 段')
  }

  // ══════════ 7. 年份与刻度 ══════════
  console.log('\n【年份映射】')
  {
    const P = makePage()
    eq(P.data.years.length, 0, '初始 years 为空（onLoad 才建）')
    eq(P.buildYears().length, 24, '1949–1972 共 24 个年份')
    eq(P.yearIndex(1962), 13, '1962 是第 14 格')
    eq(P.yearPct(1949), '2.0', '左端夹到 2%')
    eq(P.yearPct(1972), '98.0', '右端夹到 98%')
    eq(P.yearPct(1960), '47.8', '1960 落在中间偏左')
  }

  // ══════════ 8. 地址校验 ══════════
  console.log('\n【地址校验】')
  {
    const P = makePage()
    P.isDevtools = false
    eq(P.normHost('http://10.20.0.1:7797/'), 'http://10.20.0.1:7797', '去掉结尾斜杠')
    eq(P.normHost('10.20.0.1:7797'), 'http://10.20.0.1:7797', '没写协议时自动补 http://')
    eq(P.normHost('http://10.20.0.1'), null, '没端口号拒绝')
    eq(P.normHost('http://localhost:7797'), null, '真机上拒绝 localhost')
    eq(P.normHost('   '), null, '空串拒绝')
    ok(P.data.hostWarn.indexOf('端口') >= 0 || P.data.hostWarn.indexOf('localhost') >= 0, '拒绝时会给出提示文案')
  }

  // ══════════ 9. 续播持久化 ══════════
  console.log('\n【续播持久化】')
  {
    const KEY = 'tm_radio_resume_v1'
    delete storage[KEY]

    const A = makePage()
    A.data.year = '1962'
    A.cur = 4
    A.running = false
    A.onStop()
    const saved = storage[KEY]
    ok(!!saved, '收台时写进了 storage（杀掉小程序也不丢）')
    if (saved) {
      eq(saved.idx, 4, '存的是第 5 段（0 基）')
      eq(saved.year, '1962', '续播点绑定了年份')
    }

    // 重开页面：同一个年份 → 恢复
    const B = makePage()
    B.data.year = '1962'
    B.restoreResume()
    eq(B.lastIdx, 4, '重进后 lastIdx 恢复')
    eq(B.data.resumeText, '上次听到 第 5 段', '待机屏文案恢复')

    // 换了年份 → 不认这条记录
    const C = makePage()
    C.data.year = '1963'
    C.restoreResume()
    eq(C.lastIdx, undefined, '年份对不上就不恢复')
    eq(C.data.resumeText, '', '也不显示文案')

    // 规划成功后会消费掉续播点
    const D = makePage()
    D.running = true
    D.host = 'http://127.0.0.1:7797'
    D.startFrom = 4
    D.waitPlan = async () => ({ total: 16, items: ITEMS, estimateSec: 100 })
    D.playIdx = () => {}
    D.setData({ resumeText: '上次听到 第 5 段' })
    await D.begin()
    eq(storage[KEY], undefined, '开始播放后清掉续播记录')
    eq(D.data.resumeText, '', '提示文案也清掉')
    eq(D.lastIdx, 0, 'lastIdx 归零')

    // 换年份要清掉旧记录（否则 1963 会套用 1962 的位置）
    const E = makePage()
    E.data.year = '1962'
    E.lastIdx = 4
    E.saveResume(4)
    E.setYear(1963)
    eq(storage[KEY], undefined, '换年份时清掉旧续播点')
    eq(E.lastIdx, 0, 'lastIdx 归零')
  }

  // ══════════ 10. 播放接线（与公共模块的对接） ══════════
  console.log('\n【播放接线】')
  {
    const P = makePage()
    P.running = true
    P.total = 4
    P.data.programs = P.buildPrograms(ITEMS)
    P.data.year = '1962'
    P.data.dateText = '10 月 16 日 · 星期二'
    // 用假的取段客户端，验证 playIdx 拿到 item 后确实挂给播放器
    P.segs = {
      get: () => null,
      drop: () => {},
      reset: () => {},
      stats: () => ({ fetched: 1, fallbacks: 0, invalid: 0 }),
      ensure: async () => ({ path: '/tmp/a.mp3', dur: 70, type: 'live', fallback: false, size: 5000 })
    }
    P.bindEvents()
    await P.playIdx(0)
    eq(bam.src, '/tmp/a.mp3', '公共模块给的本地文件被挂上播放器')
    ok(P.data.nowDur === '1:10' || P.data.nowDur === '0:00', '时长为 mm:ss 或等待播放器回报', P.data.nowDur)
    ok(/^1962年/.test(bam.title || ''), '锁屏标题以年份开头', bam.title)
    if (P.guardTimer) clearTimeout(P.guardTimer)
    P.running = false
  }

  // ══════════ 11. 音量推子：连续可拖，探测失败转假滑杆 ══════════
  // 官方属性表里没有 volume，社区实测说有。支持 → 真控制；
  // 不支持 → 「假滑杆」模式：滑块照常动、不弹提示、不再写播放器
  // （2026-11-03 用户拍板：外形先行，别拿 toast 破功）。
  console.log('\n【音量推子】')
  {
    const P = makePage()
    eq(P.data.volPct, 100, '默认满量程（不放大也不衰减）')
    eq(P.data.volOpen, false, '默认收起：只显示旋钮')
    eq(bam.volume, 1, '起播时播放器音量是 1')

    // 旋钮只是入口：点一下展开滑杆，再点一下收起（2026-11-04 用户要求）
    P.onVolToggle()
    eq(P.data.volOpen, true, '点旋钮展开滑杆')
    P.onVolToggle()
    eq(P.data.volOpen, false, '再点旋钮收起')
    P.onVolToggle()
    eq(P.data.volOpen, true, '展开状态可以反复切换')

    // 模拟拖到中点
    P.volRect = { left: 0, width: 100 }
    P.applyVolTouch({ touches: [{ clientX: 50 }] })
    eq(P.data.volPct, 50, '拖到中点读数 50')
    eq(bam.volume, 0.5, '真写进了播放器实例')

    P.applyVolTouch({ touches: [{ clientX: 120 }] })
    eq(P.data.volPct, 100, '拖出右边界夹到 100')
    P.applyVolTouch({ touches: [{ clientX: -5 }] })
    eq(P.data.volPct, 0, '拖出左边界夹到 0')

    // 拖回满量程，再验证「补刀」：换 src 会重置音量，按当前读数重写
    P.applyVolTouch({ touches: [{ clientX: 100 }] })
    eq(P.data.volPct, 100, '拖回 100')
    bam.volume = 0.42
    P.applyVolume()
    eq(bam.volume, 1, '起播前无参补写按当前读数')
    bam.volume = 0.42
    P.pushVolume(true)
    eq(bam.volume, 1, '松手补刀走的是同一条路')
    ok(toasts.length === 0 || !toasts.some(t => /音量/.test(t || '')), '正常拖动不弹档位 toast')
  }
  {
    // 播放中也要能调：写进去立刻生效，不打断播放界面（2026-11-04 用户要求）
    const P = makePage()
    P.data.stage = 'playing'
    P.running = true
    P.volRect = { left: 0, width: 100 }
    bam.paused = false
    P.applyVolTouch({ touches: [{ clientX: 70 }] })
    eq(P.data.volPct, 70, '播放中拖到 70')
    eq(bam.volume, 0.7, '播放中立刻写进播放器（一边听一边调）')
    eq(P.data.stage, 'playing', '调音量不会打断播放界面')
    ok(P.running === true, '调音量不会把播放停掉')
    bam.paused = true
    P.running = false
  }
  {
    // 关键的一条：基础库没有 volume 时 → 假滑杆。
    // 滑块照常动（外形先行），但不写播放器、也不弹任何提示。
    const P = makePage()
    const desc = Object.getOwnPropertyDescriptor(bam, 'volume')
    const sink = 1
    Object.defineProperty(bam, 'volume', {
      configurable: true,
      get: () => sink,
      set: () => {}          // 写不进去，读回来还是旧值
    })
    toasts.length = 0
    P.volRect = { left: 0, width: 100 }
    P.applyVolTouch({ touches: [{ clientX: 30 }] })
    eq(P.data.volPct, 30, '不支持时滑块照常动（外形先行）')
    eq(P.volSupported, false, '探测标记为不支持')
    eq(toasts.length, 0, '不弹任何提示（假滑杆不破功）')

    // 假滑杆模式下起播补刀是空操作，但不能崩
    P.applyVolume()
    eq(bam.volume, 1, '假滑杆模式下起播补刀不影响播放')

    if (desc) Object.defineProperty(bam, 'volume', desc)
    else delete bam.volume
  }

  // ══════════ 汇总 ══════════
  console.log('\n' + '-'.repeat(60))
  if (fails.length) {
    console.log('失败 ' + fails.length + ' 项，通过 ' + pass + ' 项：')
    fails.forEach(f => console.log('  ✗ ' + f))
    process.exit(1)
  }
  console.log('全部通过：' + pass + ' 项')
}

main().catch(e => {
  console.error('测试自己崩了：' + (e && e.stack || e))
  process.exit(1)
})
