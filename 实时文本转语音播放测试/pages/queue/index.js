// M2 · 预取队列原型
// ------------------------------------------------------------------
// 产品链路（2026-10-27 与M2确认）：
//   大事件/官方新闻 → 预生成（保史实准确）
//   小事件         → AI 现场生成，但在大事件播放期间后台生成稿子与音频
//
// 这一页把「后台生成」替换成「提前下载」来验证播放器侧能不能做到无缝：
//   正在播第 i 段时，就把第 i+1、i+2 段的字节拉到本地临时文件；
//   第 i 段播完，直接播本地文件，不再等网络。
//
// 依据（今天量出来的）：
//   · 换段的「起播」成本只有 33~88ms（canplay→出声），这是平台下限，消不掉也不必消
//   · 贵的是网络 681~1097ms，而一段 40 秒的内容有 40 倍时间余量去下它
//   · BAM 可以播 wx.downloadFile 返回的本地临时文件（实测起播 419ms，冷启动）
//
// 所以架构结论：独立段 + 预取本地，不需要服务端拼接。
//
// 还没验的两件事（别当成已解决）：
//   1. 本地文件在锁屏/切后台时是否照样继续播（今天只验了网络 URL 的熄屏）
//   2. 体验版/正式版的域名校验对 wx.downloadFile 同样生效（跟 http 内网地址是同一个坑）

const STORE_HOST = 'queue_host_v1'
const DEFAULT_HOST = 'http://localhost:7799'
const TOTAL = 5
const DEPTH = 2          // 队列深度：当前段之外，还要备好几段
const MIN_BYTES = 4096   // 小于这个字节数就认为不是一个能播的音频

// 读临时文件大小。读不到就返回 0（按无效处理，走网络兜底）。
function fileSize(p) {
  try {
    const st = wx.getFileSystemManager().statSync(p)
    // 不同基础库把大小放在 stats 里或直接平铺，两种都兜
    return (st && st.stats && st.stats.size) || st.size || 0
  } catch (e) {
    return 0
  }
}

Page({
  data: {
    host: DEFAULT_HOST,
    hostWarn: '',
    running: false,
    stage: '待机',
    rows: [],
    curName: '—',
    avgGap: '—',
    maxGap: '—',
    hitText: '—',
    aheadText: '—',
    bootText: '—',
    extraText: '—',
    verdict: '',
    verdictKind: 'info',
    logs: []
  },

  onLoad() {
    this.alive = true
    try {
      this.isDevice = wx.getSystemInfoSync().platform !== 'devtools'
    } catch (e) {
      this.isDevice = false
    }
    const h = wx.getStorageSync(STORE_HOST)
    if (h) this.setData({ host: h })

    this.bam = wx.getBackgroundAudioManager()
    this.bindEvents()
    this.checkHost(this.data.host)
  },

  onUnload() {
    // 页面已经走了：还在飞的下载回调不许再 setData，定时器也必须停
    this.alive = false
    this.clearTimers()
    if (this.running) {
      this.running = false
      try { this.bam.stop() } catch (e) {}
    }
  },

  // 轮询首段与「首段超时兜底」两个定时器，必须在每条退出路径上收掉。
  // 之前 onUnload / onStop 都不清，页面都关了还会 100ms 醒一次，
  // 首段一到就自己把音频播起来（用户按过停止也照播）。
  clearTimers() {
    if (this.waitTimer) { clearInterval(this.waitTimer); this.waitTimer = null }
    if (this.bootTimer) { clearTimeout(this.bootTimer); this.bootTimer = null }
  },

  // ---------- 地址 ----------
  onHost(e) {
    this.setData({ host: e.detail.value })
    wx.setStorageSync(STORE_HOST, e.detail.value)
    this.checkHost(e.detail.value)
  },

  checkHost(h) {
    const host = (h || '').trim()
    const bad = this.isDevice && /(localhost|127\.0\.0\.1)/i.test(host)
    const noPort = host && !/^https?:\/\/[^/:]+:\d{2,5}\/?$/i.test(host)
    let warn = ''
    if (bad) {
      warn = '真机上 localhost 指向手机自己 —— 要填电脑内网 IP（形如 http://10.20.0.1:7799）'
    } else if (noPort) {
      warn = '地址格式不对：必须带端口号，形如 http://10.20.0.1:7799'
    }
    this.setData({ hostWarn: warn })
    return !warn
  },

  // ---------- 预取 ----------
  urlOf(i) {
    return this.host + '/media/samples/gap/seg' + (i + 1) + '.mp3'
  },

  // 把第 i 段拉到本地临时文件。已就绪或正在下就跳过。
  prefetch(i) {
    if (i >= TOTAL) return
    if (this.q[i] || this.pending[i]) return

    this.pending[i] = true
    const t0 = Date.now()
    wx.downloadFile({
      url: this.urlOf(i),
      success: (res) => {
        delete this.pending[i]
        if (this.alive === false) return       // 页面已经卸载，别再 setData
        if (res.statusCode !== 200) {
          this.push('error', '预取段 ' + (i + 1) + ' HTTP ' + res.statusCode)
          return
        }

        // HTTP 200 不等于拿到了能播的音频：服务端文件本身可能是空的/截断的。
        // 实测踩过 —— 两个 358 字节的空 mp3 被当成「预取成功」，
        // 于是「命中 100%」这个数变成了假的，而播放要等到换段那一刻才失败。
        const size = fileSize(res.tempFilePath)
        if (size < MIN_BYTES) {
          this.invalid = (this.invalid || 0) + 1
          this.push('error', '预取段 ' + (i + 1) + ' 文件无效：' + size + ' 字节（< ' + MIN_BYTES + '），当作没预取到')
          return
        }

        this.q[i] = { path: res.tempFilePath, ms: Date.now() - t0, at: Date.now(), size }
        this.prefetched = (this.prefetched || 0) + 1
        this.push('ok', '预取段 ' + (i + 1) + ' 完成 ' + this.q[i].ms + 'ms / ' + (size / 1024).toFixed(0) + 'KB')
        this.renderRows()
      },
      fail: (e) => {
        delete this.pending[i]
        if (this.alive === false) return
        this.push('error', '预取段 ' + (i + 1) + ' 失败：' + ((e && e.errMsg) || ''))
      }
    })
  },

  // 保持队列里有 DEPTH 段可用（从 from 往后数）
  ensureBuffered(from) {
    for (let k = from; k < from + DEPTH; k++) this.prefetch(k)
  },

  // ---------- 播放 ----------
  onStart() {
    if (this.running) return                 // 连点两次不要起两条链
    const host = (this.data.host || '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(host)) return wx.showToast({ title: '先填服务地址', icon: 'none' })
    if (!this.checkHost(host)) return wx.showToast({ title: '地址格式不对', icon: 'none' })

    this.host = host
    this.q = {}
    this.pending = {}
    this.rows = []
    this.prevEnded = 0
    this.prefetched = 0
    this.invalid = 0
    this.localPlays = 0
    this.totalPlays = 0
    this.cur = 0
    this.running = true

    this.setData({
      running: true, rows: [], curName: '—', avgGap: '—', maxGap: '—',
      hitText: '—', aheadText: '—', bootText: '—', extraText: '—', stage: '先预取前两段…'
    })
    this.push('start', '开始：共 ' + TOTAL + ' 段，队列深度 ' + DEPTH)

    // 起播前先垫两段，模拟「大事件播到一半时小事件已经备好」
    this.clearTimers()
    this.ensureBuffered(0)

    this.waitTimer = setInterval(() => {
      if (!this.running) return this.clearTimers()
      if (this.q[0]) {
        this.clearTimers()
        this.playIdx(0)
      }
    }, 100)
    // 兜底：5 秒还没下完就先边下边播，别干等
    this.bootTimer = setTimeout(() => {
      if (this.running && !this.q[0] && this.cur === 0) {
        this.clearTimers()
        this.push('warn', '首段预取超时，先走网络播放')
        this.playIdx(0)
      }
    }, 5000)
  },

  onStop() {
    this.running = false
    this.clearTimers()
    try { this.bam.stop() } catch (e) {}
    this.setData({ running: false, stage: '已停止' })
    this.push('stop', '手动停止')
    // 中途停也要有结论，别白跑
    this.summarize()
  },

  playIdx(i) {
    // 停止之后可能还有迟到的定时器/回调来调用它 —— 没有这道闸，
    // 用户按了停止，音频过一会儿自己又响（真机上很吓人）
    if (!this.running) return
    this.cur = i
    const item = this.q[i]
    const useLocal = !!(item && item.path)
    this.mode = useLocal ? 'local' : 'network'
    this.t = { src: Date.now() }

    if (useLocal) {
      // 提前量：这一段在「上一段播完」之前多久就已经就绪
      this.aheadMs = this.prevEnded ? this.prevEnded - item.at : null
    }

    // 立刻补货：正在播第 i 段时，保证 i+1、i+2 已就绪
    this.ensureBuffered(i + 1)

    this.bam.title = '第 ' + (i + 1) + ' 段'
    this.bam.epname = 'M2 预取队列'
    this.bam.singer = useLocal ? '本地' : '网络'
    this.bam.src = useLocal ? item.path : this.urlOf(i)

    this.setData({ stage: '第 ' + (i + 1) + ' 段 · ' + (useLocal ? '本地文件' : '网络兜底') })
    this.push('info', '播第 ' + (i + 1) + ' 段（' + (useLocal ? '本地' : '网络') + '）')
  },

  bindEvents() {
    const b = this.bam
    const on = (name, fn) => { if (typeof b[name] === 'function') b[name](fn) }

    on('onPlay', () => {
      if (!this.running) return
      this.netFail = 0
      const now = Date.now()
      const gap = this.prevEnded ? now - this.prevEnded : null

      this.totalPlays++
      if (this.mode === 'local') this.localPlays++

      const row = {
        name: '第 ' + (this.cur + 1) + ' 段',
        mode: this.mode === 'local' ? '本地' : '网络',
        srcMs: now - this.t.src,
        gapMs: gap,
        aheadMs: this.aheadMs
      }
      this.aheadMs = null
      this.rows.push(row)

      const patch = { rows: this.rows.slice(), curName: row.name }
      if (this.cur === 0) patch.bootText = row.srcMs + 'ms'
      this.setData(patch)

      this.push('ok', row.name + ' 出声 ' + row.srcMs + 'ms' + (gap != null ? ' · 间隙 ' + gap + 'ms' : ''))
      this.persistStats()
    })

    on('onEnded', () => {
      if (!this.running) return
      this.prevEnded = Date.now()
      this.push('ended', '第 ' + (this.cur + 1) + ' 段播完')

      if (this.cur < TOTAL - 1) {
        // 关键：同步切下一段，不等任何东西
        this.playIdx(this.cur + 1)
      } else {
        this.running = false
        this.setData({ running: false, stage: '测完' })
        this.summarize()
      }
    })

    on('onError', (e) => {
      let msg = 'unknown'
      try { msg = (e && (e.errMsg || e.errCode)) || JSON.stringify(e) } catch (err) {}
      this.push('error', String(msg))
      if (!this.running) return

      // 1) 本地文件失败 → 先 stop() 再挂网络地址。
      //    直接覆盖 src 在真机上会被忽略（BAM 认为「同一实例还在切源」），
      //    2026-10-27 实测：第 4 段就是这样连续两次报错、把整条链拖停的。
      if (this.mode === 'local') {
        this.push('warn', '本地文件失败 → 停掉后改走网络地址')
        this.mode = 'network'
        try { this.bam.stop() } catch (err2) {}
        setTimeout(() => {
          if (!this.running) return
          this.t = { src: Date.now() }
          this.bam.title = '第 ' + (this.cur + 1) + ' 段'
          this.bam.epname = 'M2 预取队列'
          this.bam.src = this.urlOf(this.cur)
        }, 80)
        return
      }

      // 2) 网络也失败 → 重试一次
      this.netFail = (this.netFail || 0) + 1
      if (this.netFail <= 1) {
        this.push('warn', '网络播放失败，200ms 后重试这一段')
        setTimeout(() => {
          if (!this.running) return
          this.t = { src: Date.now() }
          this.bam.src = this.urlOf(this.cur) + '?retry=1'
        }, 200)
        return
      }

      // 3) 还失败 → 跳过这一段。
      //    对老人来说「少听一段」远好过「整台机器没声音了」。
      this.netFail = 0
      this.rows.push({
        name: '第 ' + (this.cur + 1) + ' 段', mode: '失败跳过',
        srcMs: 0, gapMs: null, aheadMs: null
      })
      this.setData({ rows: this.rows.slice() })
      this.push('error', '第 ' + (this.cur + 1) + ' 段连续失败，跳过')

      this.skipCount = (this.skipCount || 0) + 1
      if (this.skipCount >= 3) {
        this.running = false
        this.setData({ running: false, stage: '连续 3 段失败，已停止' })
        this.summarize()
        return
      }

      if (this.cur < TOTAL - 1) {
        this.cur++
        this.playIdx(this.cur)
      } else {
        this.summarize()
      }
    })
  },

  // 统计随时可算 —— 中途崩了、手动停了，也能看到已经跑出来的数。
  // 2026-10-27 实测踩过：只在「全跑完」时才算，第 4 段一崩就什么都不剩。
  summarize() {
    const gaps = this.rows.filter(r => r.gapMs != null).map(r => r.gapMs)
    const avg = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null
    const max = gaps.length ? Math.max.apply(null, gaps) : null

    const aheads = this.rows.filter(r => r.aheadMs != null).map(r => r.aheadMs)
    const aheadAvg = aheads.length ? Math.round(aheads.reduce((a, b) => a + b, 0) / aheads.length) : null

    const hit = this.totalPlays ? Math.round(this.localPlays / this.totalPlays * 100) : 0
    const skipped = this.rows.filter(r => r.mode === '失败跳过').length

    // 间隙里有一部分是「本地文件起播」的固定成本，跟预取无关。
    // 真正该看的指标是「额外开销 = 间隙 - 起播」：它才是预取没吃干净的那点东西。
    // 2026-10-27 鸿蒙实测：间隙 432ms / 起播 434ms → 额外开销 ≈ 0（负数是测量抖动）。
    const boots = this.rows.filter(r => r.srcMs > 0).map(r => r.srcMs)
    const avgBoot = boots.length ? boots.reduce((a, b) => a + b, 0) / boots.length : null
    const extra = (avg != null && avgBoot != null) ? Math.round(avg - avgBoot) : null

    const patch = {
      avgGap: avg == null ? '—' : Math.round(avg) + 'ms',
      maxGap: max == null ? '—' : Math.round(max) + 'ms',
      hitText: hit + '%',
      aheadText: aheadAvg == null ? '—' : aheadAvg + 'ms',
      extraText: extra == null ? '—' : extra + 'ms'
    }

    let verdict = ''
    let kind = 'info'
    if (avg == null) {
      verdict = '数据不足（还没跑出两段之间的间隙）'
    } else if (extra == null) {
      verdict = '间隙 ' + Math.round(avg) + 'ms（没采到起播耗时，无法判断额外开销）'
      kind = extra == null ? 'warn' : kind
    } else if (extra <= 80) {
      verdict = '🟢 预取零成本：间隙 ' + Math.round(avg) + 'ms ≈ 起播 ' + Math.round(avgBoot) +
        'ms，额外开销' + (extra <= 20 ? '≈0' : ' ' + extra + 'ms') + '。网络抖动被预取完全吸收，架构定案'
      kind = 'ok'
    } else if (extra <= 250) {
      verdict = '🟡 额外开销 ' + extra + 'ms（间隙 ' + Math.round(avg) + ' / 起播 ' + Math.round(avgBoot) +
        '）—— 有一次没赶在播完前就绪，看「方式」列是哪段走了网络'
      kind = 'warn'
    } else {
      verdict = '🔴 额外开销 ' + extra + 'ms：预取排得太晚或没命中，先看命中率'
      kind = 'error'
    }

    if (hit < 100) {
      verdict += '\n⚠ 本地命中 ' + hit + '%：有段走了网络兜底'
    }
    if (this.invalid) {
      verdict += '\n⛔ 有 ' + this.invalid + ' 段下载回来是无效文件（几百字节），已当没预取到'
      kind = 'error'
    }
    if (skipped) {
      verdict += '\n⚠ 有 ' + skipped + ' 段连续失败被跳过'
      if (kind === 'ok') kind = 'warn'
    }

    this.setData(Object.assign({ verdict, verdictKind: kind }, patch))
    this.push('done', '平均间隙 ' + patch.avgGap + ' / 最大 ' + patch.maxGap + ' / 命中 ' + hit + '%')
  },

  // 边跑边更新，不用等结束
  persistStats() {
    const gaps = this.rows.filter(r => r.gapMs != null).map(r => r.gapMs)
    const aheads = this.rows.filter(r => r.aheadMs != null).map(r => r.aheadMs)

    const patch = {
      hitText: (this.totalPlays ? Math.round(this.localPlays / this.totalPlays * 100) : 0) + '%'
    }
    if (gaps.length) {
      patch.avgGap = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) + 'ms'
      patch.maxGap = Math.round(Math.max.apply(null, gaps)) + 'ms'
    }
    if (aheads.length) {
      patch.aheadText = Math.round(aheads.reduce((a, b) => a + b, 0) / aheads.length) + 'ms'
    }
    this.setData(patch)
  },

  renderRows() {
    // 预取完成时刷新一下「已就绪」的视觉反馈（当前正在播的那行不动）
    if (this.rows.length) this.setData({ rows: this.rows.slice() })
  },

  onCopy() {
    wx.setClipboardData({
      data: JSON.stringify({
        host: this.data.host,
        avgGap: this.data.avgGap,
        maxGap: this.data.maxGap,
        hit: this.data.hitText,
        aheadAvg: this.data.aheadText,
        firstBoot: this.data.bootText,
        extra: this.data.extraText,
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
    this.setData({ logs: [{ t, e, v }].concat(this.data.logs).slice(0, 50) })
  }
})
