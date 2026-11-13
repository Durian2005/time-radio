// M2 · 实时链路最小实现
// 流程：点按钮 -> 请求本地 TTS 服务 -> 拿到 mp3 网络地址 -> BackgroundAudioManager 播放
// 三个数：接口往返 / TTS 合成 / 从点下去到真正出声

const STORE_HOST = 'rt_host_v1'
const DEFAULT_HOST = 'http://localhost:7788'
const SAMPLE = '各位听众，晚上好。这里是城市广播电台，现在为您播送今晚的节目。'

function two(n) { return n < 10 ? '0' + n : '' + n }
function clock(ts) {
  const d = new Date(ts)
  return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
}
function ms(v) {
  if (v == null) return '—'
  return v >= 1000 ? (v / 1000).toFixed(2) + 's' : Math.round(v) + 'ms'
}

Page({
  data: {
    host: DEFAULT_HOST,
    text: SAMPLE,
    busy: false,
    netText: '—',
    synthText: '—',
    firstText: '—',
    status: '还没开始',
    logs: []
  },

  onLoad() {
    const saved = wx.getStorageSync(STORE_HOST)
    if (saved) this.setData({ host: saved })

    this.bam = wx.getBackgroundAudioManager()
    this.t0 = 0
    this.firstAt = 0

    this.bam.onPlay(() => {
      this.push('ok', '出声')
      if (this.t0 && !this.firstAt) {
        this.firstAt = Date.now()
        const delta = this.firstAt - this.t0
        this.setData({
          firstText: ms(delta),
          status: '点下去 → 出声：' + ms(delta),
          busy: false
        })
      }
    })
    this.bam.onEnded(() => this.push('ok', '播完'))
    this.bam.onStop(() => this.push('stop', '停止'))
    this.bam.onError(e => {
      this.push('error', (e && e.errMsg) || '播放出错')
      this.setData({ busy: false, status: '播放出错' })
    })
  },

  onHost(e) {
    this.setData({ host: e.detail.value })
    wx.setStorageSync(STORE_HOST, e.detail.value)
  },

  onText(e) {
    this.setData({ text: e.detail.value })
  },

  onGo() {
    if (this.data.busy) return
    const text = (this.data.text || '').trim()
    const host = (this.data.host || '').replace(/\/+$/, '')

    if (!text) return wx.showToast({ title: '先写点内容', icon: 'none' })

    this.t0 = Date.now()
    this.firstAt = 0
    this.setData({
      busy: true,
      firstText: '—',
      status: '请求中…',
      netText: '—',
      synthText: '—'
    })
    this.push('req', text.length + ' 字')

    wx.request({
      url: host + '/tts?text=' + encodeURIComponent(text),
      method: 'GET',
      timeout: 30000,
      success: (res) => {
        const dt = Date.now() - this.t0
        this.setData({ netText: ms(dt) })

        if (res.statusCode !== 200 || !res.data || !res.data.url) {
          this.push('error', 'HTTP ' + res.statusCode + ' ' + JSON.stringify(res.data).slice(0, 120))
          this.setData({ busy: false, status: '接口失败，检查服务是否启动' })
          return
        }

        const d = res.data
        this.setData({
          synthText: d.cached ? '缓存' : ms(d.synthMs),
          status: '拿到地址，开始播放…'
        })
        this.push('ok', '接口 ' + ms(dt) + (d.cached ? '（命中缓存）' : ''))

        this.bam.title = '实时 TTS 测试'
        this.bam.epname = 'M2'
        this.bam.singer = d.voice || ''
        this.bam.src = d.url
      },
      fail: (e) => {
        this.push('error', (e && e.errMsg) || '请求失败')
        this.setData({ busy: false, status: '连不上服务：' + host })
      }
    })
  },

  onStop() {
    this.bam.stop()
    this.setData({ busy: false, status: '已停止' })
  },

  onCopy() {
    wx.setClipboardData({
      data: JSON.stringify({
        host: this.data.host,
        net: this.data.netText,
        synth: this.data.synthText,
        first: this.data.firstText,
        logs: this.data.logs
      }, null, 2)
    })
  },

  push(e, v) {
    const logs = [{ t: clock(Date.now()), e, v }].concat(this.data.logs).slice(0, 40)
    this.setData({ logs })
  }
})
