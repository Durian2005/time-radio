// M2 · 实时链路（文本 → 调度器 → TTS → 预取 → 连播）
// ------------------------------------------------------------------
// 与 pages/queue 的区别：
//   queue  —— 量「预取的字节能不能在播完前到本地」，音源是提前存在的固定样音
//   live   —— 量「现场生成的内容能不能接上」，音源是刚刚被合成出来的
// 两页都要跑，是因为它们证明的是两件事：
//   queue 证明瓶颈在网络、预取能吃掉抖动；
//   live  证明链路真的闭环 —— 没有现成音频，也照样接得上。
//
// 取一段音频是两步，不能合成一步：
//   ① 问调度器「第 i 段现在有没有」→ 200 给地址 / 202 说还在做 / 200+fallback 说做失败了
//   ② 拿到地址再 downloadFile 到本地临时文件，然后交给 BackgroundAudioManager
// 为什么不直接把调度器的地址塞给 bam：网络 URL 起播要等首包（实测 681–1097ms），
// 而本地文件起播只要 33–88ms。所以能在上一段播放期间拉到本地，就一定拉到本地。
//
// 预取深度 2：正在播第 i 段时，i+1、i+2 同时在准备。
// 一段播 15–20 秒，而生成只要 3–4 秒，余量是够的；深度 2 是为了容一次失败重试。

const { req, sleep, createSegmentClient } = require('../common/player.js')

const STORE_HOST = 'live_host_v1'
const DEFAULT_HOST = 'http://localhost:7797'
const DEPTH = 2
const WAIT_CUR = 8000       // 当前段最多等就绪 8 秒（超过就该考虑跳过了）
const WARM_DEADLINE = 25000 // 预取一段的总时限

Page({
  data: {
    host: DEFAULT_HOST,
    hostWarn: '',
    n: 3,
    running: false,
    stage: '待机',
    planText: '还没规划',
    rows: [],
    avgGap: '—',
    maxGap: '—',
    stops: '—',
    totalDur: '—',
    aheadText: '—',
    verdict: '',
    verdictKind: 'info',
    logs: []
  },

  onLoad() {
    try {
      this.isDevice = wx.getSystemInfoSync().platform !== 'devtools'
    } catch (e) {
      this.isDevice = false
    }
    const h = wx.getStorageSync(STORE_HOST)
    if (h) this.setData({ host: h })

    this.bam = wx.getBackgroundAudioManager()
    // 取段走公共模块；这一页是工程师用的，过程事件全部落进日志
    this.segs = createSegmentClient({
      getHost: () => this.host,
      getTotal: () => this.total,
      isRunning: () => this.running,
      onEvent: (kind, e) => this.onSegEvent(kind, e)
    })
    this.bindEvents()
    this.checkHost(this.data.host)
  },

  onUnload() {
    if (this.running) {
      this.running = false
      try { this.bam.stop() } catch (e) {}
    }
  },

  // ---------- 地址 ----------
  onHost(e) {
    this.setData({ host: e.detail.value })
    wx.setStorageSync(STORE_HOST, e.detail.value)
    this.checkHost(e.detail.value)
  },

  onN(e) {
    const v = parseInt(e.detail.value, 10)
    this.setData({ n: Number.isFinite(v) && v > 0 ? Math.min(v, 12) : 3 })
  },

  checkHost(h) {
    const host = (h || '').trim()
    const bad = this.isDevice && /(localhost|127\.0\.0\.1)/i.test(host)
    const noPort = host && !/^https?:\/\/[^/:]+:\d{2,5}\/?$/i.test(host)
    let warn = ''
    if (bad) {
      warn = '真机上 localhost 指向手机自己 —— 要填电脑内网 IP（形如 http://10.20.0.1:7797）'
    } else if (noPort) {
      warn = '地址格式不对：必须带端口号，形如 http://10.20.0.1:7797'
    }
    this.setData({ hostWarn: warn })
    return !warn
  },

  normHost() {
    const host = (this.data.host || '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(host)) {
      wx.showToast({ title: '先填调度器地址', icon: 'none' })
      return null
    }
    if (!this.checkHost(host)) {
      wx.showToast({ title: '地址格式不对', icon: 'none' })
      return null
    }
    return host
  },

  // ---------- 主流程 ----------
  // regen = true 时先让调度器重新规划（内容会换一批），
  // 演示时这一点很重要：连着演两遍，观众听到的必须是不同的内容。
  onStart(e) {
    const regen = !!(e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.regen)
    this.run(regen)
  },

  onRegen() {
    this.run(true)
  },

  async run(regen) {
    if (this.running) return
    const host = this.normHost()
    if (!host) return

    this.host = host
    this.running = true
    this.rows = []
    this.rowSet = {}          // 同一段重播时只记一行，否则统计会重复计数
    if (this.segs) this.segs.reset()
    this.prevEnded = 0
    this.total = 0
    this.skips = 0
    this.netFail = 0
    this.aheadAvg = null

    this.setData({
      running: true, rows: [], stage: '规划中…', planText: '—',
      avgGap: '—', maxGap: '—', stops: '—', totalDur: '—', aheadText: '—',
      verdict: '', verdictKind: 'info'
    })
    this.push('start', '开始 · 整期' + (regen ? '（重新生成文本）' : ''))

    try {
      if (regen) {
        const r = await req(host + '/reset?n=' + this.data.n, 20000)
        if (!r.data || !r.data.ok) throw new Error('reset 失败')
        this.push('info', '已让调度器重新规划 ' + r.data.total + ' 段')
      }
      const plan = await this.waitPlan(host)
      this.total = plan.total
      this.planSec = plan.estimateSec || 0
      this.setData({
        planText: plan.total + ' 段 · ' + (plan.provider || '—') + ' · 文本 ' + plan.planMs + 'ms' +
          (this.planSec ? ' · 全长 ' + Math.floor(this.planSec / 60) + ':' +
            String(this.planSec % 60).padStart(2, '0') : '')
      })
      this.push('ok', '规划就绪：' + plan.total + ' 段 / ' + plan.planMs + 'ms / ' + plan.provider)
      this.playIdx(0)
    } catch (e) {
      this.running = false
      this.setData({ running: false, stage: '起不来：' + (e && e.message ? e.message : e) })
      this.push('error', '启动失败：' + ((e && e.message) || e))
    }
  },

  // 等调度器把整期文本准备好。idle 说明服务刚起还没规划 —— 主动催一次。
  async waitPlan(host) {
    const t0 = Date.now()
    let nudged = false
    for (;;) {
      if (!this.running) throw new Error('已停止')
      const r = await req(host + '/plan', 8000)
      const j = r.data
      if (!j || !j.ok) throw new Error('/plan HTTP ' + r.statusCode)

      if (j.state === 'ready' && j.total > 0) return j
      if (j.state === 'failed') throw new Error('规划失败（文本层），看调度器日志')
      if (j.state === 'idle' && !nudged) {
        nudged = true
        this.push('warn', '调度器还没规划，先催一次')
        await req(host + '/reset?n=' + this.data.n, 20000)
      }
      if (Date.now() - t0 > 40000) throw new Error('规划超时 40s')
      await sleep(400)
    }
  },

  // ---------- 取段事件 ----------
  // 公共模块只管取，日志怎么写是这一页的事（radio 则选择完全不显示）。
  onSegEvent(kind, e) {
    const n = (e.i || 0) + 1
    if (kind === 'segFail') {
      return this.push('error', '第 ' + n + ' 段问地址失败：' + ((e.err && e.err.message) || e.err))
    }
    if (kind === 'dlFail') {
      return this.push('error', '第 ' + n + ' 段下载失败：' + ((e.err && e.err.errMsg) || e.err))
    }
    if (kind === 'invalid') {
      return this.push('error', '第 ' + n + ' 段下载回来只有 ' + e.size + ' 字节，当没拿到')
    }
    if (kind === 'timeout') {
      return this.push('warn', '第 ' + n + ' 段等待超时（' + (e.state || '?') + '）')
    }
    if (kind === 'fallback') {
      return this.push('warn', '第 ' + n + ' 段走兜底音频（合成失败：' + (e.item.reason || '?') + '）')
    }
    if (kind === 'ready') {
      const it = e.item
      if (it.fallback) return                    // 兜底已经在上面的分支报过了
      if (it.type !== 'live') {
        // archive / music 是预先做好的，没有「合成耗时」可言，不必刷屏
        return this.push('info', '第 ' + n + ' 段（' + it.name + '）已备好 · ' +
          (it.size / 1024).toFixed(0) + 'KB / ' + it.dur + 's')
      }
      return this.push('ok', '第 ' + n + ' 段就绪 · 合成 ' + it.synthMs + 'ms / ' +
        (it.size / 1024).toFixed(0) + 'KB / ' + it.dur + 's / 下载 ' + it.dlMs + 'ms')
    }
  },

  // ---------- 播放 ----------
  async playIdx(i) {
    if (!this.running) return
    this.cur = i
    this.mode = '—'
    this.aheadMs = null
    this.setData({ stage: '第 ' + (i + 1) + ' 段 · 准备中' })

    // 先备后面的两段。这是"用户不用等"的全部秘密：
    // 生成发生在上一段的播放窗口里，而不是发生在他按下播放下一步的时候。
    for (let k = 1; k <= DEPTH; k++) {
      if (i + k < this.total) this.segs.ensure(i + k, WARM_DEADLINE).catch(() => {})
    }

    let item = this.segs.get(i)
    if (!item) {
      this.push('info', '第 ' + (i + 1) + ' 段不在本地，现场等它')
      item = await this.segs.ensure(i, WAIT_CUR)
    }
    if (!this.running) return

    if (!item) {
      this.push('error', '第 ' + (i + 1) + ' 段拿不到音频 → 跳过')
      this.skip(i)
      return
    }

    this.curType = item.type
    this.mode = item.fallback ? '兜底'
      : ({ live: '实时', archive: '存档', music: '音乐' }[item.type] || item.type)
    this.aheadMs = this.prevEnded ? this.prevEnded - item.at : null
    this.tSrc = Date.now()

    const tag = item.fallback ? '兜底段在播' : (item.type === 'live' ? '现场合成的在播' : item.name + ' 在播')
    this.setData({ stage: '第 ' + (i + 1) + ' 段 · ' + tag })
    this.bam.title = item.name || ('第 ' + (i + 1) + ' 段')
    this.bam.epname = 'M2 实时链路'
    this.bam.singer = item.fallback ? '兜底'
      : (item.type === 'live' ? ('现场合成 ' + item.synthMs + 'ms') : '预生成')
    this.bam.src = item.path
  },

  skip(i) {
    this.rows.push({
      name: '第 ' + (i + 1) + ' 段', mode: '跳过', type: 'skip',
      dur: 0, synthMs: 0, srcMs: 0, gapMs: null, aheadMs: null
    })
    this.setData({ rows: this.rows.slice() })
    this.skips++
    if (this.skips >= 3) {
      this.push('error', '连续 3 段失败，停止（现场该检查调度器和 TTS 服务）')
      this.finish(false)
      return
    }
    if (i < this.total - 1) this.playIdx(i + 1)
    else this.finish(true)
  },

  bindEvents() {
    const b = this.bam
    const on = (name, fn) => { if (typeof b[name] === 'function') b[name](fn) }

    on('onPlay', () => {
      if (!this.running) return
      this.netFail = 0
      const now = Date.now()
      const gap = this.prevEnded ? now - this.prevEnded : null
      const item = this.segs.get(this.cur) || {}

      const row = {
        name: (item.name || ('第 ' + (this.cur + 1) + ' 段')),
        mode: this.mode,
        type: this.curType,
        dur: item.dur || 0,
        synthMs: item.synthMs || 0,
        srcMs: this.tSrc ? now - this.tSrc : 0,
        gapMs: gap,
        aheadMs: this.aheadMs
      }
      this.aheadMs = null

      // 同一段只记一次：onError 重取、手动回退都会让同一段再出一次声，
      // 重复记行会把「平均间隙」和「总时长」一起带偏。
      if (this.rowSet[this.cur]) {
        this.push('info', '第 ' + (this.cur + 1) + ' 段重播，不重复计行')
        this.rollup()
        return
      }
      this.rowSet[this.cur] = true
      this.rows.push(row)
      this.setData({ rows: this.rows.slice() })

      this.push('ok', row.name + ' 出声 ' + row.srcMs + 'ms' +
        (gap != null ? ' · 间隙 ' + gap + 'ms' : ' · 首段'))
      this.rollup()
    })

    on('onEnded', () => {
      if (!this.running) return
      this.prevEnded = Date.now()
      this.push('ended', '第 ' + (this.cur + 1) + ' 段播完')
      if (this.cur < this.total - 1) {
        // 同步切下一段，不等任何东西 —— 停一下就是能被听出来的卡顿
        this.playIdx(this.cur + 1)
      } else {
        this.finish(true)
      }
    })

    on('onError', (e) => {
      let msg = 'unknown'
      try { msg = (e && (e.errMsg || e.errCode)) || JSON.stringify(e) } catch (err) {}
      this.push('error', String(msg))
      if (!this.running) return

      this.netFail = (this.netFail || 0) + 1
      if (this.netFail <= 1) {
        // 临时文件可能被系统回收了 —— 丢掉缓存重取一次，而不是直接判死
        this.push('warn', '重取第 ' + (this.cur + 1) + ' 段（本地临时文件可能已失效）')
        this.segs.drop(this.cur)
        setTimeout(() => { if (this.running) this.playIdx(this.cur) }, 300)
        return
      }

      this.push('error', '第 ' + (this.cur + 1) + ' 段连续失败 → 跳过')
      this.netFail = 0
      this.skip(this.cur)
    })
  },

  // ---------- 统计 ----------
  rollup() {
    const rows = this.rows
    const gaps = rows.filter(r => r.gapMs != null).map(r => r.gapMs)
    const aheads = rows.filter(r => r.aheadMs != null).map(r => r.aheadMs)
    const avg = gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null
    const max = gaps.length ? Math.max.apply(null, gaps) : null
    // 「可感知停顿」= 超过 200ms 的换段间隙。V2 的判据就是它出现的次数。
    const perceptible = gaps.filter(g => g > 200).length

    const patch = {
      avgGap: avg == null ? '—' : avg + 'ms',
      maxGap: max == null ? '—' : max + 'ms',
      stops: gaps.length ? (perceptible + ' / ' + gaps.length) : '—'
    }
    this.aheadAvg = aheads.length
      ? Math.round(aheads.reduce((a, b) => a + b, 0) / aheads.length)
      : null
    if (this.aheadAvg != null) {
      // 预取提前量动辄 10 万毫秒（一分多钟），按 ms 显示会让人以为看错了
      patch.aheadText = this.aheadAvg >= 10000
        ? Math.round(this.aheadAvg / 1000) + 's'
        : Math.round(this.aheadAvg) + 'ms'
    }
    this.setData(patch)
  },

  // completed = false 表示中途手动停止，不是「跑完」。
  // 这两种情况必须分开判：手动停在 5/16 段时总时长当然不到 20 分钟，
  // 如果照样报「✗ 不足 20 分钟」，会让人以为排期不够 —— 实际是还没播完。
  finish(completed) {
    const done = completed !== false
    this.running = false
    this.rollup()

    const rows = this.rows
    const gaps = rows.filter(r => r.gapMs != null).map(r => r.gapMs)
    const perceptible = gaps.filter(g => g > 200).length
    const played = rows.filter(r => r.type && r.type !== 'skip').length
    const segStat = this.segs ? this.segs.stats() : { invalid: 0, fallbacks: 0, failures: 0 }
    const invalidN = segStat.invalid
    const fallbackN = segStat.fallbacks
    // 总时长按调度器给的每段时长累加。这是「不少于 20 分钟」这条要求的直接证据，
    // 必须由程序算，不能靠人看表 —— 现场演到一半被打断也要知道已经播了多久。
    const totalSec = rows.reduce((a, r) => a + (r.dur || 0), 0)
    const mmss = Math.floor(totalSec / 60) + ':' + String(Math.round(totalSec % 60)).padStart(2, '0')
    const planMmss = this.planSec
      ? Math.floor(this.planSec / 60) + ':' + String(this.planSec % 60).padStart(2, '0')
      : '—'

    let verdict = ''
    let kind = 'info'

    if (!played) {
      verdict = '一段都没播出来 —— 先看日志第一行报的什么，通常是地址填错或调度器没起'
      kind = 'error'
    } else if (this.skips > 0 || invalidN > 0) {
      verdict = '有 ' + (this.skips + invalidN) + ' 段没拿到音频（跳过/无效）。' +
        '链路还在跑，但这段内容听众听不到 —— 看日志里是 202 超时还是合成失败'
      kind = 'warn'
    } else if (perceptible === 0) {
      verdict = '🟢 全程零可感知停顿：' + played + ' 段连续播完，' +
        gaps.length + ' 次换段全部 ≤200ms' +
        (fallbackN ? '\n⚠ 但有 ' + fallbackN + ' 段走了兜底（内容不对，声音没断）' : '')
      kind = fallbackN ? 'warn' : 'ok'
    } else if (perceptible === 1) {
      verdict = '🟡 有 1 次可感知停顿（' + Math.max.apply(null, gaps) + 'ms）—— 达到 V2 的边缘，' +
        '看是不是某段现等就绪了'
      kind = 'warn'
    } else {
      verdict = '🔴 有 ' + perceptible + ' 次可感知停顿 —— 生成没赶上播放窗口，' +
        '先看「间隙」列哪几段大，再看那几段是不是走了兜底或现等'
      kind = 'error'
    }

    if (!done) {
      verdict += '\n已播 ' + mmss + '（' + played + '/' + this.total + ' 段）· 全长 ' + planMmss +
        ' 还没播完 —— 这一条只看停顿，时长判定要跑完整期'
    } else {
      verdict += '\n总时长 ' + mmss + (totalSec >= 1200
        ? '（' + (totalSec / 60).toFixed(1) + ' 分）✓ 满足「不少于 20 分钟」'
        : '（' + (totalSec / 60).toFixed(1) + ' 分）✗ 不足 20 分钟 —— 还要再排 2 段')
    }

    this.setData({
      stage: (done ? '跑完 · ' : '已停止 · ') + played + '/' + this.total + ' 段 · ' + mmss,
      totalDur: mmss,
      verdict,
      verdictKind: kind
    })
    this.push('done', '平均间隙 ' + this.data.avgGap + ' / 最大 ' + this.data.maxGap +
      ' / 兜底 ' + fallbackN + ' / 跳过 ' + this.skips + ' / 已播 ' + mmss)
  },

  onStop() {
    this.running = false
    try { this.bam.stop() } catch (e) {}
    this.push('stop', '手动停止')
    // 传 false：这是中途停，不是跑完。时长判定要跑完整期才作数。
    if (this.rows.length) this.finish(false)
    else this.setData({ running: false, stage: '已停止' })
  },

  onCopy() {
    wx.setClipboardData({
      data: JSON.stringify({
        host: this.data.host,
        total: this.total,
        avgGap: this.data.avgGap,
        maxGap: this.data.maxGap,
        aheadAvg: this.aheadAvg,
        segStat: this.segs ? this.segs.stats() : null,
        skips: this.skips,
        rows: this.rows,
        verdict: this.data.verdict,
        logs: this.data.logs
      }, null, 2),
      success: () => wx.showToast({ title: '已复制', icon: 'success' })
    })
  },

  push(e, v) {
    const d = new Date()
    const two = n => (n < 10 ? '0' + n : '' + n)
    const t = two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()) +
      '.' + String(d.getMilliseconds()).padStart(3, '0')
    this.setData({ logs: [{ t, e, v }].concat(this.data.logs).slice(0, 60) })
  }
})
