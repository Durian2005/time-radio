// M2 · 段间间隙测量
// ------------------------------------------------------------------
// 要回答的问题只有一个：
//   小事件由 AI 后台生成、一段一个 mp3 时，上一段播完到下一段出声，
//   中间断多久？这个数决定架构走「独立段 + 预取队列」还是「服务端预拼接」。
//
// 为什么单独做一页，而不是塞进 pages/play：
//   1. 需要毫秒精度。探针页的日志只到秒，300ms 级的差别根本看不见。
//   2. 不能学探针页 onEnded 里 setTimeout(300) 再挂 src —— 那 300ms 会算进间隙，
//      量出来的是「探针自己造成的延迟」，不是平台成本。这里同步挂。
//   3. 要拆解：间隙 = 网络（挂 src→canplay）+ 起播（canplay→出声）。
//      只有拆开才知道该优化哪一段。
//
// 判据（先定死）
//   平均间隙 ≤ 300ms   🟢 独立段方案成立，直接做预取队列
//   300ms ~ 1000ms     🟡 勉强可听，但要做「相邻两段预拼接」降到 300 以内
//   > 1000ms           🔴 必须服务端拼接成连续流，独立段出局

const STORE_HOST = 'gap_host_v1'
const DEFAULT_HOST = 'http://localhost:7799'
const SEG_COUNT = 3

function msText(v) {
  if (v == null) return '—'
  return Math.round(v) + 'ms'
}

Page({
  data: {
    host: DEFAULT_HOST,
    hostWarn: '',
    running: false,
    stage: '待机',
    rows: [],
    firstBoot: '—',
    avgGap: '—',
    maxGap: '—',
    verdict: '',
    verdictKind: 'info',
    localState: '',
    logs: []
  },

  onLoad() {
    // 真机上 localhost 指向手机自己，填了必然播不出来 —— 提前拦，别等它报错
    try {
      this.isDevice = wx.getSystemInfoSync().platform !== 'devtools'
    } catch (e) {
      this.isDevice = false
    }

    const h = wx.getStorageSync(STORE_HOST)
    if (h) this.setData({ host: h })

    this.bam = wx.getBackgroundAudioManager()
    this.bindEvents()
    this.reset()
    this.checkHost(this.data.host)
  },

  checkHost(h) {
    const host = (h || '').trim()
    const bad = this.isDevice && /(localhost|127\.0\.0\.1)/i.test(host)
    const noPort = host && !/^https?:\/\/[^/:]+:\d{2,5}\/?$/i.test(host)

    let warn = ''
    if (bad) {
      warn = '真机上 localhost 指向手机自己 —— 必须填电脑的内网 IP，服务启动时会打印（形如 http://10.20.0.1:7799）'
    } else if (noPort) {
      // 最常见的错法：把 IP 末位和端口粘在一起（10.20.0.1799），或者漏掉 :7799
      warn = '地址格式不对：必须带端口号，形如 http://10.20.0.1:7799（IP 后面要有冒号）'
    }
    this.setData({ hostWarn: warn })
    return !warn
  },

  onUnload() {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    if (this.running) {
      this.running = false
      try { this.bam.stop() } catch (e) {}
    }
  },

  reset() {
    this.cur = 0
    this.rows = []
    this.prevEnded = 0
    this.t = { src: 0, canplay: 0, play: 0 }
    this.running = false
    this.setData({
      rows: [], firstBoot: '—', avgGap: '—', maxGap: '—',
      verdict: '', stage: '待机', running: false
    })
  },

  onHost(e) {
    this.setData({ host: e.detail.value })
    wx.setStorageSync(STORE_HOST, e.detail.value)
    this.checkHost(e.detail.value)
  },

  onStart() {
    const host = (this.data.host || '').trim().replace(/\/+$/, '')
    if (!host) return wx.showToast({ title: '先填服务地址', icon: 'none' })
    if (!/^https?:\/\//.test(host)) return wx.showToast({ title: '要 http(s) 地址', icon: 'none' })
    if (!this.checkHost(host)) {
      return wx.showToast({ title: '地址格式不对，看红字提示', icon: 'none' })
    }

    // 先验连通性，再谈播放。
    // BAM 失败时只回 {"errCode":0,"errMsg":""} 这种完全无用的信息，
    // 分不清是「网络不通」「地址写错」还是「平台不认这个格式」。
    // 用普通 request 打一次 /health，能把前两种直接切掉。
    this.reset()
    this.setData({ stage: '检查连通性…' })
    this.push('info', 'health 预检 ' + host)

    wx.request({
      url: host + '/health',
      timeout: 6000,
      success: (res) => {
        if (res.statusCode !== 200 || !res.data || res.data.ok !== true) {
          this.setData({
            verdict: '这个地址有响应，但不像媒体服务（HTTP ' + res.statusCode + '）。\n确认 7799 没被别的程序占用，且 media_server 正在运行。',
            verdictKind: 'error',
            stage: '预检失败'
          })
          return
        }
        this.push('ok', 'health 预检通过')
        this.beginRun(host)
      },
      fail: (e) => {
        const msg = (e && e.errMsg) || '请求失败'
        this.push('error', 'health 预检失败：' + msg)
        this.setData({
          verdict: '连不上 ' + host + '\n三步排查：① 手机浏览器打开同一地址 —— 能开是小程序域名校验问题，打不开是网络不通；② 手机与电脑是否同一个 WiFi；③ 是否热点客户端隔离。',
          verdictKind: 'error',
          stage: '预检失败'
        })
      }
    })
  },

  beginRun(host) {
    this.host = host
    // 每次跑用不同的 query，避免命中缓存把网络耗时量成 0
    // （真实产品里每段都是新生成的新文件，从不会命中缓存）
    this.runId = Date.now()
    this.running = true
    this.setData({ running: true })
    this.push('start', '开始连播 ' + SEG_COUNT + ' 段，每段 40 秒')
    this.playSeg(0)
  },

  onStop() {
    this.running = false
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    try { this.bam.stop() } catch (e) {}
    this.setData({ running: false, stage: '已手动停止' })
    this.push('stop', '手动停止')
  },

  playSeg(i) {
    const url = this.host + '/media/samples/gap/seg' + (i + 1) + '.mp3?r=' + this.runId + '-' + i

    this.t = { src: Date.now(), canplay: 0, play: 0 }
    this.setData({ stage: '第 ' + (i + 1) + ' 段 加载中…' })

    // title 必填，否则 iOS 锁屏不显示控制条、安卓可能直接报错
    this.bam.title = '间隙测试 · 第 ' + (i + 1) + ' 段'
    this.bam.epname = 'M2 段间间隙'
    this.bam.singer = 'seg' + (i + 1)
    this.bam.src = url

    this.push('info', '段 ' + (i + 1) + ' 挂 src')

    // 保险丝：只在「什么都没发生」时重挂（既没有 canplay 也没有 play）。
    // 早先的写法是 3 秒没出声就重试，结果在弱网上把同一个文件下了两遍、
    // 两条连接互抢带宽，把 12s 拖成 16s —— 放大问题而不是修复问题。
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      if (this.running && this.cur === i && !this.t.play && !this.t.canplay) {
        this.push('warn', '6s 无任何响应 → 改用 50ms 延迟重挂（记为「需延迟换源」）')
        this.needDelay = true
        const url2 = url + '&retry=1'
        setTimeout(() => {
          this.t.src = Date.now()
          this.bam.src = url2
        }, 50)
      }
    }, 6000)
  },

  // 关键实验：BAM 能不能播本地临时文件？
  // 能播 → 预取就是「提前 downloadFile，播完直接播本地」，间隙只剩起播那 100ms，稳。
  // 不能播 → 只能靠 HTTP 缓存或服务端拼接，复杂度差一个量级。
  onLocalTest() {
    const host = (this.data.host || '').trim().replace(/\/+$/, '')
    if (!/^https?:\/\//.test(host)) return wx.showToast({ title: '先填服务地址', icon: 'none' })
    if (!this.checkHost(host)) return wx.showToast({ title: '地址格式不对', icon: 'none' })

    this.onStop()
    this.setData({ localState: '下载中…', verdict: '', verdictKind: 'info' })
    this.push('info', '本地文件实验：先 downloadFile')

    wx.downloadFile({
      url: host + '/media/samples/gap/seg1.mp3',
      success: (res) => {
        if (res.statusCode !== 200) {
          this.setData({ localState: '下载失败：HTTP ' + res.statusCode })
          return
        }
        const p = res.tempFilePath
        this.setData({ localState: '已下载到临时文件\n' + p + '\n正在尝试让 BAM 播它…' })
        this.push('info', '下载完成，准备挂本地路径')

        this.localT = Date.now()
        try {
          this.bam.title = '本地文件测试'
          this.bam.epname = 'M2'
          this.bam.singer = 'local'
          this.bam.src = p
        } catch (e) {
          this.localT = 0
          this.setData({ localState: '❌ 赋 src 直接抛错：' + (e && e.message) })
          return
        }

        if (this.localFuse) clearTimeout(this.localFuse)
        this.localFuse = setTimeout(() => {
          if (this.localT) {
            this.localT = 0
            this.setData({ localState: '⚠ 5 秒内既没出声也没报错 —— 这个路径大概率不被接受' })
            this.push('warn', '本地路径无响应')
          }
        }, 5000)
      },
      fail: (e) => {
        this.setData({ localState: '下载失败：' + ((e && e.errMsg) || '') })
        this.push('error', 'downloadFile 失败')
      }
    })
  },

  bindEvents() {
    const b = this.bam
    const on = (name, fn) => { if (typeof b[name] === 'function') b[name](fn) }

    on('onCanplay', () => {
      if (!this.t.canplay) this.t.canplay = Date.now()
    })

    on('onPlay', () => {
      // 本地文件实验的起播（与连播测试共用同一个 BAM）
      if (this.localT) {
        const cost = Date.now() - this.localT
        this.localT = 0
        if (this.localFuse) { clearTimeout(this.localFuse); this.localFuse = null }
        this.setData({
          localState: '✅ 本地文件能播！起播 ' + cost + 'ms\n预取可以走「先下载、再播本地」这条路'
        })
        this.push('ok', '本地文件起播 ' + cost + 'ms')
        return
      }

      if (!this.running) return
      if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
      if (this.t.play) return          // 同一段重复触发，忽略

      const now = Date.now()
      this.t.play = now
      const canplay = this.t.canplay || now

      const row = {
        name: '段 ' + (this.cur + 1),
        srcMs: now - this.t.src,                    // 挂 src → 出声（该段总起播成本）
        netMs: canplay - this.t.src,                // 挂 src → 可播（网络）
        bootMs: now - canplay,                      // 可播 → 出声（播放器起播）
        gapMs: this.prevEnded ? now - this.prevEnded : null,
        delayed: !!this.needDelay
      }
      this.needDelay = false

      this.rows.push(row)
      const patch = { rows: this.rows.slice(), stage: '第 ' + (this.cur + 1) + ' 段 播放中' }
      if (this.cur === 0) patch.firstBoot = msText(row.srcMs)
      this.setData(patch)

      this.push('ok', '段 ' + (this.cur + 1) + ' 出声 ' + Math.round(row.srcMs) + 'ms' +
        (row.gapMs != null ? ' · 间隙 ' + Math.round(row.gapMs) + 'ms' : ''))
    })

    on('onEnded', () => {
      if (!this.running) return
      const now = Date.now()
      this.prevEnded = now
      this.push('ended', '段 ' + (this.cur + 1) + ' 播完')

      if (this.cur < SEG_COUNT - 1) {
        this.cur++
        // 关键：同步换源，中间不加任何延时
        this.playSeg(this.cur)
      } else {
        this.finish()
      }
    })

    on('onError', (e) => {
      // BAM 的 onError 经常只给个 10004、errMsg 是空的，全量打出来才好定位
      let msg = 'unknown'
      try {
        msg = (e && (e.errMsg || e.errCode)) || JSON.stringify(e)
      } catch (err) {}
      this.push('error', String(msg))

      // 本地文件实验的失败，单独报，别混进连播结论
      if (this.localT) {
        this.localT = 0
        if (this.localFuse) { clearTimeout(this.localFuse); this.localFuse = null }
        this.setData({
          localState: '❌ 本地文件播不了：' + msg + '\n预取只能走 HTTP 缓存或服务端拼接'
        })
        return
      }

      this.running = false
      this.setData({ running: false, stage: '出错中断' })
      this.setData({
        verdict: '播放出错（' + msg + '）。\n先查三件事：① 地址是不是填成了 localhost；② 手机和电脑是否同一 WiFi；③ 电脑浏览器能否打开 http://' +
          (this.data.host || '').replace(/^https?:\/\//, ''),
        verdictKind: 'error'
      })
    })

    on('onWaiting', () => this.push('waiting', '缓冲中'))
  },

  finish() {
    this.running = false

    const gaps = this.rows.filter(r => r.gapMs != null).map(r => r.gapMs)
    const avg = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : null
    const max = gaps.length ? Math.max.apply(null, gaps) : null

    let verdict = ''
    let kind = 'info'
    if (avg == null) {
      verdict = '数据不足'
    } else if (avg <= 300) {
      verdict = '🟢 独立段方案成立 —— 直接做预取队列，不用服务端拼接'
      kind = 'ok'
    } else if (avg <= 1000) {
      verdict = '🟡 勉强可听，但要做「相邻两段预拼接」把间隙压到 300ms 内'
      kind = 'warn'
    } else {
      verdict = '🔴 必须服务端拼接成连续流，独立段方案出局'
      kind = 'error'
    }
    if (this.rows.some(r => r.delayed)) {
      verdict += '\n⚠ 有段需要延迟换源（ended 回调里同步换 src 不被接受），这本身是平台约束'
      if (kind === 'ok') kind = 'warn'
    }

    // 离散度检查：一个 12s 的异常值能把平均值彻底带偏。
    // 这种数据说明网络在抖，不能拿来判架构 —— 判据本身没错，是样本不可信。
    if (avg != null && max > avg * 2.5) {
      verdict += '\n⚠ 最大间隙是平均的 ' + (max / avg).toFixed(1) +
        ' 倍，有网络异常值主导 —— 本轮不能下架构结论，换稳定网络复测'
      if (kind === 'ok') kind = 'warn'
    }

    // 平台侧的真实换段成本 = 起播（canplay→出声）。
    // 网络那部分可以靠预取消掉，起播这部分消不掉，它才是架构的下限。
    const boots = this.rows.map(r => r.bootMs).filter(v => v != null)
    const bootAvg = boots.length ? boots.reduce((a, b) => a + b, 0) / boots.length : null
    if (bootAvg != null) {
      verdict = '起播成本（预取后真正剩下的）平均 ' + Math.round(bootAvg) + 'ms\n' + verdict
    }

    this.setData({
      running: false,
      stage: '测完',
      avgGap: msText(avg),
      maxGap: msText(max),
      verdict,
      verdictKind: kind
    })
    this.push('done', '平均间隙 ' + msText(avg) + ' / 最大 ' + msText(max))
  },

  onCopy() {
    const payload = {
      host: this.data.host,
      firstBoot: this.data.firstBoot,
      avgGap: this.data.avgGap,
      maxGap: this.data.maxGap,
      rows: this.rows,
      verdict: this.data.verdict,
      now: new Date().toISOString(),
      logs: this.data.logs
    }
    wx.setClipboardData({
      data: JSON.stringify(payload, null, 2),
      success: () => wx.showToast({ title: '已复制', icon: 'success' })
    })
  },

  push(e, v) {
    const logs = [{ t: this.hhmmss(), e, v }].concat(this.data.logs).slice(0, 40)
    this.setData({ logs })
  },

  hhmmss() {
    const d = new Date()
    const two = n => (n < 10 ? '0' + n : '' + n)
    return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()) +
      '.' + String(d.getMilliseconds()).padStart(3, '0')
  }
})
