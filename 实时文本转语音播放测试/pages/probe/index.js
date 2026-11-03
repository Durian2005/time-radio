// GATE 0 探针
// 目的：验证手机锁屏 / 切后台后，BackgroundAudioManager 是否继续播放。
// 判读只看三个证据：rounds（播完次数）、maxCur（本轮最远）、lastTick（最后心跳）。
// 这三个数都只会在「音频真的在走」时才变化 —— 逻辑层被系统挂起时不会伪造它们。

const STORE = 'gate0_probe_v1'
const DEFAULT_URL = 'https://www.w3schools.com/html/horse.mp3'

function two(n) {
  return n < 10 ? '0' + n : '' + n
}

function clock(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
}

Page({
  data: {
    url: DEFAULT_URL,
    title: 'Gate0 探针',
    loop: true,
    rounds: 0,
    maxCurText: '0.0s',
    lastTickText: '—',
    nowText: clock(Date.now()),
    elapsedText: '—',
    avgText: '—',
    logs: []
  },

  onLoad() {
    this.maxCur = 0
    this.lastTick = 0
    this.lastPersist = 0
    this.startTs = 0

    this.bam = wx.getBackgroundAudioManager()
    this.bindEvents()
    this.restore()

    this.timer = setInterval(() => {
      this.setData({ nowText: clock(Date.now()) })
      this.renderCounter()
    }, 1000)

    console.log('[gate0] requiredBackgroundModes 应包含 audio')
  },

  // 经过时长 / 平均每圈 —— 用来验证「熄屏期间是否真的在播」
  renderCounter() {
    if (!this.startTs) return
    const sec = Math.floor((Date.now() - this.startTs) / 1000)
    const m = Math.floor(sec / 60)
    const s = sec % 60
    const rounds = this.data.rounds
    const avg = rounds > 0 ? (sec / rounds).toFixed(1) + 's' : '—'
    const elapsedText = two(m) + ':' + two(s)
    if (elapsedText !== this.data.elapsedText || avg !== this.data.avgText) {
      this.setData({ elapsedText, avgText: avg })
    }
  },

  onHide() {
    this.persist()
  },

  onUnload() {
    this.persist()
    if (this.timer) clearInterval(this.timer)
  },

  // ---------- 事件绑定 ----------
  bindEvents() {
    const b = this.bam

    b.onPlay(() => this.push('play', '开始播放'))
    b.onPause(() => this.push('pause', '暂停 @ ' + (b.currentTime || 0).toFixed(1) + 's'))
    b.onStop(() => this.push('stop', '停止 @ ' + (b.currentTime || 0).toFixed(1) + 's'))
    b.onWaiting(() => this.push('waiting', '缓冲中'))
    b.onCanplay(() => this.push('canplay', '可播'))
    b.onError((e) => this.push('error', (e && e.errMsg) || 'unknown'))

    b.onEnded(() => {
      const rounds = this.data.rounds + 1
      this.maxCur = 0
      this.setData({ rounds, maxCurText: '0.0s' })
      this.push('ended', '播完第 ' + rounds + ' 次')

      if (this.data.loop) {
        // 重复播放必须重新挂 src
        setTimeout(() => {
          this.bam.title = this.data.title
          this.bam.src = this.data.url
        }, 300)
      }
    })

    b.onTimeUpdate(() => {
      const c = b.currentTime || 0
      this.lastTick = Date.now()

      // 只有明显前进才刷新，避免每 250ms 一次 setData
      if (c - this.maxCur >= 0.5) {
        this.maxCur = c
        this.setData({
          maxCurText: c.toFixed(1) + 's',
          lastTickText: clock(this.lastTick)
        })
      } else if (Date.now() - (this.lastUiTick || 0) > 2000) {
        this.setData({ lastTickText: clock(this.lastTick) })
        this.lastUiTick = Date.now()
      }

      // 每 5 秒落一次盘，防止小程序被系统回收后证据丢失
      if (Date.now() - this.lastPersist > 5000) this.persist()
    })
  },

  // ---------- 控制 ----------
  onUrlInput(e) {
    this.setData({ url: e.detail.value })
  },

  onLoopChange(e) {
    this.setData({ loop: e.detail.value })
    this.persist()
  },

  onPlay() {
    const url = (this.data.url || '').trim()
    if (!url) {
      wx.showToast({ title: '先填音频地址', icon: 'none' })
      return
    }
    if (!/^https?:\/\//.test(url)) {
      wx.showToast({ title: '必须是 http(s) 地址', icon: 'none' })
      return
    }

    // title 必填，否则 iOS 锁屏可能不显示控制条
    this.bam.title = this.data.title
    this.bam.epname = 'Gate0'
    this.bam.singer = 'probe'

    if (!this.startTs) {
      this.startTs = Date.now()
      this.push('start', '开始计时，锁屏后别看手机')
      this.renderCounter()
    }

    this.bam.src = url
    this.push('set src', url.length > 44 ? url.slice(0, 44) + '…' : url)
    this.persist()
  },

  onPause() {
    this.bam.pause()
  },

  onStop() {
    this.bam.stop()
  },

  onReset() {
    wx.showModal({
      title: '清空记录',
      content: '会清掉播完次数、本轮最远和日志。音频地址保留。',
      success: (res) => {
        if (!res.confirm) return
        wx.removeStorageSync(STORE)
        this.maxCur = 0
        this.lastTick = 0
        this.startTs = 0
        this.setData({
          rounds: 0,
          maxCurText: '0.0s',
          lastTickText: '—',
          elapsedText: '—',
          avgText: '—',
          logs: []
        })
      }
    })
  },

  onCopy() {
    const payload = {
      url: this.data.url,
      rounds: this.data.rounds,
      maxCur: this.maxCur,
      lastTick: clock(this.lastTick),
      now: clock(Date.now()),
      logs: this.data.logs
    }
    wx.setClipboardData({
      data: JSON.stringify(payload, null, 2),
      success: () => wx.showToast({ title: '已复制', icon: 'success' })
    })
  },

  // ---------- 内部 ----------
  push(e, v) {
    const logs = [{ t: clock(Date.now()), e, v }].concat(this.data.logs).slice(0, 40)
    this.setData({ logs })
  },

  persist() {
    this.lastPersist = Date.now()
    try {
      wx.setStorageSync(STORE, {
        url: this.data.url,
        loop: this.data.loop,
        rounds: this.data.rounds,
        maxCur: this.maxCur,
        lastTick: this.lastTick,
        startTs: this.startTs
      })
    } catch (err) {
      console.warn('[gate0] persist failed', err)
    }
  },

  restore() {
    let s = null
    try {
      s = wx.getStorageSync(STORE)
    } catch (err) {
      s = null
    }
    if (!s) return

    this.maxCur = s.maxCur || 0
    this.lastTick = s.lastTick || 0
    this.startTs = s.startTs || 0
    this.setData({
      url: s.url || DEFAULT_URL,
      loop: s.loop !== false,
      rounds: s.rounds || 0,
      maxCurText: (s.maxCur || 0).toFixed(1) + 's',
      lastTickText: clock(s.lastTick)
    })
    this.renderCounter()
    this.push('restore', '恢复上次记录：播完 ' + (s.rounds || 0) + ' 次')
  }
})
