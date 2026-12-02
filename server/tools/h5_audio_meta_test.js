#!/usr/bin/env node
/**
 * h5/audio-meta.js 离线测试
 * --------------------------
 * 这个解析器决定「选了 amr 之后页面上显示 00:07 还是 --:--」。
 * 它错了不会崩：只会显示错的时长，或者退回 --:-- —— 所以按帧逐条钉死。
 *
 * 用法：node tools/h5_audio_meta_test.js
 */

const meta = require('../h5/audio-meta.js')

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
function near(a, b, tol, name) {
  ok(Math.abs(a - b) <= tol, name, 'expected ≈' + b + ', got ' + a)
}

/** 拼一个 AMR-NB / WB 文件：header + n 帧（指定 Frame Type） */
function makeAmr(hdr, ft, n, truncateBytes) {
  const sizesNB = [12, 13, 15, 17, 19, 20, 26, 31, 5, 0, 0, 0, 0, 0, 0, 1]
  const sizesWB = [17, 23, 32, 36, 40, 46, 50, 58, 60, 61, 0, 0, 0, 0, 6, 1]
  const sizes = hdr.indexOf('WB') >= 0 ? sizesWB : sizesNB
  const parts = [Buffer.from(hdr, 'latin1')]
  for (let i = 0; i < n; i++) {
    const toa = Buffer.from([(ft << 3) & 0x7f])
    parts.push(toa)
    parts.push(Buffer.alloc(sizes[ft], 0x11))
  }
  let buf = Buffer.concat(parts)
  if (truncateBytes) buf = buf.slice(0, buf.length - truncateBytes)
  return buf
}

console.log('\n[A] AMR-NB')
{
  // FT=7（12.2kbps，31 字节净荷）：100 帧 = 2.00 秒
  const f100 = makeAmr('#!AMR\n', 7, 100)
  near(meta.amrDuration(f100), 2.0, 1e-9, '100 帧 FT=7 → 2.00 秒')

  const f1 = makeAmr('#!AMR\n', 7, 1)
  near(meta.amrDuration(f1), 0.02, 1e-9, '1 帧 → 0.02 秒')

  const f350 = makeAmr('#!AMR\n', 7, 350)
  near(meta.amrDuration(f350), 7.0, 1e-9, '350 帧 → 7.00 秒（7 秒录音）')

  // 不同帧型混合：FT=5(20字节) 和 FT=7(31字节) 各 10 帧 = 20 帧 = 0.4 秒
  const mixed = Buffer.concat([
    Buffer.from('#!AMR\n', 'latin1'),
    makeAmr('#!AMR\n', 5, 10).slice(6),
    makeAmr('#!AMR\n', 7, 10).slice(6)
  ])
  near(meta.amrDuration(mixed), 0.4, 1e-9, '混合帧型按帧数累计（不按字节猜）')
}

console.log('\n[B] AMR-WB 与头部变体')
{
  const wb = makeAmr('#!AMR-WB\n', 8, 50)   // FT=8 = 60 字节
  near(meta.amrDuration(wb), 1.0, 1e-9, 'AMR-WB 50 帧 → 1.00 秒')

  const noNewline = makeAmr('#!AMR\n', 7, 25)
  near(meta.amrDuration(noNewline), 0.5, 1e-9, '标准带换行头正常')

  const wbNoLf = makeAmr('#!AMR-WB', 8, 25)  // 8 字节头
  near(meta.amrDuration(wbNoLf), 0.5, 1e-9, 'AMR-WB 缺换行的头也能认')
}

console.log('\n[C] 坏数据与边界')
{
  eq(meta.amrDuration(Buffer.from('not an amr file at all')), 0, '不是 amr → 0')
  eq(meta.amrDuration(Buffer.alloc(0)), 0, '空 buffer → 0')
  eq(meta.amrDuration(null), 0, 'null → 0')
  eq(meta.amrDuration(Buffer.from('#!AMR\n')), 0, '只有魔数没有帧 → 0')

  // 截断最后一帧：99 帧 + 半个帧 → 只算 99 帧
  const truncated = makeAmr('#!AMR\n', 7, 100, 10)
  near(meta.amrDuration(truncated), 99 * 0.02, 1e-9, '截断的最后一帧不计入（宁可少算）')

  // 保留帧型（FT=9，表里是 0）→ 从这里停
  const reserved = Buffer.concat([
    Buffer.from('#!AMR\n', 'latin1'),
    Buffer.from([(7 << 3)]), Buffer.alloc(31, 0x11),
    Buffer.from([(9 << 3)]), Buffer.alloc(10, 0x11)
  ])
  near(meta.amrDuration(reserved), 0.02, 1e-9, '遇到保留帧型就停（不会算出离谱时长）')
}

console.log('\n[D] WAV')
{
  function makeWav(seconds, rate, ch, bits) {
    const n = Math.round(rate * seconds) * ch * (bits / 8)
    const buf = Buffer.alloc(44 + n)
    buf.write('RIFF', 0, 'latin1')
    buf.writeUInt32LE(36 + n, 4)
    buf.write('WAVE', 8, 'latin1')
    buf.write('fmt ', 12, 'latin1')
    buf.writeUInt32LE(16, 16)
    buf.writeUInt16LE(1, 20)
    buf.writeUInt16LE(ch, 22)
    buf.writeUInt32LE(rate, 24)
    buf.writeUInt32LE(rate * ch * (bits / 8), 28)
    buf.writeUInt16LE(ch * (bits / 8), 32)
    buf.writeUInt16LE(bits, 34)
    buf.write('data', 36, 'latin1')
    buf.writeUInt32LE(n, 40)
    return buf
  }
  near(meta.wavDuration(makeWav(3, 16000, 1, 16)), 3, 1e-6, '3 秒 16k 单声道 wav → 3.00')
  near(meta.wavDuration(makeWav(5, 48000, 2, 16)), 5, 1e-6, '5 秒 48k 立体声 wav → 5.00')

  // ffmpeg 导出的 wav 常在 fmt 和 data 之间插一个 LIST（编码器信息）块，
  // 这时 data 不在偏移 36，必须按块遍历才找得到
  function makeWavWithList(seconds) {
    const plain = makeWav(seconds, 16000, 1, 16)
    const fmtChunk = plain.slice(12, 36)          // 'fmt ' + 16 字节
    const dataChunk = plain.slice(36)             // 'data' + 数据
    const listPayload = Buffer.from('INFOISFT\x05\x00\x00\x00Lavf\x00', 'latin1')
    // 块长度是奇数时要补 1 个填充字节（WAV/RIFF 规范），否则后面的块会错位
    const pad = listPayload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0)
    const listChunk = Buffer.concat([
      Buffer.from('LIST', 'latin1'),
      Buffer.alloc(4),                          // size 占位
      listPayload,
      pad
    ])
    listChunk.writeUInt32LE(listPayload.length, 4)
    const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), fmtChunk, listChunk, dataChunk])
    const out = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), body])
    out.writeUInt32LE(out.length - 8, 4)
    return out
  }
  near(meta.wavDuration(makeWavWithList(4)), 4, 1e-6, '中间夹 LIST 块的 wav 也能算（ffmpeg 常见）')

  eq(meta.wavDuration(Buffer.alloc(10)), 0, '太短 → 0')
  eq(meta.wavDuration(Buffer.from('RIFFxxxxWAVE')), 0, '头不完整 → 0')
}

console.log('\n[E] 统一入口')
{
  const amr = makeAmr('#!AMR\n', 7, 150)
  near(meta.durationOf(amr), 3.0, 1e-9, 'durationOf(amr) → 3.00 秒')
  near(meta.durationOf(new Uint8Array(amr)), 3.0, 1e-9, 'Uint8Array 也行')
  eq(meta.durationOf(Buffer.from('???')), 0, '不认识的格式 → 0（调用方应隐藏计时器）')
}

console.log('\n' + '-'.repeat(60))
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项 / 通过 ' + pass + ' 项')
  fails.forEach(f => console.log('  · ' + f))
  process.exit(1)
}
console.log('全部通过：' + pass + ' 项')
