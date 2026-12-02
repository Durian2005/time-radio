#!/usr/bin/env node
/**
 * h5/wav.js 离线测试
 * -------------------
 * 这个编码器决定「子女录的留言能不能在老人端播出来」。它错了不会崩：
 * 文件会生成、能上传、列表里也有一条，只是老人端点了没声音——
 * 所以逐字节钉死头部字段，而不是"看着像 WAV"。
 *
 * 用法：node tools/h5_wav_test.js
 */

const wav = require('../h5/wav.js')

let pass = 0
const fails = []
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); return }
  fails.push(name + (extra ? '  → ' + extra : ''))
  console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''))
}
function eq(a, b, name) {
  ok(a === b, name, 'expected ' + JSON.stringify(b) + ', got ' + JSON.stringify(a))
}

function ascii(u8, at, len) {
  let s = ''
  for (let i = 0; i < len; i++) s += String.fromCharCode(u8[at + i])
  return s
}
function u32(u8, at) {
  return (u8[at]) | (u8[at + 1] << 8) | (u8[at + 2] << 16) | (u8[at + 3] << 24)
}
function u16(u8, at) {
  return (u8[at]) | (u8[at + 1] << 8)
}
function i16(u8, at) {
  const v = u16(u8, at)
  return v >= 0x8000 ? v - 0x10000 : v
}

console.log('\n[A] 头部字段（逐字节）')
{
  const sampleRate = 16000
  const n = 100
  const samples = new Float32Array(n)
  for (let i = 0; i < n; i++) samples[i] = Math.sin(i / 10) * 0.5

  const u8 = wav.encode(samples, sampleRate)
  eq(u8.length, 44 + n * 2, '总长度 = 44 + 样本数×2')
  eq(ascii(u8, 0, 4), 'RIFF', '0-3 是 RIFF')
  eq(u32(u8, 4), u8.length - 8, 'RIFF 长度字段 = 总长-8')
  eq(ascii(u8, 8, 4), 'WAVE', '8-11 是 WAVE')
  eq(ascii(u8, 12, 4), 'fmt ', '12-15 是 fmt ')
  eq(u32(u8, 16), 16, 'fmt 块长度 16')
  eq(u16(u8, 20), 1, '格式 = PCM(1)')
  eq(u16(u8, 22), 1, '声道数 = 1（单声道）')
  eq(u32(u8, 24), sampleRate, '采样率写入正确')
  eq(u32(u8, 28), sampleRate * 2, 'byteRate = 采样率 × 2')
  eq(u16(u8, 32), 2, 'blockAlign = 2')
  eq(u16(u8, 34), 16, '位深 = 16')
  eq(ascii(u8, 36, 4), 'data', '36-39 是 data')
  eq(u32(u8, 40), n * 2, 'data 长度 = 样本数×2')
}

console.log('\n[B] 采样值换算')
{
  const s = new Float32Array([0, 1, -1, 0.5, -0.5, 0])
  const u8 = wav.encode(s, 16000)
  eq(i16(u8, 44), 0, '0 → 0')
  eq(i16(u8, 46), 32767, '1 → 32767')
  eq(i16(u8, 48), -32768, '-1 → -32768')
  eq(i16(u8, 50), 16383, '0.5 → 16383')
  eq(i16(u8, 52), -16384, '-0.5 → -16384')
  eq(i16(u8, 54), 0, '0 → 0（末尾）')

  const over = wav.encode(new Float32Array([2, -2]), 16000)
  eq(i16(over, 44), 32767, '超上限被夹到 32767（否则会爆音）')
  eq(i16(over, 46), -32768, '超下限被夹到 -32768')

  const nan = wav.encode(new Float32Array([NaN, 0]), 16000)
  eq(i16(nan, 44), 0, 'NaN 变成 0，不是噪声')
}

console.log('\n[C] 降采样')
{
  const from = 48000
  const to = 16000
  const n = 48000  // 1 秒
  const src = new Float32Array(n)
  for (let i = 0; i < n; i++) src[i] = 0.3

  const out = wav.downsample(src, from, to)
  eq(out.length, 16000, '48k 1 秒 → 16k 16000 个样本')
  ok(Math.abs(out[100] - 0.3) < 0.001, '直流电平在降采样后保持不变（区间平均）')

  const same = wav.downsample(src, 16000, 16000)
  eq(same.length, n, '目标采样率不低于源时原样返回')

  eq(wav.downsample(new Float32Array(0), 48000, 16000).length, 0, '空输入返回空')
  eq(wav.downsample(null, 48000, 16000).length, 0, 'null 输入不抛错')
}

console.log('\n[D] 分块合并与便捷入口')
{
  const c1 = new Float32Array([0.1, 0.2])
  const c2 = new Float32Array([0.3])
  const m = wav.merge([c1, c2])
  eq(m.length, 3, '合并后长度是各块之和')
  ok(Math.abs(m[2] - 0.3) < 1e-6, '顺序正确')

  const u8 = wav.fromChunks([new Float32Array(48000).fill(0.25)], 48000, 16000)
  eq(u32(u8, 24), 16000, 'fromChunks 写出 16k 采样率')
  eq(u32(u8, 40), 32000, 'fromChunks 降采样后 data 长度 = 16000×2')
  eq(ascii(u8, 0, 4), 'RIFF', 'fromChunks 产出合法 WAV')

  // 体积：60 秒 16k 单声道，必须在服务端 5MB 上限内
  const sixty = wav.encode(new Float32Array(16000 * 60), 16000)
  eq(sixty.length, 44 + 16000 * 60 * 2, '60 秒文件长度正确')
  ok(sixty.length < 5 * 1024 * 1024, '60 秒约 ' + Math.round(sixty.length / 1024) + 'KB，在 5MB 上限内')
}

console.log('\n[E] 边界')
{
  const empty = wav.encode(new Float32Array(0), 16000)
  eq(empty.length, 44, '空音频也产出合法的 44 字节头')
  eq(u32(empty, 40), 0, 'data 长度为 0')
  eq(ascii(empty, 0, 4), 'RIFF', '空音频头仍然合法')

  const noArgs = wav.encode(null, undefined)
  eq(noArgs.length, 44, 'null 样本 + 无采样率也不抛错')
  eq(u32(noArgs, 24), 16000, '缺省采样率兜底 16000')
}

console.log('\n' + '-'.repeat(60))
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项 / 通过 ' + pass + ' 项')
  fails.forEach(f => console.log('  · ' + f))
  process.exit(1)
}
console.log('全部通过：' + pass + ' 项')
