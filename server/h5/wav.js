/**
 * WAV 编码器（浏览器 + Node 双用，零依赖）
 * ======================================
 * 为什么要有这个文件：
 *
 *   浏览器**不给 mp3 编码器**（MediaRecorder 只吐 webm/ogg/mp4），
 *   而老人端小程序的播放器只认 mp3 / aac / m4a / wav —— 不认 webm。
 *   于是「子女用安卓录的留言，老人端播不出声」。
 *
 *   三条路里：
 *     · 服务端转码 → 要 ffmpeg，本机现在没有（要先装）
 *     · 引 mp3 编码库 → 违反「零依赖是资产」
 *     · **前端自己录 WAV** → 不用编码器：WAV 就是裸 PCM 加一个 44 字节头
 *
 *   所以选第三条：浏览器用 WebAudio 取 PCM，这里拼成标准 WAV，
 *   小程序播放器认 wav，格式问题当场消失。
 *
 * 代价只有一个：体积。16kHz / 单声道 / 16bit = 32KB/秒，60 秒约 1.9MB，
 * 仍在服务端 5MB 的上限内。
 *
 * 这个文件用 UMD 写法：浏览器里挂到 window.TRWav，Node 里能被 require，
 * 这样这个编码器本身就能被离线单测覆盖（见 tools/h5_wav_test.js）。
 */

;(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory()
  } else {
    root.TRWav = factory()
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict'

  var HEADER_BYTES = 44

  function writeString(view, offset, str) {
    for (var i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i))
  }

  /**
   * 降采样。AudioContext 常见是 44.1k / 48k，我们要 16k。
   * 用「区间平均」而不是「隔点取样」：后者对语音会引入明显的高频混叠，
   * 听着像"沙沙"的底噪，而这段音频是要放给老人听的。
   */
  function downsample(input, fromRate, toRate) {
    if (!input || !input.length) return new Float32Array(0)
    if (!fromRate || !toRate || toRate >= fromRate) return input
    var ratio = fromRate / toRate
    var outLen = Math.max(1, Math.floor(input.length / ratio))
    var out = new Float32Array(outLen)
    for (var i = 0; i < outLen; i++) {
      var start = Math.floor(i * ratio)
      var end = Math.min(input.length, Math.floor((i + 1) * ratio))
      var sum = 0
      var n = 0
      for (var j = start; j < end; j++) {
        sum += input[j]
        n++
      }
      out[i] = n ? sum / n : 0
    }
    return out
  }

  /** 把多段 Float32 拼成一段（ScriptProcessorNode 是按块回调的） */
  function merge(chunks) {
    var total = 0
    for (var i = 0; i < chunks.length; i++) total += chunks[i].length
    var out = new Float32Array(total)
    var at = 0
    for (var k = 0; k < chunks.length; k++) {
      out.set(chunks[k], at)
      at += chunks[k].length
    }
    return out
  }

  /**
   * 编码成标准 44 字节头的 WAV（PCM / 单声道 / 16bit）。
   * @param {Float32Array} samples 取值 -1..1
   * @param {number} sampleRate
   * @returns {Uint8Array}
   */
  function encode(samples, sampleRate) {
    var rate = Math.max(8000, Math.floor(sampleRate || 16000))
    var n = samples && samples.length ? samples.length : 0
    var bytes = HEADER_BYTES + n * 2
    var buf = new ArrayBuffer(bytes)
    var v = new DataView(buf)

    writeString(v, 0, 'RIFF')
    v.setUint32(4, bytes - 8, true)     // 除 'RIFF' 和本字段外的字节数
    writeString(v, 8, 'WAVE')

    writeString(v, 12, 'fmt ')
    v.setUint32(16, 16, true)           // fmt 块长度
    v.setUint16(20, 1, true)            // PCM
    v.setUint16(22, 1, true)            // 单声道
    v.setUint32(24, rate, true)
    v.setUint32(28, rate * 2, true)     // byteRate = rate * channels * bytesPerSample
    v.setUint16(32, 2, true)            // blockAlign = channels * bytesPerSample
    v.setUint16(34, 16, true)           // 位深

    writeString(v, 36, 'data')
    v.setUint32(40, n * 2, true)

    var o = HEADER_BYTES
    for (var i = 0; i < n; i++) {
      // 必须先夹到 -1..1：超范围的值转 Int16 会绕回成刺耳的爆音
      var s = samples[i]
      if (!(s === s)) s = 0            // NaN
      s = s > 1 ? 1 : (s < -1 ? -1 : s)
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true)
      o += 2
    }
    return new Uint8Array(buf)
  }

  /** 便捷入口：合并 → 降采样 → 编码 */
  function fromChunks(chunks, fromRate, toRate) {
    var merged = merge(chunks || [])
    return encode(downsample(merged, fromRate, toRate || 16000), toRate || 16000)
  }

  return {
    HEADER_BYTES: HEADER_BYTES,
    downsample: downsample,
    merge: merge,
    encode: encode,
    fromChunks: fromChunks
  }
})
