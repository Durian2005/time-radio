// M2 · 整期播放（预生成通路）
// ---------------------------------------------------------------
// 这条通路和 pages/rt 的实时通路是两件事：
//   rt   —— 文字 → 现合成 → 播（等 2~5s，适合点播、换台）
//   play —— 已生成好的整期 → 直接播（0 等待，是主通路，对应 D-01）
//
// 这一页除了「能播」，还要回答一个真实产品问题：
//   老人的蓝牙音箱没电、助听器走远、地铁出隧道 —— 断了之后会不会自己接上。
// 所以核心不是播放按钮，是下面三件事：
//   1. 看门狗：每 1 秒比对 currentTime 有没有前进，停摆就判中断
//      （蓝牙断开在部分机型上一条回调都不给，只能靠「时间不走了」判断）
//   2. 自动续播：按 1/2/4/8/16 秒退避重新挂 src，并 seek 回断点
//   3. 留下证据：断点位置、恢复次数、最后心跳 —— 真机上填表用
//
// 三处容易写错、这里特意绕开的坑：
//   a. 不能用 state === 'recovering' 当防重入锁 —— 重试失败时状态还是 recovering，
//      会被自己挡住，永远不再重试。用独立的 recoverPending 标志。
//   b. onTimeUpdate 不能无条件把 stallSince 清零 —— 有些机型在停摆时仍然按同样的
//      currentTime 反复触发，一清零看门狗就永远不响。只有「真的前进了」才算数。
//   c. 已播时长不能拿墙钟算 —— 暂停、缓冲、锁屏都在走墙钟。只累加「状态确实是 playing」的秒数。

const STORE = 'play_v1'
const STORE_HOST = 'play_host_v1'
const DEFAULT_HOST = 'http://localhost:7799'
const MAX_RETRY = 5
const STALL_MS = 8000          // 播放中多久没前进算停摆
const BUFFER_MS = 20000        // 缓冲中给更宽的容忍（弱网）
const RECOVER_MS = 15000       // 重挂 src 之后多久还没动静，再判一次

function two(n) { return n < 10 ? '0' + n : '' + n }
function clock(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
}
function mmss(sec) {
  if (sec == null || !isFinite(sec) || sec < 0) return '—'
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return two(m) + ':' + two(s)
}

Page({
  data: {
    host: DEFAULT_HOST,
    hostWarn: '',
    listState: 'idle',        // idle | loading | ok | fail
    listMsg: '还没拉清单',
    episodes: [],
    idx: 0,
    curTitle: '还没选集',
    curMeta: '',
    durSec: 0,
    curSec: 0,
    curText: '00:00',
    durText: '00:00',
    playing: false,
    // 模板只能读 data，读不到页面实例上的 this.state。
    // 播放按钮的文字（播放/暂停/继续）就是靠这个字段，必须与 this.state 同步。
    state: 'idle',
    stateText: '待机',
    stateKind: 'info',
    recoverCount: 0,
    breakText: '—',
    lastTickText: '—',
    playedText: '00:00',
    resumeText: '',
    logs: []
  },

  // ============ 生命周期 ============
  onLoad() {
    this.syncState('idle')
    this.userPaused = false
    this.userStopped = false
    this.retry = 0
    this.recoverPending = false
    this.pendingSeek = null
    this.lastCur = 0
    // anchor = 最后一次「确认播到过」的位置。与 lastCur 的区别：
    // lastCur 会在重挂 src 时被清零（用来判断播放器有没有前进），
    // anchor 不清 —— 它就是出错时要退回去的那个点。
    this.anchor = 0
    this.stallSince = 0
    this.buffering = false
    this.lastTick = 0
    this.playedSec = 0
    this.lastPersist = 0

    const savedHost = wx.getStorageSync(STORE_HOST)
    if (savedHost) this.setData({ host: savedHost })

    // 真机上 localhost 指向手机自己，填了必然拉不到清单
    try {
      this.isDevice = wx.getSystemInfoSync().platform !== 'devtools'
    } catch (e) {
      this.isDevice = false
    }
    this.checkHost(this.data.host)

    this.bam = wx.getBackgroundAudioManager()
    this.bindEvents()
    this.restore()

    this.timer = setInterval(() => this.tick(), 1000)

    // 上次用过的地址直接拉一次，省得每次手点
    if (savedHost) {
      this.push('info', '沿用上次的服务地址')
      this.onLoadList()
    }
  },

  onHide() { this.persist() },

  onUnload() {
    this.persist()
    if (this.timer) clearInterval(this.timer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
  },

  // ============ 节目清单 ============
  onHost(e) {
    this.setData({ host: e.detail.value })
    wx.setStorageSync(STORE_HOST, e.detail.value)
    this.checkHost(e.detail.value)
  },

  checkHost(h) {
    const host = (h || '').trim()
    const bad = this.isDevice && /(localhost|127\.0\.0\.1)/i.test(host)
    // 最常见的错法：把 IP 末位和端口粘在一起（10.20.0.1799），或者漏掉 :7799
    const noPort = host && !/^https?:\/\/[^/:]+:\d{2,5}\/?$/i.test(host)

    let warn = ''
    if (bad) {
      warn = '真机上 localhost 指向手机自己 —— 必须填电脑的内网 IP，服务启动时会打印（形如 http://10.20.0.1:7799）'
    } else if (noPort) {
      warn = '地址格式不对：必须带端口号，形如 http://10.20.0.1:7799（IP 后面要有冒号）'
    }
    this.setData({ hostWarn: warn })
    return !warn
  },

  onLoadList() {
    const host = (this.data.host || '').trim().replace(/\/+$/, '')
    if (!host) return wx.showToast({ title: '先填服务地址', icon: 'none' })
    if (!this.checkHost(host)) {
      this.setData({ listState: 'fail', listMsg: this.data.hostWarn })
      return wx.showToast({ title: '地址格式不对，看红字', icon: 'none' })
    }

    this.setData({ listState: 'loading', listMsg: '拉取中…' })
    wx.request({
      url: host + '/manifest.json',
      timeout: 8000,
      success: (res) => {
        if (res.statusCode !== 200 || !res.data || !res.data.episodes) {
          this.setData({
            listState: 'fail',
            listMsg: 'HTTP ' + res.statusCode + ' —— 检查 media_server 是否启动、清单是否生成'
          })
          this.push('error', '清单 HTTP ' + res.statusCode)
          return
        }
        const eps = res.data.episodes || []
        if (!eps.length) {
          this.setData({ listState: 'fail', listMsg: '清单是空的，先跑 build_manifest' })
          return
        }
        this.setData({
          episodes: eps,
          listState: 'ok',
          listMsg: '共 ' + eps.length + ' 个成品'
        })
        this.push('ok', '清单 ' + eps.length + ' 条')
        // 存的 idx 可能是上一版清单的，越界就夹回来
        const i = Math.min(Math.max(0, this.data.idx || 0), eps.length - 1)
        this.selectIndex(i, false)
      },
      fail: (e) => {
        this.setData({
          listState: 'fail',
          listMsg: '连不上 ' + host + '（真机要用电脑内网 IP）'
        })
        this.push('error', (e && e.errMsg) || '请求失败')
      }
    })
  },

  onPick(e) {
    const i = Number(e.currentTarget.dataset.i)
    if (i === this.data.idx && this.state === 'playing') return
    this.selectIndex(i, true)
  },

  // 只切选集信息，不自动播（一进页面就出声会吓到人）
  selectIndex(i, stopFirst) {
    const ep = this.data.episodes[i]
    if (!ep) return
    if (stopFirst) this.stop(true)

    // 只有真的换集才清零；单纯刷新清单时保留上次的续播点
    if (stopFirst) {
      this.playedSec = 0
      this.lastCur = 0
    }
    const patch = {
      idx: i,
      curTitle: ep.title,
      curMeta: ep.durationText + ' · ' + ep.sizeText + (ep.chars ? ' · ' + ep.chars + ' 字' : ''),
      durSec: Math.floor(ep.duration || 0),
      durText: ep.durationText
    }
    // 「接着上次听」必须绑到具体某一期 —— 否则换一期它会把另一期的位置套上来
    if (this.resumeId && ep.id === this.resumeId && this.resumePos > 10) {
      patch.resumeText = '上次停在 ' + mmss(this.resumePos)
    } else {
      patch.resumeText = ''
    }
    if (stopFirst || this.state === 'idle') {
      // 正在播的时候刷新清单，别把进度条按回 0
      patch.curSec = 0
      patch.curText = '00:00'
      patch.playedText = '00:00'
    }
    this.setData(patch)
  },

  // ============ 播放控制 ============
  onToggle() {
    if (this.state === 'playing') return this.pause()
    if (this.state === 'loading') return
    if (this.state === 'paused' || this.state === 'recovering') {
      const at = (this.bam && this.bam.currentTime) || 0
      return this.playAt(at)
    }
    return this.playAt(0)
  },

  onRestart() { this.playAt(0) },

  onResumeLast() { this.playAt(this.resumePos || 0) },

  onStop() { this.stop(false) },

  playAt(pos) {
    const ep = this.data.episodes[this.data.idx]
    if (!ep) return wx.showToast({ title: '先拉清单、选一期', icon: 'none' })

    const host = (this.data.host || '').trim().replace(/\/+$/, '')
    const from = pos > 1 ? pos : 0

    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    this.recoverPending = false
    this.userPaused = false
    this.userStopped = false
    this.retry = 0
    this.lastCur = 0            // 从 0 起算，等 currentTime 真的动了再推进
    this.anchor = from          // 出错要退回的位置
    this.stallSince = 0
    this.buffering = false
    this.playedSec = 0
    this.pendingSeek = from > 0 ? from : null
    this.trackUrl = host + ep.path

    this.setState('loading', from > 0 ? '从 ' + mmss(from) + ' 接着播…' : '加载中…', 'info')
    this.setData({ playing: false, playedText: '00:00' })

    // title 必填：为空时 iOS 锁屏不显示控制条，安卓可能直接报错
    this.bam.title = ep.title
    this.bam.epname = '时光机器'
    this.bam.singer = ep.voice || '年代腔'
    this.bam.src = this.trackUrl

    this.push('info', '加载 ' + ep.title + ' ' + ep.durationText)
    this.persist()
  },

  pause() {
    this.userPaused = true
    this.bam.pause()
    this.setState('paused', '已暂停 @ ' + mmss((this.bam && this.bam.currentTime) || 0), 'info')
    this.setData({ playing: false })
    this.persist()
  },

  // silent = 静默停止（切集时用），由调用方统一记日志
  stop(silent) {
    this.userStopped = true
    this.userPaused = false
    this.retry = 0
    this.recoverPending = false
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    try { this.bam.stop() } catch (e) {}
    this.syncState('idle')
    this.setData({ playing: false, stateText: '已停止', stateKind: 'info' })
    if (!silent) this.push('stop', '手动停止')
    this.persist()
  },

  onSeeking(e) {
    const v = Number(e.detail.value) || 0
    this.setData({ curSec: v, curText: mmss(v) })
  },

  onSeekEnd(e) {
    const v = Number(e.detail.value) || 0
    if (!this.data.episodes.length) return

    if (this.state === 'playing') {
      this.pendingSeek = v
      try { this.bam.seek(v) } catch (err) {}
      this.lastCur = 0            // 拖动是人为跳跃，别让看门狗误判
      this.stallSince = 0
      this.push('info', '定位 ' + mmss(v))
      return
    }
    this.playAt(v)
  },

  // ============ BAM 事件 ============
  bindEvents() {
    const b = this.bam
    const on = (name, fn) => {
      if (typeof b[name] === 'function') b[name](fn)
    }

    on('onPlay', () => {
      const wasRecovering = this.state === 'recovering'
      this.recoverPending = false
      this.buffering = false
      this.stallSince = 0
      this.lastTick = Date.now()
      this.setData({ playing: true })

      if (wasRecovering) {
        // 恢复成功：计数、清退避、把状态从 recovering 拉回 playing
        this.retry = 0
        this.setData({ recoverCount: this.data.recoverCount + 1 })
        this.setState('playing', '已自动续播 @ ' + mmss((b.currentTime) || 0), 'ok')
        this.push('ok', '续播成功 @ ' + mmss((b.currentTime) || 0))
      } else {
        this.syncState('playing')
        this.setState('playing', '播放中', 'ok')
        this.push('ok', '开始播放')
      }
      this.persist()
    })

    on('onPause', () => {
      this.setData({ playing: false })
      if (this.userPaused) { this.syncState('paused'); return }
      // 没点过暂停却收到 pause：输出设备被系统切走（蓝牙断开、来电）
      this.scheduleRecover('系统暂停', (b.currentTime) || 0)
    })

    on('onStop', () => {
      this.setData({ playing: false })
      if (this.userStopped) { this.syncState('idle'); return }
      // 蓝牙断开最常见的表现就是这里直接 stop，之后不再有任何回调
      this.scheduleRecover('系统停止', (b.currentTime) || 0)
    })

    on('onEnded', () => {
      this.recoverPending = false
      this.syncState('ended')
      this.setData({ playing: false })
      this.push('ended', '整期播完')
      this.setState('ended', '整期播完 · 点「从头」重听', 'ok')
      this.persist()
    })

    on('onWaiting', () => {
      this.buffering = true
      this.push('waiting', '缓冲中…')
    })

    on('onCanplay', () => {
      this.buffering = false
      this.stallSince = 0
      this.lastCur = 0
      // 重新挂 src 后必须等 canplay 再 seek，早了会被丢掉
      if (this.pendingSeek != null) {
        const target = this.pendingSeek
        this.pendingSeek = null
        try { b.seek(target) } catch (e) {}
        this.push('info', '已定位到 ' + mmss(target))
      }
    })

    on('onTimeUpdate', () => {
      const c = b.currentTime || 0

      // 关键：只有「真的前进了」才推进基准线。
      // 有的机型停摆时仍按同样的 currentTime 反复触发，无条件清零会让看门狗永不响。
      if (c - this.lastCur > 0.2) {
        this.lastCur = c
        this.anchor = c          // 真的播到这里了，记下来
        this.stallSince = 0
        this.lastTick = Date.now()
      }

      const sec = Math.floor(c)
      if (sec !== this.data.curSec) {
        this.setData({
          curSec: sec,
          curText: mmss(c),
          lastTickText: clock(this.lastTick)
        })
      }
      if (Date.now() - this.lastPersist > 5000) this.persist()
    })

    on('onError', (e) => {
      const msg = (e && (e.errMsg || e.errCode)) || 'unknown'
      this.push('error', String(msg))
      this.setData({ playing: false })
      if (this.userStopped) return
      // lastCur 在重挂 src 时已被清零，不能单独当恢复点（否则中途出错会从头播）
      this.scheduleRecover('播放错误', Math.max(this.lastCur || 0, this.anchor || 0))
    })
  },

  // ============ 看门狗 ============
  tick() {
    // 只累加「状态确实是 playing」的秒数 —— 暂停、缓冲、锁屏都不会虚增
    if (this.state === 'playing') {
      this.playedSec++
      const t = mmss(this.playedSec)
      if (t !== this.data.playedText) this.setData({ playedText: t })
    }

    if (this.state !== 'playing' && this.state !== 'loading' && this.state !== 'recovering') return

    const now = Date.now()
    const c = (this.bam && this.bam.currentTime) || 0

    if (c - this.lastCur > 0.2) {
      this.lastCur = c
      this.stallSince = 0
      return
    }

    if (!this.stallSince) this.stallSince = now

    let limit = STALL_MS
    if (this.buffering) limit = BUFFER_MS
    else if (this.state === 'recovering') limit = RECOVER_MS

    if (now - this.stallSince > limit) {
      const reason = this.buffering ? '卡在缓冲' : (this.state === 'recovering' ? '重挂无响应' : '时间不走')
      // 系统停掉播放器后 currentTime 会归零，直接拿它当恢复点会从开头重播。
      // anchor 记的是最后一次确认播到的位置，两者取大。
      this.scheduleRecover(reason, Math.max(c, this.anchor || 0))
    }
  },

  // ============ 自动续播 ============
  scheduleRecover(reason, at) {
    if (this.userStopped) return
    if (this.recoverPending) return

    if (this.retry >= MAX_RETRY) {
      this.syncState('error')
      this.recoverPending = false
      this.setState('error', '自动恢复 ' + MAX_RETRY + ' 次都失败，请手动重试', 'error')
      this.push('error', '放弃自动恢复（' + MAX_RETRY + ' 次）')
      return
    }

    this.retry++
    const pos = at || 0
    // 退避 1 → 2 → 4 → 8 → 16 秒：断网时立刻重挂只会连撞 5 次，白烧掉重试额度
    const delay = Math.min(1000 * Math.pow(2, this.retry - 1), 16000)

    this.recoverPending = true
    this.syncState('recovering')
    this.pendingSeek = pos > 1 ? pos : null
    this.stallSince = 0
    this.lastCur = 0

    this.setData({
      playing: false,
      breakText: mmss(pos),
      stateText: '中断（' + reason + '）· ' + (delay / 1000) + 's 后第 ' + this.retry + ' 次续播',
      stateKind: 'warn'
    })
    this.push('warn', '中断(' + reason + ') @ ' + mmss(pos) + '，' + (delay / 1000) + 's 后重试')

    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => this.replay(pos), delay)
  },

  replay(pos) {
    this.recoverPending = false
    this.stallSince = 0
    this.lastCur = 0

    if (this.userStopped) return
    const ep = this.data.episodes[this.data.idx]
    if (!ep || !this.trackUrl) return

    this.pendingSeek = pos > 1 ? pos : null
    this.bam.title = ep.title
    this.bam.epname = '时光机器'
    this.bam.singer = ep.voice || '年代腔'
    // 加个变化量：同一地址重复赋值，部分机型会当成「已在播」直接忽略
    this.bam.src = this.trackUrl + '?n=' + this.retry + '-' + Date.now()

    this.push('info', '第 ' + this.retry + ' 次重挂 src → ' + mmss(pos))
  },

  // ============ 日志 / 持久化 ============
  push(e, v) {
    const logs = [{ t: clock(Date.now()), e, v }].concat(this.data.logs).slice(0, 60)
    this.setData({ logs })
  },

  // 所有状态变更都必须走这里，否则 data.state 会和 this.state 脱节，
  // 表现为按钮文字永远停在「播放」。
  setState(state, text, kind) {
    this.state = state
    this.setData({ state, stateText: text, stateKind: kind || 'info' })
  },

  // 只改状态、不动文案（那些地方文案由别处负责）
  syncState(state) {
    this.state = state
    if (this.data.state !== state) this.setData({ state })
  },

  persist() {
    this.lastPersist = Date.now()
    try {
      const ep = this.data.episodes[this.data.idx]
      wx.setStorageSync(STORE, {
        idx: this.data.idx,
        id: ep ? ep.id : null,      // 续播点必须跟集数绑定
        pos: this.anchor || 0,
        recoverCount: this.data.recoverCount,
        breakText: this.data.breakText
      })
    } catch (e) {}
  },

  restore() {
    let s = null
    try { s = wx.getStorageSync(STORE) } catch (e) {}
    if (!s) return

    this.resumePos = s.pos || 0
    this.resumeId = s.id || null
    this.lastCur = s.pos || 0        // 别让随后的 persist 把续播点抹成 0
    this.anchor = s.pos || 0
    const data = { recoverCount: s.recoverCount || 0, breakText: s.breakText || '—' }
    if (typeof s.idx === 'number') data.idx = s.idx
    this.setData(data)
    this.push('restore', '上次停在 ' + mmss(s.pos) + '，恢复 ' + (s.recoverCount || 0) + ' 次')
  },

  onCopy() {
    const payload = {
      host: this.data.host,
      episode: this.data.curTitle,
      state: this.state,
      position: mmss(this.lastCur),
      recoverCount: this.data.recoverCount,
      breakAt: this.data.breakText,
      lastTick: this.data.lastTickText,
      played: this.data.playedText,
      now: clock(Date.now()),
      logs: this.data.logs
    }
    wx.setClipboardData({
      data: JSON.stringify(payload, null, 2),
      success: () => wx.showToast({ title: '已复制', icon: 'success' })
    })
  }
})
