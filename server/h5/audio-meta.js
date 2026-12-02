/**
 * 音频时长探测（浏览器 + Node 双用，零依赖）
 * ==========================================
 * 问题：浏览器**解不开 amr**，所以 `<audio>` 拿不到 duration，
 * 页面只能显示 `--:--`，看起来像坏了。
 *
 * 但 amr 根本不需要解码就能算时长 —— 它的结构是死的：
 *
 *   "#!AMR\n"           ← 6 字节魔数（AMR-NB）
 *   或 "#!AMR-WB\n"     ← 9 字节（AMR-WB）
 *   然后每帧 = 1 字节帧头 + N 字节数据，**每帧固定 20 毫秒**
 *   帧头高 4 位（bit3..6）是 Frame Type，查表就知道这一帧多长
 *
 * 所以：时长 = 帧数 × 20ms。纯数字节，不需要解码器。
 *
 * WAV 顺手也支持（44 字节头里本来就有采样率和数据长度）。
 *
 * UMD 写法：浏览器挂 window.TRMedia，Node 里能 require，这样这个解析器
 * 本身就能被离线单测覆盖（见 tools/h5_audio_meta_test.js）。
 */

;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.TRMedia = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  var AMR_FRAME_SEC = 0.02

  // 3GPP TS 26.101：AMR-NB 各 Frame Type 的净荷字节数（不含 1 字节帧头）
  // 9–14 是保留位，15 是 "no data"
  var AMR_NB_SIZE = [12, 13, 15, 17, 19, 20, 26, 31, 5, 0, 0, 0, 0, 0, 0, 1]
  // TS 26.201：AMR-WB
  var AMR_WB_SIZE = [17, 23, 32, 36, 40, 46, 50, 58, 60, 61, 0, 0, 0, 0, 6, 1]

  function startsWith(bytes, str) {
    if (!bytes || bytes.length < str.length) return false
    for (var i = 0; i < str.length; i++) {
      if (bytes[i] !== str.charCodeAt(i)) return false
    }
    return true
  }

  function ascii(bytes, at, len) {
    var s = ''
    for (var i = 0; i < len && at + i < bytes.length; i++) s += String.fromCharCode(bytes[at + i])
    return s
  }

  /**
   * 数 AMR 帧。返回秒数；不是 AMR / 结构坏了就返回 0。
   * 截断的最后一帧不计入（宁可少算 20ms，也不虚报）。
   */
  function amrDuration(bytes) {
    var headerLen = 0
    var sizes = null
    if (startsWith(bytes, '#!AMR-WB\n')) {
      headerLen = 9
      sizes = AMR_WB_SIZE
    } else if (startsWith(bytes, '#!AMR\n')) {
      headerLen = 6
      sizes = AMR_NB_SIZE
    } else if (startsWith(bytes, '#!AMR-WB')) {
      // 有些机型只写 8 字节（没换行）—— 尽力识别
      headerLen = 8
      sizes = AMR_WB_SIZE
    } else if (startsWith(bytes, '#!AMR')) {
      headerLen = 5
      sizes = AMR_NB_SIZE
    } else {
      return 0
    }

    var i = headerLen
    var frames = 0
    while (i < bytes.length) {
      var ft = (bytes[i] >> 3) & 0x0f
      var payload = sizes[ft]
      if (!payload) break            // 保留帧型：后面再接不上，停在这里
      var next = i + 1 + payload
      if (next > bytes.length) break // 截断，这一帧不算
      i = next
      frames++
      if (frames > 200000) break     // 保险丝：4 小时，防畸形文件死循环
    }
    return frames * AMR_FRAME_SEC
  }

  /**
   * WAV：遍历 RIFF 块找 fmt / data。
   * 不能假设头固定 44 字节 —— ffmpeg 导出的 wav 常在中间插 LIST（编码器信息）块，
   * 那样 data 就不在偏移 36 了。按块走才稳。
   */
  function wavDuration(bytes) {
    if (!bytes || bytes.length < 44) return 0
    if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') return 0

    var rate = 0
    var ch = 0
    var bits = 0
    var dataLen = 0
    var i = 12

    while (i + 8 <= bytes.length) {
      var id = ascii(bytes, i, 4)
      var size = (bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24))
      if (size < 0) break

      if (id === 'fmt ') {
        // fmt 数据从 i+8 开始：channels@2, sampleRate@4, bitsPerSample@14
        ch = bytes[i + 10] | (bytes[i + 11] << 8)
        rate = bytes[i + 12] | (bytes[i + 13] << 8) | (bytes[i + 14] << 16) | (bytes[i + 15] << 24)
        bits = bytes[i + 22] | (bytes[i + 23] << 8)
      } else if (id === 'data') {
        dataLen = size
        // 有些写入器把 data 长度写成 0（流式），用文件剩余长度兜底
        if (dataLen <= 0 || i + 8 + dataLen > bytes.length) {
          dataLen = bytes.length - (i + 8)
        }
        break
      }
      i += 8 + size + (size & 1) // 块按偶数字节对齐
    }

    if (!rate || !ch || !bits || dataLen <= 0) return 0
    return dataLen / (rate * ch * (bits / 8))
  }

  /**
   * 统一入口：给 Uint8Array / ArrayBuffer，返回秒数（读不出返回 0）。
   * 读不出时调用方应**隐藏计时器**，而不是显示 `--:--`。
   */
  function durationOf(buf) {
    var bytes = buf
    if (buf && buf.buffer && typeof buf.byteLength === 'number' && !buf.length) {
      bytes = new Uint8Array(buf.buffer)
    } else if (buf instanceof ArrayBuffer) {
      bytes = new Uint8Array(buf)
    }
    if (!bytes || !bytes.length) return 0

    var d = wavDuration(bytes)
    if (d > 0) return d
    d = amrDuration(bytes)
    if (d > 0) return d
    return 0
  }

  return {
    AMR_FRAME_SEC: AMR_FRAME_SEC,
    amrDuration: amrDuration,
    wavDuration: wavDuration,
    durationOf: durationOf
  }
})
