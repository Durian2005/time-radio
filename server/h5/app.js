/**
 * 子女端 H5（FEATURES-V2 P1）
 * ==========================
 * 三屏：绑定 → 录音 → 已发列表。纯原生 JS，无构建、无第三方库。
 *
 * 为什么不用框架：这页总共不到 300 行逻辑，引入框架要占掉子女端首屏时间，
 * 而子女端的使用场景是「打开、录 30 秒、关掉」——首屏比什么都重要。
 *
 * 两个关键设计：
 *   1. 令牌存 localStorage。丢了（换手机 / 清缓存）就重新输一次家庭码，
 *      家庭码长期有效，这个兜底成立。
 *   2. 列表页只显示「已送达」。接口本身也不返回「已听」——红线在这里是契约级的，
 *      不是这一层藏起来的。
 */

(function () {
  'use strict'

  var TOKEN_KEY = 'tr_family_token'
  var ROLE_KEY = 'tr_family_role'
  var MAX_SEC = 60
  var JOIN = '/family/join'
  var LIST = '/voice/list'
  var VOICE = '/voice'

  var state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    role: localStorage.getItem(ROLE_KEY) || '',
    view: 'bind',
    rec: null,          // { recorder, stream, chunks, startedAt, timer, url }
    playingAudio: null
  }

  var $ = function (id) { return document.getElementById(id) }

  // ---------------------------------------------------------------- 工具
  function toast(msg, ok) {
    var el = $('toast')
    el.textContent = msg
    el.className = 'toast' + (ok ? ' ok' : '')
    el.hidden = false
    clearTimeout(toast._t)
    toast._t = setTimeout(function () { el.hidden = true }, 2600)
  }

  // ---------------------------------------------------------------- 导航
  //
  // 为什么不能只改 hidden：微信内置浏览器和手机浏览器里，系统「返回」= 退出网页。
  // 用户在录音页误触返回，整个 H5 就没了，还得重新输码绑定。
  // 所以每个换屏都 pushState 一条历史，再拦 popstate 自己回退；
  // 只有退到根屏（绑定页）时，才把返回键交还给浏览器。
  var VIEWS = { bind: 'view-bind', record: 'view-record', list: 'view-list' }
  var ROOT_VIEW = 'bind'

  function render(view) {
    if (!VIEWS[view]) view = ROOT_VIEW
    state.view = view
    Object.keys(VIEWS).forEach(function (k) {
      $(VIEWS[k]).hidden = (k !== view)
    })
    // 根屏不给返回（再退就是关网页，那是浏览器的行为）
    $('nav').hidden = (view === ROOT_VIEW)
    $('nav-title').textContent = view === 'record' ? '留一段话' : '已发的留言'
    window.scrollTo(0, 0)
  }

  /** 前进：写入一条历史，系统返回键就能退回上一屏 */
  function show(view) {
    if (view !== state.view) {
      try { history.pushState({ v: view }, '', '#' + view) } catch (e) {}
    }
    render(view)
  }

  /** 原地替换（登录失效、绑定成功这类，不该在历史里留痕） */
  function reset(view) {
    try { history.replaceState({ v: view }, '', '#' + view) } catch (e) {}
    render(view)
  }

  function goBack() {
    // 有历史就退一屏；没有（比如直接开 #list）就回根屏
    if (history.state && history.state.v && history.state.v !== ROOT_VIEW) {
      history.back()
      return
    }
    reset(ROOT_VIEW)
  }

  function mmss(sec) {
    var s = Math.max(0, Math.round(sec))
    var m = Math.floor(s / 60)
    var r = s % 60
    return (m < 10 ? '0' : '') + m + ':' + (r < 10 ? '0' : '') + r
  }

  function when(iso) {
    var d = new Date(iso)
    if (isNaN(d.getTime())) return ''
    var now = new Date()
    var p = function (n) { return (n < 10 ? '0' : '') + n }
    var sameDay = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
    if (sameDay) return '今天 ' + p(d.getHours()) + ':' + p(d.getMinutes())
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes())
  }

  /** 统一的接口调用。401 就退回绑定屏，别让人对着报错发呆 */
  function api(path, opts) {
    var o = opts || {}
    var headers = o.headers || {}
    if (state.token) headers['X-Family-Token'] = state.token
    return fetch(path, {
      method: o.method || 'GET',
      headers: headers,
      body: o.body
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null
        try { j = txt ? JSON.parse(txt) : null } catch (e) {}
        if (r.status === 401) {
          logout()
          throw new Error('需要重新绑定家庭码')
        }
        if (!r.ok) {
          throw new Error((j && j.error) || ('请求失败（' + r.status + '）'))
        }
        return j
      })
    })
  }

  function logout() {
    state.token = ''
    state.role = ''
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(ROLE_KEY)
    // 用 reset 不用 show：失效是"原地退回"，不该在历史里留一条
    reset('bind')
  }

  // ---------------------------------------------------------------- ① 绑定
  function pickRole(role) {
    state.role = role
    var btns = $('roles').querySelectorAll('button')
    for (var i = 0; i < btns.length; i++) {
      btns[i].className = btns[i].getAttribute('data-role') === role ? 'on' : ''
    }
  }

  function doJoin() {
    var code = ($('code').value || '').replace(/\D/g, '')
    if (code.length !== 6) return toast('家庭码是 6 位数字')
    if (!state.role) return toast('请选择你与老人的关系')

    var btn = $('btn-join')
    btn.disabled = true
    btn.textContent = '正在加入…'

    fetch(JOIN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code, role: state.role })
    }).then(function (r) {
      return r.text().then(function (txt) {
        var j = null
        try { j = txt ? JSON.parse(txt) : null } catch (e) {}
        if (!r.ok) throw new Error((j && j.error) || ('加入失败（' + r.status + '）'))
        return j
      })
    }).then(function (j) {
      state.token = j.token
      state.role = j.role
      localStorage.setItem(TOKEN_KEY, j.token)
      localStorage.setItem(ROLE_KEY, j.role)
      toast('已加入', true)
      show('record')
    }).catch(function (e) {
      toast(e.message)
    }).then(function () {
      btn.disabled = false
      btn.textContent = '加入'
    })
  }

  // ---------------------------------------------------------------- ② 录音
  /**
   * 平台限制：getUserMedia / MediaRecorder 只在「安全上下文」可用，
   * http:// + 局域网 IP 不算。所以这里先探测能力，探测不到就走「系统录音机 + 选文件」。
   * 不探测就硬调的话，用户在局域网里只会看到一句「打不开麦克风」，以为是坏了。
   */
  function canRecordInline() {
    if (!window.isSecureContext) return false
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false
    return typeof MediaRecorder !== 'undefined'
  }

  /** 读文件字节，用自带解析器算时长。amr 浏览器放不出来，但字节结构能算 */
  function durationFromBytes(file) {
    return new Promise(function (resolve) {
      if (!window.TRMedia || !window.FileReader) return resolve(0)
      var fr = new FileReader()
      fr.onload = function () {
        var d = 0
        try { d = window.TRMedia.durationOf(new Uint8Array(fr.result)) } catch (e) { d = 0 }
        resolve(d > 0 ? d : 0)
      }
      fr.onerror = function () { resolve(0) }
      fr.readAsArrayBuffer(file)
    })
  }

  /** 兜底：让 <audio> 读元数据（mp3 / m4a / wav 一般没问题） */
  function durationFromAudio(url) {
    return new Promise(function (resolve) {
      var a = new Audio()
      a.preload = 'metadata'
      a.onloadedmetadata = function () {
        resolve(isFinite(a.duration) && a.duration > 0 ? a.duration : 0)
      }
      a.onerror = function () { resolve(0) }
      a.src = url
    })
  }

  /**
   * 用户选了一段录音。
   * 时长获取顺序：自带的字节解析 → <audio> 元数据 → **认清显示不出，把计时器隐藏掉**。
   * 最后那种情况不再显示 `--:--`：一个破折号看不出任何信息，只让人以为坏了。
   */
  function usePickedFile(file) {
    var url = URL.createObjectURL(file)

    // 两个信号分开取：
    //   byteDur  —— 自己算的时长（amr / wav 都能算，哪怕放不出来）
    //   audioDur —— 浏览器能不能真的解出元数据（>0 说明这格式本机能放）
    durationFromBytes(file).then(function (byteDur) {
      return durationFromAudio(url).then(function (audioDur) {
        return { byteDur: byteDur, audioDur: audioDur }
      })
    }).then(function (r) {
      var dur = r.byteDur > 0 ? r.byteDur : r.audioDur
      var canPlayLocal = r.audioDur > 0

      state.rec = { recorder: null, stream: null, chunks: [], blob: file, durSec: dur, url: url, canPlay: canPlayLocal }

      if (dur > 0) {
        $('timer').hidden = false
        $('timer').textContent = mmss(dur)
      } else {
        $('timer').hidden = true
      }

      // amr 这类格式浏览器解不开，给「先听一遍」只会点了没声音。
      // 干脆不给这个按钮，用一句话说清"发出去就能听"。
      if (canPlayLocal) {
        $('btn-preview').hidden = false
        $('btn-preview').textContent = '先听一遍'
        $('timer-note').hidden = true
      } else {
        $('btn-preview').hidden = true
        $('timer-note').hidden = false
        $('timer-note').textContent = '这段本机放不了，发出去就能听。'
      }

      $('btn-send').disabled = false
      toast('已选好，可以发送', true)
    })
  }

  /**
   * 容器格式按支持度降级选。iOS Safari 只认 audio/mp4，安卓 Chrome 只认 webm —— 
   * 服务端两种都收，所以这里只需要「选出这台设备真能录的那个」。
   */
  function pickMime() {
    if (typeof MediaRecorder === 'undefined') return ''
    var cands = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']
    for (var i = 0; i < cands.length; i++) {
      try {
        if (MediaRecorder.isTypeSupported(cands[i])) return cands[i]
      } catch (e) {}
    }
    return ''
  }

  /** WAV 直录能力：安全上下文 + WebAudio + 编码器三样都在才行 */
  function canRecordWav() {
    if (!window.isSecureContext) return false
    if (!(window.AudioContext || window.webkitAudioContext)) return false
    if (!window.TRWav) return false
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false
    return true
  }

  function startRec() {
    $('btn-preview').hidden = true
    $('timer-note').hidden = true
    $('timer').hidden = false
    if (state.previewAudio) {
      try { state.previewAudio.pause() } catch (e) {}
      state.previewAudio = null
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return toast('这里不能直接在网页上录，用下面的方式选一段')
    }
    var useWav = canRecordWav()
    if (!useWav && typeof MediaRecorder === 'undefined') {
      return toast('这里不能直接在网页上录，用下面的方式选一段')
    }

    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var st = {
        kind: useWav ? 'wav' : 'mr',
        stream: stream,
        chunks: [],
        startedAt: Date.now(),
        timer: null,
        url: ''
      }
      state.rec = st

      if (useWav) startWav(st)
      else startMr(st)

      $('btn-rec').className = 'record on'
      $('btn-rec').textContent = '录音中…点击停止'
      $('btn-send').disabled = true

      st.timer = setInterval(function () {
        var el = (Date.now() - st.startedAt) / 1000
        $('timer').textContent = mmss(el)
        if (el >= MAX_SEC) stopRec()
      }, 200)
      $('timer').textContent = '00:00'
    }).catch(function (e) {
      var msg = e && e.name === 'NotAllowedError'
        ? '没有录音权限。允许之后重新点一次'
        : '录音没打开，再试一次'
      toast(msg)
    })
  }

  /**
   * 主路径：WebAudio 取 PCM → 自己拼 WAV。
   * 好处是产出物「小程序能播」，不需要 ffmpeg、也不需要引 mp3 编码库。
   */
  function startWav(st) {
    var AC = window.AudioContext || window.webkitAudioContext
    var ctx = new AC()
    st.ctx = ctx
    st.src = ctx.createMediaStreamSource(st.stream)
    st.proc = ctx.createScriptProcessor(4096, 1, 1)
    st.proc.onaudioprocess = function (e) {
      st.chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)))
    }
    st.zero = ctx.createGain()
    st.zero.gain.value = 0
    st.src.connect(st.proc)
    st.proc.connect(st.zero)
    // 不接到 destination 的话，部分浏览器根本不会回调 onaudioprocess；
    // 增益设成 0，所以不会把麦克风声音放出来造成啸叫。
    st.zero.connect(ctx.destination)
  }

  /** 兜底路径：MediaRecorder。录出来是 webm / m4a，老人端可能播不出，只在没有 WebAudio 时用 */
  function startMr(st) {
    var mime = pickMime()
    var rec
    try {
      rec = mime ? new MediaRecorder(st.stream, { mimeType: mime }) : new MediaRecorder(st.stream)
    } catch (e) {
      rec = new MediaRecorder(st.stream)
    }
    st.recorder = rec
    st.mime = mime
    rec.ondataavailable = function (ev) {
      if (ev.data && ev.data.size) st.chunks.push(ev.data)
    }
    rec.onstop = function () {
      clearInterval(st.timer)
      stopTracks(st.stream)
      var type = rec.mimeType || mime || 'audio/webm'
      applyBlob(st, new Blob(st.chunks, { type: type }))
    }
    rec.start()
  }

  /** 录完统一走这里：给自己试听用，也把「可以发送」的按钮点亮 */
  function applyBlob(st, blob) {
    if (!blob || !blob.size) {
      toast('没录到声音，再试一次')
      $('btn-rec').className = 'record'
      $('btn-rec').textContent = '按下开始录音'
      $('btn-send').disabled = true
      return
    }
    st.blob = blob
    st.url = URL.createObjectURL(blob)
    st.durSec = Math.min(MAX_SEC, (Date.now() - st.startedAt) / 1000)
    $('btn-rec').className = 'record'
    $('btn-rec').textContent = '重录（' + mmss(st.durSec) + '）'
    $('btn-send').disabled = false
    // 录完先能听一遍再决定发不发：说错话了当场知道，不用发出去再发现
    $('btn-preview').hidden = false
    $('btn-preview').textContent = '先听一遍'
  }

  /** 发送前试听本地这一段（还没上传，纯本地播放） */
  function previewRec() {
    var st = state.rec
    if (!st || !st.url) return toast('先录一段')
    if (state.previewAudio) {
      try { state.previewAudio.pause() } catch (e) {}
    }
    var a = new Audio(st.url)
    state.previewAudio = a
    $('btn-preview').textContent = '播放中…'
    a.onended = function () { $('btn-preview').textContent = '先听一遍' }
    a.onerror = function () { $('btn-preview').textContent = '先听一遍'; toast('放不出来，换台设备试试') }
    a.play().catch(function () {
      $('btn-preview').textContent = '先听一遍'
      toast('放不出来，换台设备试试')
    })
  }

  /** WAV 这条路的收尾：断开音频图、关掉上下文、编码成文件 */
  function finishWav(st) {
    clearInterval(st.timer)
    try { if (st.proc) st.proc.disconnect() } catch (e) {}
    try { if (st.src) st.src.disconnect() } catch (e) {}
    try { if (st.zero) st.zero.disconnect() } catch (e) {}
    stopTracks(st.stream)

    var rate = st.ctx ? st.ctx.sampleRate : 16000
    var u8 = window.TRWav.fromChunks(st.chunks, rate, 16000)
    try { if (st.ctx && st.ctx.close) st.ctx.close() } catch (e) {}
    st.chunks = []
    applyBlob(st, new Blob([u8], { type: 'audio/wav' }))
  }

  function stopTracks(stream) {
    try {
      stream.getTracks().forEach(function (t) { t.stop() })
    } catch (e) {}
  }

  function stopRec() {
    var st = state.rec
    if (!st) return
    if (st.kind === 'mr') {
      if (st.recorder && st.recorder.state !== 'inactive') st.recorder.stop()
      return
    }
    finishWav(st)
  }

  function isRecording(st) {
    if (!st) return false
    if (st.kind === 'mr') return !!(st.recorder && st.recorder.state === 'recording')
    return !!st.proc
  }

  function toggleRec() {
    var st = state.rec
    if (isRecording(st)) return stopRec()
    if (st && st.url) {
      URL.revokeObjectURL(st.url)
      state.rec = null
    }
    startRec()
  }

  function sendRec() {
    var st = state.rec
    if (!st || !st.blob) return toast('先录一段')
    var btn = $('btn-send')
    btn.disabled = true
    btn.textContent = '正在发送…'

    api(VOICE, {
      method: 'POST',
      headers: {
        'Content-Type': st.blob.type || 'audio/webm',
        'X-Dur-Sec': String(Math.round(st.durSec || 0))
      },
      body: st.blob
    }).then(function () {
      if (st.url) URL.revokeObjectURL(st.url)
      state.rec = null
      $('timer').hidden = false
      $('timer').textContent = '00:00'
      $('timer-note').hidden = true
      $('btn-rec').className = 'record'
      $('btn-rec').textContent = '按下开始录音'
      $('btn-send').disabled = true
      $('btn-preview').hidden = true
      toast('已送达', true)
      show('list')
      loadList()
    }).catch(function (e) {
      toast(e.message)
    }).then(function () {
      btn.disabled = false
      btn.textContent = '发送'
    })
  }

  // ---------------------------------------------------------------- ③ 列表
  function loadList() {
    var ul = $('items')
    ul.innerHTML = '<li class="empty">正在读取…</li>'
    api(LIST).then(function (j) {
      var items = (j && j.items) || []
      if (!items.length) {
        ul.innerHTML = '<li class="empty">还没有发过留言</li>'
        return
      }
      ul.innerHTML = ''
      items.forEach(function (it) {
        var li = document.createElement('li')

        var r1 = document.createElement('div')
        r1.className = 'row1'
        var who = document.createElement('span')
        who.className = 'who'
        who.textContent = it.fromLabel || '家人'
        var tm = document.createElement('span')
        tm.className = 'when'
        tm.textContent = when(it.createdAt)
        r1.appendChild(who)
        r1.appendChild(tm)

        var r2 = document.createElement('div')
        r2.className = 'row2'
        var meta = document.createElement('span')
        meta.className = 'meta'
        // 状态：排队中 → 已发出（已排进节目单，**不等于老人听了**）→ 已过期 / 没能送出
        var STATUS_TEXT = { queued: '排队中', aired: '已发出', expired: '已过期', dropped: '没能送出' }
        meta.textContent = mmss(it.durSec) + ' · ' + (STATUS_TEXT[it.status] || '已送达')
        // 没转成 mp3 的（比如 amr 碰上没装 ffmpeg 的服务器）必须标出来，
        // 否则子女以为送到了，老人那头点开没声音
        if (it.needsTranscode) meta.textContent += ' · 稍后可听'
        var play = document.createElement('button')
        play.className = 'play'
        play.textContent = '听一遍'
        play.onclick = function () { playVoice(it, play) }

        // 删除做两步确认：第一下变成「确认删除?」，3 秒内再点才真删。
        // 不用 window.confirm —— 微信 webview 里弹窗样式难控，而且容易被误关。
        var del = document.createElement('button')
        del.className = 'play'
        del.style.background = 'transparent'
        del.style.color = '#a99a83'
        del.textContent = '删除'
        del.onclick = function () {
          if (del.getAttribute('data-armed') !== '1') {
            del.setAttribute('data-armed', '1')
            del.textContent = '确认删除?'
            setTimeout(function () {
              if (del.getAttribute('data-armed') === '1') {
                del.setAttribute('data-armed', '0')
                del.textContent = '删除'
              }
            }, 3000)
            return
          }
          del.disabled = true
          del.textContent = '删除中…'
          api(VOICE + '/' + it.id + '/delete', { method: 'POST' })
            .then(function () {
              toast('已删除', true)
              loadList()
            })
            .catch(function (e) {
              toast(e.message)
              del.disabled = false
              del.setAttribute('data-armed', '0')
              del.textContent = '删除'
            })
        }

        r2.appendChild(meta)
        r2.appendChild(play)
        r2.appendChild(del)

        li.appendChild(r1)
        li.appendChild(r2)
        ul.appendChild(li)
      })
    }).catch(function (e) {
      ul.innerHTML = ''
      var li = document.createElement('li')
      li.className = 'empty'
      li.textContent = e.message
      ul.appendChild(li)
    })
  }

  /**
   * 试听。<audio> 发不了自定义请求头，所以令牌走查询串 —— 
   * 这是 family_api 里 auth() 同时接受 ?t= 的原因。
   */
  function playVoice(it, btn) {
    if (state.playingAudio) {
      try { state.playingAudio.pause() } catch (e) {}
      state.playingAudio = null
    }
    var src = it.url || ('/voice/' + it.id)
    var sep = src.indexOf('?') >= 0 ? '&' : '?'
    var a = new Audio(src + sep + 't=' + encodeURIComponent(state.token))
    state.playingAudio = a
    btn.textContent = '播放中'
    a.onended = a.onerror = function () { btn.textContent = '听一遍' }
    a.play().catch(function () { toast('放不出来，换台设备试试'); btn.textContent = '听一遍' })
  }

  // ---------------------------------------------------------------- 启动
  function init() {
    var m = /[?&]code=(\d{6})/.exec(location.search)
    if (m) $('code').value = m[1]

    $('btn-join').onclick = doJoin
    $('roles').onclick = function (e) {
      var b = e.target
      if (b && b.getAttribute && b.getAttribute('data-role')) pickRole(b.getAttribute('data-role'))
    }
    $('code').oninput = function () {
      this.value = this.value.replace(/\D/g, '').slice(0, 6)
      if (this.value.length === 6 && !state.role) $('roles').querySelector('button').focus()
    }
    $('btn-rec').onclick = toggleRec

    // 选文件入口**无条件绑定、永远可见**。
    // 之前写成「只有 canRecordInline() 为 false 才显示」，结果探测一判错
    // （部分浏览器对私有网段的 isSecureContext 判定不一致），用户在手机上就找不到上传入口。
    // 探测只用来决定「录音键显不显示」，不能用来决定「上传入口给不给」。
    var isMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent)
    var inline = canRecordInline()
    $('btn-rec').hidden = !inline
    $('btn-file').onclick = function () { $('file').click() }
    $('file').onchange = function () {
      var f = this.files && this.files[0]
      if (!f) return
      if (f.size > 5 * 1024 * 1024) {
        toast('这段太长了，换短一点的')
        this.value = ''
        return
      }
      usePickedFile(f)
      this.value = ''
    }
    if (inline) {
      $('btn-file').textContent = '或者选一段录音'
    } else {
      $('fallback-hint').hidden = false
      if (isMobile) {
        $('fallback-hint').textContent = '这里不能直接录音。用手机录音机录一段，保存好，再从下面选进来。'
        $('btn-file').textContent = '用手机录音机录一段'
      } else {
        $('fallback-hint').textContent = '这里不能直接录音。可以选一个电脑里的录音文件。'
        $('btn-file').textContent = '选一个录音文件'
      }
    }
    $('btn-send').onclick = sendRec
    $('btn-preview').onclick = previewRec
    $('btn-goto-list').onclick = function () { show('list'); loadList() }
    $('btn-goto-record').onclick = function () { show('record') }
    $('btn-back').onclick = goBack

    // 系统返回键 / 手势返回：先在我们自己的页面间回退，退到根屏才交还给浏览器
    window.addEventListener('popstate', function (e) {
      var v = (e.state && e.state.v) || ROOT_VIEW
      render(v)
      if (v === 'list') loadList()
    })

    // 首屏用 replaceState：否则一进页面按返回就直接退出网站
    var first = 'bind'
    if (state.token) {
      if ($('code').value) {
        // 带了新码进来 = 要覆盖旧绑定，从绑定页重新开始
        state.token = ''
        state.role = ''
        localStorage.removeItem(TOKEN_KEY)
        localStorage.removeItem(ROLE_KEY)
      } else if (location.hash === '#list') {
        first = 'list'
      } else {
        first = 'record'
      }
    }
    reset(first)
    if (first === 'list') loadList()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
