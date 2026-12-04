#!/usr/bin/env node
/**
 * 极简 PNG 编码器（纯 Node，零依赖）
 * =================================
 * 只做一件事：把一个 0/1 矩阵（二维码）写成黑白 PNG。
 *
 * 为什么自己写：引 `pngjs` / `canvas` 就违反「零依赖是资产」，
 * 而 Node 内置的 zlib 已经够用 —— PNG 主体就是「zlib 压缩过的扫描行」。
 *
 * PNG 结构（本文件只用到这些）：
 *   签名 89 50 4E 47 0D 0A 1A 0A
 *   IHDR  宽 高 位深8 颜色类型0(灰度) 压缩0 过滤0 隔行0
 *   IDAT  zlib( 每行: 过滤字节0 + 该行像素 )
 *   IEND
 */

const zlib = require('zlib')

let CRC_TABLE = null
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[n] = c
  }
  CRC_TABLE = t
  return t
}

function crc32(buf) {
  const t = crcTable()
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'latin1')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

/**
 * 把 0/1 矩阵编码成 PNG。
 * @param {number[][]} modules  modules[row][col]，1 = 黑
 * @param {{scale?:number, margin?:number}} opts  scale=每格几像素，margin=四周留白（格）
 * @returns {Buffer}
 */
function fromModules(modules, opts) {
  const o = opts || {}
  const n = modules.length
  const scale = Math.max(1, Math.floor(o.scale || 4))
  const margin = Number.isInteger(o.margin) ? Math.max(0, o.margin) : 4 // 二维码规范要求 ≥4 格留白

  const dim = (n + margin * 2) * scale
  const bytesPerRow = 1 + dim // 1 字节过滤标记 + 每像素 1 字节灰度
  const raw = Buffer.alloc(bytesPerRow * dim, 0xff) // 先全白

  for (let r = 0; r < dim; r++) {
    raw[r * bytesPerRow] = 0 // 过滤类型 0（None）
  }

  for (let mr = 0; mr < n; mr++) {
    for (let mc = 0; mc < n; mc++) {
      if (!modules[mr][mc]) continue // 白就不写，保留底色
      const y0 = (mr + margin) * scale
      const x0 = (mc + margin) * scale
      for (let dy = 0; dy < scale; dy++) {
        const rowStart = (y0 + dy) * bytesPerRow + 1
        for (let dx = 0; dx < scale; dx++) raw[rowStart + x0 + dx] = 0x00
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(dim, 0)
  ihdr.writeUInt32BE(dim, 4)
  ihdr[8] = 8   // 位深
  ihdr[9] = 0   // 颜色类型：灰度
  ihdr[10] = 0  // 压缩方式
  ihdr[11] = 0  // 过滤方式
  ihdr[12] = 0  // 不隔行

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/** 读回自己写的 PNG 头，用于测试（宽、高、位深、颜色类型） */
function readHeader(png) {
  if (!png || png.length < 33) return null
  const sigOk = png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47
  if (!sigOk) return null
  const type = png.slice(12, 16).toString('latin1')
  if (type !== 'IHDR') return null
  return {
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    bitDepth: png[24],
    colorType: png[25],
    length: png.length
  }
}

module.exports = { fromModules, crc32, readHeader }
