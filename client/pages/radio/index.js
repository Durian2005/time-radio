// 时光电台 · 真机 UI
// ------------------------------------------------------------------
// 这一页是「给用户看的」，不是「给工程师看的」。
// 链路一行没重写：仍然是 pages/live 那套已被真机验证的逻辑
//   /plan → /seg?i=&wait= → downloadFile → BackgroundAudioManager
// 区别只有两处：
//   ① 状态机换成人能理解的五个：待机 / 调谐 / 搜台 / 播放中 / 播完
//   ② 所有技术量（合成 ms、间隙、提前量、兜底）都不上屏，
//      失败一律翻译成「信号减弱」，并且不中断声音
//
// 隐藏入口：长按频率窗上的铜牌 3 秒 → pages/live（原来那页调试表格）

const { req, sleep, createSegmentClient } = require('../common/player.js')
const { post } = require('../../api.js')
const { createEventQueue } = require('../common/events.js')
const { STORE_HOST, DEFAULT_HOST, API } = require('../../config.js')

const STORE_RESUME = 'tm_radio_resume_v1'
const DEPTH = 2
const WAIT_CUR = 8000
const WARM_DEADLINE = 25000

const YEAR_MIN = 1949
const YEAR_MAX = 1972
const AVAIL_YEAR = '1962'      // M3 素材到位前，只有这一年录好了

// 音量推子：横向连续滑动（0–100），替代上一版的三档旋钮。
// 只衰减不放大：100 = 播放器原音量，手机侧键仍是总音量，两个维度分开。
//
// BackgroundAudioManager 的官方属性表里没有 volume（只有
// src/startTime/title/epname/singer/coverImgUrl/webUrl/protocol/playbackRate），
// 但社区实测说这个实例属性存在。处理办法：
//   写入后立刻读回，读不回来说明基础库没有它 → this.volSupported = false，
//   进入「假滑杆」模式：滑块照常动、不弹提示、不再写播放器。
//   （2026-11-03 用户拍板：外形先行，别拿 toast 破功。）
const CN = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十',
  '十一', '十二', '十三', '十四', '十五', '十六']

function two(n) { return n < 10 ? '0' + n : '' + n }
function mmss(sec) {
  const s = Math.max(0, Math.round(sec || 0))
  return Math.floor(s / 60) + ':' + two(s % 60)
}

Page({
  data: {
    sb: 44,
    indH: 50,
    stage: 'boot',              // boot | tuning | searching | playing | ended

    host: '',
    hostDraft: '',
    hostWarn: '',
    hostReady: false,
    showPair: false,

    year: '1962',
    dateText: '10 月 16 日 · 星期二',
    resumeText: '',
    needlePct: 56.5,
    dragging: false,
    knobPx: 88,
    miniKnobPx: 38,
    volPct: 100,
    volOpen: false,
    total: 16,
    totalText: '21:59',

    step: 0,
    programs: [],
    curNo: 0,
    nowName: '',
    nowCur: '0:00',
    nowDur: '0:00',
    nowProg: 0,
    scrollTo: '',
    sigWeak: false,
    paused: false,
    askStop: false,
    // C-3b 播前确认：有家人留言时先问一句，不自动响（FEATURES_V2 §3.5）
    askShow: false,
    askFrom: '',
    askDur: 0,

    playedCount: 0,
    lostCount: 0,
    playedText: '—',
    endSummary: [],

    years: [],
    tuneIdx: 0,
    tuneVal: [13],
    tuneYear: '1962',
    tuneOk: true,

    // 配对面板两态：input（填地址）→ code（显示家庭码）
    pairStage: 'input',
    familyCode: ''
  },

  onLoad() {
    // 状态栏高度：页面用了 navigationStyle:custom，得自己留出刘海
    let sb = 44
    let indH = 50
    let knobPx = 76
    let miniKnobPx = 38
    try {
      const info = wx.getSystemInfoSync()
      sb = info.statusBarHeight || 44
      this.isDevtools = info.platform === 'devtools'
      // picker-view 的 indicator-style 用 px 最稳，96rpx 换算成当前屏幕的 px
      // 轮盘一行 88rpx、旋钮 146rpx，都换算成 px 用内联样式下发 ——
      // rpx 在多列 flex 里曾被拉成椭圆，px 是确定的
      const w = info.windowWidth || 375
      indH = Math.round(88 * w / 750)
      knobPx = Math.round(170 * w / 750)
      miniKnobPx = Math.round(76 * w / 750)
    } catch (e) { this.isDevtools = false }
    this.setData({
      sb: sb, indH: indH, knobPx: knobPx, miniKnobPx: miniKnobPx, years: this.buildYears(),
      tuneIdx: this.yearIndex(1962), tuneVal: [this.yearIndex(1962)],
      needlePct: this.yearPct(1962)
    })

    const saved = wx.getStorageSync(STORE_HOST)
    if (saved) {
      this.setData({ host: saved, hostDraft: saved })
      this.ping(saved).then(ok => {
        if (ok) this.loadPlanQuiet(saved)
      })
    } else {
      // 开发者工具里 localhost 就是电脑自己，先垫上，省得每次手打
      const d = this.isDevtools ? DEFAULT_HOST : ''
      this.setData({ hostDraft: d, showPair: !d, host: d })
      if (d) this.ping(d).then(ok => { if (ok) this.loadPlanQuiet(d) })
    }

    this.bam = wx.getBackgroundAudioManager()
    // 取段交给公共模块；这一页不订阅过程事件（技术细节不上屏）
    this.segs = createSegmentClient({
      getHost: () => this.host,
      getTotal: () => this.total,
      isRunning: () => this.running
    })
    this.bindEvents()
    this.restoreResume()

    // 旁路事件流：失败静默，不影响播放（见 pages/common/events.js）
    this.events = createEventQueue({ getHost: () => this.data.host })

  },

  onShow() {
    // 从后台或被 navigateTo 出去的页面回来时：
    // ① 播放中但被系统暂停过 → 把按钮状态对齐，别让 UI 显示「正在播」实际没声
    // ② 已经回到待机屏却还有声音（在工程师模式那页点过播放）→ 收掉，避免「看不见的广播」
    const b = this.bam
    if (!b) return
    if (this.data.stage === 'playing') {
      const p = !!b.paused
      if (p !== this.data.paused) this.setData({ paused: p })
    } else if (this.data.stage === 'boot' && b.paused === false) {
      try { b.stop() } catch (e) {}
    }
  },

  onHide() {
    // 切后台/切页时尽量把攒着的事件发出去；发不出去也不影响播放
    if (this.events) this.events.flush()
  },

  onUnload() {
    this.running = false
    this.clearSteps()
    if (this.events) this.events.stop()
    try { this.bam.stop() } catch (e) {}
  },

  // ---------- 年份轮盘 ----------
  buildYears() {
    const list = []
    for (let y = YEAR_MIN; y <= YEAR_MAX; y++) list.push({ y: y, ok: String(y) === AVAIL_YEAR })
    return list
  },
  yearIndex(y) {
    return y - YEAR_MIN
  },
  // 年份在刻度盘上的百分比位置
  yearPct(y) {
    const p = (y - YEAR_MIN) / (YEAR_MAX - YEAR_MIN) * 100
    return Math.max(2, Math.min(98, p)).toFixed(1)
  },
  setYear(y) {
    const next = String(y)
    if (next !== this.data.year) {
      // 换了年份，上一年的续播点就不作数了
      this.lastIdx = 0
      this.clearResume()
      this.setData({ year: next, needlePct: this.yearPct(y), resumeText: '' })
      return
    }
    this.setData({ year: next, needlePct: this.yearPct(y) })
  },

  // ---------- 刻度盘拖动 ----------
  // 真实收音机是「拨指针」，不是「转旋钮」。指针能拖，年窗跟着走，
  // 松手落在没录的年份会自动弹回 1962 —— 不给老人留一个空档。
  measureDial() {
    wx.createSelectorQuery().in(this).select('#dial').boundingClientRect(r => {
      if (r && r.width) this.dialRect = r
    }).exec()
  },
  onDialStart(e) {
    if (this.running || this.data.stage !== 'boot') return
    this.dragging = true
    this.setData({ dragging: true })
    if (!this.dialRect) this.measureDial()
    this.applyDial(e)
  },
  onDialMove(e) {
    if (!this.dragging) return
    this.applyDial(e)
  },
  onDialEnd() {
    if (!this.dragging) return
    this.dragging = false
    this.setData({ dragging: false })
    const y = this.data.year
    if (y !== AVAIL_YEAR) {
      wx.showToast({ title: '这一年还没录好', icon: 'none', duration: 1200 })
      this.setYear(AVAIL_YEAR)
    }
  },
  applyDial(e) {
    const t = e.touches && e.touches[0]
    if (!t || !this.dialRect) return
    const p = Math.max(0, Math.min(1, (t.clientX - this.dialRect.left) / this.dialRect.width))
    this.setYear(Math.round(YEAR_MIN + p * (YEAR_MAX - YEAR_MIN)))
  },
  // ---------- 音量推子 ----------
  // 默认只看旋钮（旋钮只是入口，不随音量转 —— 2026-11-04 用户要求）；
  // 点旋钮在下方就地展开滑杆，再点旋钮收起，展开后一直留着直到再点。
  // 手势和刻度盘同一套：touchstart/move/end + 量一次轨道矩形。
  // 拖动中节流写（120ms 一刀），松手补最终值；探测失败后滑块变成纯装饰。
  onVolToggle() {
    const open = !this.data.volOpen
    this.volRect = null
    // 展开后立刻量一次轨道，否则用户第一下拖动会因为没有矩形而丢掉
    this.setData({ volOpen: open }, () => { if (open) this.measureVol() })
  },
  measureVol() {
    // 待机页和播放页各有一条轨道（同一时刻只渲染一条），按当前界面挑 id
    const sel = this.data.stage === 'playing' ? '#fader-p' : '#fader'
    wx.createSelectorQuery().in(this).select(sel).boundingClientRect(r => {
      if (r && r.width) this.volRect = r
    }).exec()
  },
  onVolStart(e) {
    this.volDragging = true
    this.volFrom = this.data.volPct
    if (!this.volRect) this.measureVol()
    this.applyVolTouch(e)
  },
  onVolMove(e) {
    if (!this.volDragging) return
    this.applyVolTouch(e)
  },
  onVolEnd() {
    if (!this.volDragging) return
    this.volDragging = false
    this.pushVolume(true)
    const from = this.volFrom
    const to = this.data.volPct
    this.volFrom = null
    if (this.events && typeof from === 'number' && from !== to) {
      this.events.add(to > from ? 'volume_up' : 'volume_down', { meta: { from, to } })
    }
  },
  applyVolTouch(e) {
    const t = e.touches && e.touches[0]
    if (!t || !this.volRect) return
    const p = Math.max(0, Math.min(1, (t.clientX - this.volRect.left) / this.volRect.width))
    const pct = Math.round(p * 100)
    if (pct === this.data.volPct) return
    this.setData({ volPct: pct })
    this.pushVolume()
  },
  // 拖动中节流；force=true 是松手/起播的「补刀」，绕过节流。
  pushVolume(force) {
    const now = Date.now()
    if (!force && this.lastVolWrite && now - this.lastVolWrite < 120) return
    this.lastVolWrite = now
    this.applyVolume()
  },
  // 写入音量并立刻读回，返回值就是「是否真的生效」。
  // 不传值时按当前 volPct 重放一次 —— 换 src 之后部分机型会把音量重置，需要补一刀。
  // 读不回来就标记 volSupported=false，之后整体进入假滑杆模式（见文件头注释）。
  applyVolume(pct) {
    const p = typeof pct === 'number' ? pct : (this.data.volPct == null ? 100 : this.data.volPct)
    const b = this.bam
    if (!b || this.volSupported === false) return false
    const v = p / 100
    try {
      b.volume = v
      if (b.volume !== v) { this.volSupported = false; return false }
      return true
    } catch (e) {
      this.volSupported = false
      return false
    }
  },

  onTune() {
    if (this.running) return
    const y = parseInt(this.data.year, 10) || 1962
    const idx = this.yearIndex(y)
    this.setData({
      stage: 'tuning',
      tuneYear: String(y),
      tuneIdx: idx,
      tuneVal: [idx],
      tuneOk: y === parseInt(AVAIL_YEAR, 10)
    })
  },
  onWheel(e) {
    const idx = (e.detail.value && e.detail.value[0]) || 0
    const it = this.data.years[idx]
    if (!it) return
    this.setData({ tuneIdx: idx, tuneYear: String(it.y), tuneOk: !!it.ok })
  },
  onLockYear() {
    if (this.data.tuneOk) {
      this.setData({ stage: 'boot' })
      const y = parseInt(this.data.tuneYear, 10)
      this.setYear(y)
      this.saveMemory(this.data.host, y)
      return
    }
    // 落在没录的年份不是死路：点一下自己回到 1962
    wx.showToast({ title: '先听 1962 年', icon: 'none', duration: 1200 })
    const idx = this.yearIndex(1962)
    this.setData({ tuneIdx: idx, tuneVal: [idx], tuneYear: AVAIL_YEAR, tuneOk: true })
  },
  onBackBoot() {
    if (this.running) return
    this.setData({ stage: 'boot' })
  },

  // ---------- 续播 ----------
  // 只存「第几段 + 哪一年」，不存播放位置：收音机是按节目走的，
  // 精确到秒的续播对老人没意义，反而容易听到半句话。
  resumeLabel(idx) {
    return idx > 0 ? ('上次听到 第 ' + (idx + 1) + ' 段') : ''
  },
  saveResume(idx) {
    const i = idx || 0
    try {
      if (i > 0) {
        wx.setStorageSync(STORE_RESUME, { year: String(this.data.year), idx: i, at: Date.now() })
      } else {
        wx.removeStorageSync(STORE_RESUME)
      }
    } catch (e) { /* 存不了就算了，不影响播放 */ }
  },
  clearResume() {
    try { wx.removeStorageSync(STORE_RESUME) } catch (e) {}
  },
  restoreResume() {
    let saved = null
    try { saved = wx.getStorageSync(STORE_RESUME) } catch (e) { saved = null }
    if (!saved || typeof saved.idx !== 'number' || saved.idx <= 0) return
    // 续播点必须绑年份：换一年还套用旧位置，等于跳着听
    if (String(saved.year) !== String(this.data.year)) return
    this.lastIdx = saved.idx
    this.setData({ resumeText: this.resumeLabel(saved.idx) })
  },

  // ---------- 配对 ----------
  onHostInput(e) {
    this.setData({ hostDraft: e.detail.value, hostWarn: '' })
  },
  // 任何时候都能关掉配对面板。
  // 之前写成「没配对成功就不给关」，结果点遮罩毫无反应 —— 首次打开的用户
  // 除了填地址没有第二条路，只能退出小程序。这是这次「回不去」的一半原因。
  onClosePair() {
    this.setData({ showPair: false, pairStage: 'input' })
  },
  normHost(h) {
    let v = (h || '').trim().replace(/\/+$/, '')
    if (!v) return null
    if (!/^https?:\/\//.test(v)) v = 'http://' + v
    if (!/^https?:\/\/[^/:]+:\d{2,5}$/.test(v)) {
      this.setData({ hostWarn: '地址要带端口号，形如 http://10.20.0.1:7797' })
      return null
    }
    if (!this.isDevtools && /(localhost|127\.0\.0\.1)/i.test(v)) {
      this.setData({ hostWarn: '真机上 localhost 指手机自己，要填电脑内网 IP' })
      return null
    }
    return v
  },

  async ping(host) {
    try {
      const r = await req(host + API.health, 4000)
      return !!(r && r.statusCode === 200)
    } catch (e) { return false }
  },

  async onPair() {
    const h = this.normHost(this.data.hostDraft)
    if (!h) return
    wx.showLoading({ title: '对频中', mask: true })
    const ok = await this.ping(h)
    wx.hideLoading()
    if (!ok) {
      this.setData({ hostWarn: '连不上这台电脑 —— 确认调度器在跑、IP 没变' })
      return
    }
    wx.setStorageSync(STORE_HOST, h)
    this.setData({ host: h, hostReady: true, hostWarn: '' })
    this.loadPlanQuiet(h)
    this.saveMemory(h)

    // 从「开机」触发的配对不展示家庭码，别挡住正在等的播放
    if (this.autoStart) {
      this.autoStart = false
      this.setData({ showPair: false })
      this.startPlay()
      return
    }

    // 首次配对才显示家庭码；取不到就按原来的行为直接关掉面板
    const code = await this.fetchFamilyCode(h)
    if (code) this.setData({ pairStage: 'code', familyCode: code })
    else this.setData({ showPair: false })
  },

  onPairDone() {
    this.setData({ showPair: false, pairStage: 'input' })
  },

  async fetchFamilyCode(host) {
    try {
      const r = await req(host + API.familyCode, 3000)
      if (r && r.statusCode === 200 && r.data && r.data.code) return String(r.data.code)
    } catch (e) {}
    return ''
  },

  // 台本记忆（F3）：这一版只落库，不参与选内容。
  // 「地方 / 行当」等子女端做出来再写，这里只记年份。
  async saveMemory(host, year) {
    const y = parseInt(year != null ? year : this.data.year, 10)
    if (!host || !y || this.memYear === y) return
    this.memYear = y
    try { await post(host + API.memory, { year: y, remember: true }, 3000) } catch (e) {}
  },


  // 待机屏上把「期数 / 全长」填出来，让人知道这一期多长
  async loadPlanQuiet(host) {
    try {
      const r = await req(host + API.plan, 6000)
      const j = r.data
      if (!j || !j.ok) return
      if (j.state === 'ready' && j.total > 0) {
        this.setData({
          hostReady: true,
          total: j.total,
          totalText: mmss(j.estimateSec),
          programs: this.buildPrograms(j.items)
        })
      } else {
        this.setData({ hostReady: true })
      }
    } catch (e) { /* 静默：待机屏不需要报错 */ }
  },

  // ---------- 开机 ----------
  async onPower() {
    if (this.running) return
    if (!this.data.host) { this.setData({ showPair: true }); return }

    if (!this.data.hostReady) {
      const ok = await this.ping(this.data.host)
      if (!ok) {
        this.setData({
          showPair: true, hostDraft: this.data.host,
          hostWarn: '连不上这台电脑 —— 确认调度器在跑、IP 没变'
        })
        return
      }
      this.setData({ hostReady: true })
    }
    this.startPlay()
  },

  startPlay(from) {
    if (this.running) return
    this.host = this.data.host
    this.running = true
    // 换界面后旧轨道的矩形就不作数了，重新量
    this.volRect = null
    if (this.segs) this.segs.reset()
    this.rows = []
    this.playedSet = {}
    this.fallbacks = 0
    this.skips = 0
    this.netFail = 0
    this.total = 0
    this.cur = 0

    // 从第几段开始：显式传参优先（「再听一遍」传 0），否则接着上次停的位置。
    // 待机屏写着「上次听到 第 5 段」，按下开机就必须真从第 5 段起 ——
    // 文案承诺了行为就得兑现，否则老人会以为机器根本没记住。
    // 这里**不清** lastIdx / resumeText：规划一旦失败，人还得能接着听
    this.startFrom = (from != null) ? from : (this.lastIdx || 0)

    this.setData({
      stage: 'searching', step: 0, sigWeak: false, paused: false,
      askStop: false, programs: [], curNo: 0, nowProg: 0,
      nowCur: '0:00', nowDur: '0:00'
    })
    this.startSteps()
    this.begin()
  },

  // 搜台的四个步骤：纯装饰，但要说人话
  startSteps() {
    this.clearSteps()
    this.stepTimers = [
      setTimeout(() => this.setData({ step: 1 }), 350),
      setTimeout(() => this.setData({ step: 2 }), 900),
      setTimeout(() => this.setData({ step: 3 }), 1700)
    ]
  },
  clearSteps() {
    (this.stepTimers || []).forEach(t => clearTimeout(t))
    this.stepTimers = []
  },

  async begin() {
    try {
      const plan = await this.waitPlan(this.host)
      if (!this.running) return
      this.total = plan.total
      this.planSec = plan.estimateSec || 0
      this.setData({
        total: plan.total,
        totalText: mmss(this.planSec),
        programs: this.buildPrograms(plan.items)
      })
      const from = Math.max(0, Math.min(this.startFrom || 0, plan.total - 1))
      this.startFrom = 0

      // —— C-3b 播前确认 ——
      // FEATURES_V2 §3.5：每条留言播之前都要老人点一下，不许自动响。
      // 服务端把 `ask: true` + `from` 放在第 0 段上（family 段），这里消费它们。
      //
      // 顺带修掉一个洞：以前开机固定从"上次听到的那一段"续播，而留言插在第 0 段，
      // 于是老人直接点「开机」永远听不到留言（必须点「再听一遍」才行）。
      // 现在改成：发现第 0 段是留言，就先问；问过了再决定从哪一段开始播。
      const first = (plan.items && plan.items[0]) || null
      if (first && first.ask) {
        // 称呼统一：孙辈在口语里叫「孩子」，跟服务端主持人引入语保持一致
        const who = first.from === '孙辈' ? '孩子' : (first.from || '家人')
        // 令牌藏在段的 url 里（?t=...），退回队列时要用；
        // voiceId 服务端有时不透出，也从 url 里兜一层（/voice/<8位hex>-intro.mp3）
        const mt = /[?&]t=([^&]+)/.exec(first.url || '')
        const mid = /\/voice\/([a-f0-9]{8})/.exec(first.url || '')
        this.pendingAsk = {
          voiceId: first.voiceId || (mid ? mid[1] : ''),
          from: who,
          token: mt ? decodeURIComponent(mt[1]) : ''
        }
        // 注意：此刻**不消费**续播点 —— 老人要是选「等会儿」，
        // 还得从他上次停的地方接着听，所以先把序号存起来。
        this.pendingResumeFrom = from

        // 今天已经说过"不听了"：别再问，但也别把这封信吃掉 —— 退回队列，改天再问
        if (this.askSkippedToday(first)) {
          this.releaseLetter()
          this.consumeResume()
          this.playIdx(this.nextProgramFrom(from))
          return
        }

        this.setData({
          askShow: true,
          askFrom: who,
          askDur: Number(first.dur) || 0
        })
        return
      }

      this.consumeResume()
      this.playIdx(from)
    } catch (e) {
      this.running = false
      this.clearSteps()
      this.setData({
        stage: 'boot', showPair: true, hostDraft: this.data.host,
        hostWarn: '对不上频率 —— ' + ((e && e.message) || e)
      })
    }
  },

  /** 续播点用过就清掉：规划已经成功，这一份进度不再需要 */
  consumeResume() {
    this.lastIdx = 0
    this.clearResume()
    this.setData({ resumeText: '' })
  },

  /** 这条留言今天是不是已经被说过"今天不听" */
  askSkippedToday(item) {
    try {
      const s = wx.getStorageSync('ask_skip_v1') || null
      if (!s || !s.id) return false
      // id 统一从 pendingAsk 取：服务端有时不透出 voiceId，pendingAsk 已从 url 兜了一层。
      // 两处各取各的会出现"记了但比不中"，同一天反复问同一封信。
      const id = (this.pendingAsk && this.pendingAsk.voiceId) || (item && item.voiceId) || ''
      if (!id || s.id !== id) return false
      const d = new Date()
      const day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
      return s.day === day
    } catch (e) {
      return false
    }
  },

  // —— 播前确认的三个回答 ——
  // 「听」：从第 0 段开始，播完留言自然接着播节目
  onAskListen() {
    this.setData({ askShow: false })
    this.consumeResume()
    this.playIdx(0)
  },

  // 「等会儿」：这次先不听，直接从上次停的地方接着听节目；
  // 同时把信退回队列 —— 否则服务端 insertedAt 已经写了，这封信就永远消失了。
  onAskLater() {
    this.setData({ askShow: false })
    const from = this.pendingResumeFrom || 0
    this.releaseLetter()
    this.consumeResume()
    this.playIdx(this.nextProgramFrom(from))
  },

  /** 把"没听"的信退回队列。失败也不打断播节目 —— 最多是这封信丢了，不能让机器停在这儿 */
  releaseLetter() {
    const p = this.pendingAsk || {}
    if (!p.voiceId) return
    const q = p.token ? ('?t=' + encodeURIComponent(p.token)) : ''
    post(this.host + '/voice/' + p.voiceId + '/uninsert' + q, {}, 5000).catch(() => {})
    p.voiceId = '' // 一封信只退一次
  },

  /** 跳过留言时的起始段：留言占第 0 段，所以最早从第 1 段开始，且不越界 */
  // 已知代价：续播点存的是"段序号"，而留言插进第 0 段会把后面所有段整体后移一位。
  // 如果这条留言是今天才插进去的，老人的续播点就会差一段（约十几秒的内容）。
  // 换成按段名匹配能彻底解决，但要动存储结构；这里按"宁可差一段"处理。
  nextProgramFrom(from) {
    const n = this.total || 1
    const i = (from && from >= 1) ? from : 1
    return Math.max(0, Math.min(i, n - 1))
  },

  // 「今天不听了」：同上，并记住今天别再问这条
  onAskNoToday() {
    try {
      const d = new Date()
      const day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate()
      wx.setStorageSync('ask_skip_v1', {
        id: (this.pendingAsk && this.pendingAsk.voiceId) || '',
        day: day
      })
    } catch (e) {}
    this.onAskLater()
  },

  async waitPlan(host) {
    const t0 = Date.now()
    let nudged = false
    for (;;) {
      if (!this.running) throw new Error('已停止')
      const r = await req(host + API.plan, 8000)
      const j = r.data
      if (!j || !j.ok) throw new Error('调度器没应答')
      if (j.state === 'ready' && j.total > 0) return j
      if (j.state === 'failed') throw new Error('节目单没排出来')
      if (j.state === 'idle' && !nudged) {
        nudged = true
        await req(host + API.reset, 20000)
      }
      if (Date.now() - t0 > 40000) throw new Error('等太久了')
      await sleep(400)
    }
  },

  // ---------- 节目单 ----------
  // 技术名（小事件三 / 年代音乐二）全部翻译成电台节目名。
  buildPrograms(items) {
    let m = 0
    let l = 0
    return (items || []).map((it, idx) => {
      let name = ''
      let cls = ''
      if (it.type === 'archive') {
        name = (it.name || '').indexOf('开场') >= 0 ? '开场与报时' : '新闻和报纸摘要'
      } else if (it.type === 'music') {
        name = '民乐选播 · 之' + CN[m++ % CN.length]
        cls = 'music'
      } else if (it.type === 'family') {
        // 家人留言段（F1）：服务端已给出「女儿留言」这类名称，不要翻成街头巷尾
        name = it.name || '家人留言'
      } else {
        name = '街头巷尾 · 之' + CN[l++ % CN.length]
      }
      return {
        i: idx,
        name: name,
        cls: cls,
        mark: String(idx + 1),
        durText: it.dur ? mmss(it.dur) : ''
      }
    })
  },

  markPrograms(cur) {
    const list = this.data.programs.map(p => {
      const o = Object.assign({}, p)
      // 必须先剥掉旧的状态后缀再拼。否则「已完成的音乐段」第二次标记时
      // p.cls 已经是 'music done'，不再等于 'music'，music 修饰类被吃掉，
      // 样式降级成普通条目（真机上表现为蓝色小标题变灰）。
      const base = (p.cls || '').replace(/\s*(done|cur)$/, '')
      if (p.i < cur) { o.cls = base ? base + ' done' : 'done'; o.mark = '✓' }
      else if (p.i === cur) { o.cls = base ? base + ' cur' : 'cur'; o.mark = '▸' }
      else { o.cls = base }
      return o
    })
    this.setData({
      programs: list,
      curNo: cur + 1,
      scrollTo: 'q' + Math.max(0, cur - 1)
    })
  },

  // 取一段音频交给公共模块（pages/common/player.js）。
  // 这一页刻意不订阅任何过程事件：技术细节不上屏，失败只表现为「信号减弱」。
  segs: null,

  // ---------- 播放 ----------
  async playIdx(i) {
    if (!this.running) return
    this.cur = i
    const prog = this.data.programs[i]
    const patch = {
      step: 4,
      nowName: prog ? prog.name : '第 ' + (i + 1) + ' 段',
      nowDur: prog && prog.durText ? prog.durText : '--:--',
      nowCur: '0:00',
      nowProg: 0
    }
    // 首段还停在「搜台」屏上就别急着跳走 —— 等真的出声（onPlay）再进播放页。
    // 否则搜台动画一闪而过，看着像闪屏。
    if (this.data.stage !== 'searching') patch.stage = 'playing'
    this.setData(patch)
    this.markPrograms(i)

    // 保险：万一 onPlay 没来（某些机型首帧慢），搜台屏最多待 6 秒就进播放页
    const guard = setTimeout(() => {
      if (this.running && this.data.stage === 'searching') {
        this.setData({ stage: 'playing' })
      }
    }, 6000)
    this.guardTimer = guard

    // 后面两段先备着 —— 「用户不用等」的全部秘密就在这两行
    for (let k = 1; k <= DEPTH; k++) {
      if (i + k < this.total) this.segs.ensure(i + k, WARM_DEADLINE).catch(() => {})
    }

    let item = this.segs.get(i)
    if (!item) item = await this.segs.ensure(i, WAIT_CUR)
    if (!this.running) return
    if (!item) { this.skip(i); return }

    this.curItem = item
    this.setData({
      sigWeak: !!item.fallback,
      nowDur: item.dur ? mmss(item.dur) : this.data.nowDur
    })

    const y = this.data.year
    const d = this.data.dateText.replace(/\s/g, '').split('·')[0]
    this.bam.title = y + '年' + d + '· 时光电台'
    this.bam.epname = (item.fallback ? '街头巷尾' : (this.data.nowName)) + ' · 时光人民广播电台'
    this.bam.singer = '时光人民广播电台'
    // 换 src 之后部分机型会把实例音量重置成 1，所以每次起播都补一刀。
    // 探测不到 volume 时这里返回 false，是空操作，不影响播放。
    this.applyVolume()
    this.bam.src = item.path
  },

  skip(i) {
    if (this.events) this.events.add('seg_skip', { i })
    this.skips++
    if (this.skips >= 3) { this.finish(false); return }
    if (i < this.total - 1) this.playIdx(i + 1)
    else this.finish(true)
  },

  bindEvents() {
    const b = this.bam
    const on = (n, f) => { if (typeof b[n] === 'function') b[n](f) }

    on('onPlay', () => {
      if (!this.running) return
      this.netFail = 0
      this.clearSteps()
      if (this.guardTimer) { clearTimeout(this.guardTimer); this.guardTimer = null }
      this.setData({ stage: 'playing', step: 4, paused: false, askStop: false })

      // 同一段可能被播两次：本地临时文件失效 → 重取 → 再挂 src（onError 路径），
      // 或者用户点了「上一段」再点回来。播完汇总按 rows 累加，
      // 重复 push 会让「一共播了」和「共 N 段」虚高 —— 验收看的就是这两个数。
      if (this.playedSet[this.cur]) {
        if (this.events) this.events.add('seg_repeat', { i: this.cur })
        return
      }
      this.playedSet[this.cur] = true
      if (this.events) this.events.add('seg_play', { i: this.cur })

      const item = this.segs.get(this.cur) || {}
      this.rows.push({
        i: this.cur,
        type: item.type || 'live',
        name: this.data.nowName,
        dur: item.dur || 0,
        fallback: !!item.fallback
      })
    })

    on('onEnded', () => {
      if (!this.running) return
      if (this.cur < this.total - 1) this.playIdx(this.cur + 1)
      else this.finish(true)
    })

    on('onPause', () => {
      if (!this.running) return
      this.setData({ paused: true })
    })

    on('onTimeUpdate', (e) => {
      if (!this.running || this.data.askStop) return
      const now = Date.now()
      if (this.lastTick && now - this.lastTick < 500) return
      this.lastTick = now
      const ct = (e && e.currentTime) || 0
      const dur = (e && e.duration) || (this.curItem && this.curItem.dur) || 0
      const pct = dur > 0 ? Math.min(100, Math.round(ct / dur * 100)) : 0
      this.setData({
        nowCur: mmss(ct),
        nowDur: dur > 0 ? mmss(dur) : this.data.nowDur,
        nowProg: pct
      })
    })

    on('onError', () => {
      if (!this.running) return
      this.netFail = (this.netFail || 0) + 1
      if (this.netFail <= 1) {
        // 临时文件被系统回收过一次：丢掉重取，不惊动用户
        this.segs.drop(this.cur)
        this.setData({ sigWeak: true })
        setTimeout(() => { if (this.running) this.playIdx(this.cur) }, 300)
        return
      }
      this.netFail = 0
      this.setData({ sigWeak: true })
      this.skip(this.cur)
    })
  },

  // ---------- 播放中的三个按钮 ----------
  onTogglePause() {
    this.setData({ paused: !this.data.paused }, () => {
      try {
        if (this.data.paused) this.bam.pause()
        else this.bam.play()
      } catch (e) {}
    })
  },
  // 手动跳段必须先 stop() 再挂 src。
  // 老坑：本地文件播放失败后直接覆盖 bam.src 会被系统忽略，表现为「点了没反应」。
  jumpTo(i) {
    if (!this.running) return
    if (i < 0 || i >= this.total) return
    try { this.bam.stop() } catch (e) {}
    setTimeout(() => { if (this.running) this.playIdx(i) }, 80)
  },

  onNextSeg() {
    if (!this.running) return
    if (this.cur < this.total - 1) this.jumpTo(this.cur + 1)
  },
  onRestartSeg() {
    if (!this.running) return
    if (this.cur > 0) this.jumpTo(this.cur - 1)
    else { try { this.bam.seek(0) } catch (e) {} }
  },

  onAskStop() { this.setData({ askStop: true }) },
  onCancelStop() { this.setData({ askStop: false }) },
  onStop() {
    if (this.events) {
      this.events.add('session_end', { meta: { reason: 'stop', at: this.cur || 0 } })
    }
    this.running = false
    this.volRect = null
    this.clearSteps()
    if (this.guardTimer) { clearTimeout(this.guardTimer); this.guardTimer = null }
    try { this.bam.stop() } catch (e) {}
    // 记住停在第几段，回收音机时这一期还在（节目单不清空）
    this.lastIdx = this.cur || 0
    this.saveResume(this.lastIdx)
    this.setData({
      stage: 'boot', askStop: false, paused: false, sigWeak: false,
      nowProg: 0, nowCur: '0:00', curNo: 0,
      resumeText: this.lastIdx > 0 ? ('上次听到 第 ' + (this.lastIdx + 1) + ' 段') : ''
    })
  },

  // ---------- 播完 ----------
  finish() {
    this.running = false
    this.volRect = null
    this.clearSteps()
    if (this.guardTimer) { clearTimeout(this.guardTimer); this.guardTimer = null }
    // 整期播完就不该再说「上次听到第几段」—— 那会让下次开机只播最后一段
    this.lastIdx = 0
    this.clearResume()

    const rows = this.rows || []
    let openSec = 0, newsSec = 0, liveSec = 0, liveN = 0
    let musicSec = 0, musicN = 0, famSec = 0, famN = 0, fbN = 0
    rows.forEach(r => {
      if (r.fallback) { fbN++; return }
      if (r.type === 'archive') {
        if ((r.name || '').indexOf('开场') >= 0) openSec += r.dur
        else newsSec += r.dur
      } else if (r.type === 'music') { musicSec += r.dur; musicN++ }
      else if (r.type === 'family') { famSec += r.dur; famN++ }
      else { liveSec += r.dur; liveN++ }
    })

    // 最后一段播完后它就不会再被 markPrograms 推到 done，这里统一收尾
    this.setData({
      programs: this.data.programs.map(p => {
        const o = Object.assign({}, p)
        const base = (p.cls || '').replace(/\s*(done|cur)$/, '')
        o.cls = base ? base + ' done' : 'done'
        o.mark = '✓'
        return o
      })
    })

    const summary = []
    if (famN) summary.push({ n: '家人留言 · ' + famN + ' 段', v: mmss(famSec) })
    if (openSec) summary.push({ n: '开场与报时', v: mmss(openSec) })
    if (newsSec) summary.push({ n: '新闻和报纸摘要', v: mmss(newsSec) })
    if (liveN) summary.push({ n: '街头巷尾 · ' + liveN + ' 段', v: mmss(liveSec) })
    if (musicN) summary.push({ n: '民乐选播 · ' + musicN + ' 段', v: mmss(musicSec) })
    summary.push({ n: '备用节目顶替', v: fbN + ' 段' })

    const playedSec = openSec + newsSec + liveSec + musicSec + famSec
    if (this.events) {
      this.events.add('session_end', {
        meta: { reason: 'end', played: rows.length, fallback: fbN, skips: this.skips || 0 }
      })
    }
    this.setData({
      stage: 'ended',
      playedCount: rows.length,
      lostCount: fbN,
      playedText: mmss(playedSec || (this.planSec || 0)),
      endSummary: summary
    })
  },

  onAgain() {
    this.clearResume()
    this.setData({ stage: 'boot', resumeText: '' })
    setTimeout(() => this.startPlay(0), 120)
  },

  // ---------- 隐藏入口 ----------
  onPlateLong() {
    if (this.running) return
    try { this.bam.stop() } catch (e) {}
    wx.navigateTo({ url: '/pages/live/index' })
  }
})
