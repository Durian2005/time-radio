#!/usr/bin/env node
/**
 * QR 码编码器（纯 Node，零依赖）
 * =============================
 * 为什么自己写：`AGENTS.md` 只允许 mysql2 / ioredis 两个依赖，
 * 引个 qrcode 库就算违反「零依赖是资产」；而在小程序里画二维码又要占主包体积
 * （主包已 138KB）。所以编码放在服务端，小程序只 `<image>` 一张 PNG。
 *
 * 范围（够用就好，不过度实现）：
 *   · 字节模式（byte mode），UTF-8 —— 二维码内容是 URL，就是 ASCII
 *   · 纠错等级 M（15%，户外/打印都够）
 *   · 版本 1–9（容量 14–180 字节；v9 的 180 字节远超一条 URL）
 *   · 8 种掩码全试，按标准罚分选最优
 *   · 版本 ≥7 才写版本信息块
 *
 * 正确性靠两件事兜：一是 Reed-Solomon 用规范里的公开例子做已知答案测试
 * （"HELLO WORLD" v1-M 的数据码字 → 纠错码字），二是真机扫码（见 tools/qr_test.js 的说明）。
 */

const ECC_M = 'M'

// 版本 1–9，纠错等级 M：(总码字数, 每块纠错码字, 块结构 [数据码字, 块数]*)
const VERSIONS = {
  1: { total: 26, ec: 10, blocks: [[16, 1]] },
  2: { total: 44, ec: 16, blocks: [[28, 1]] },
  3: { total: 70, ec: 26, blocks: [[44, 1]] },
  4: { total: 100, ec: 18, blocks: [[32, 2]] },
  5: { total: 134, ec: 24, blocks: [[43, 2]] },
  6: { total: 172, ec: 16, blocks: [[27, 4]] },
  7: { total: 196, ec: 18, blocks: [[31, 4]] },
  8: { total: 242, ec: 22, blocks: [[38, 2], [39, 2]] },
  9: { total: 292, ec: 22, blocks: [[36, 3], [37, 2]] }
}

// 对齐图形中心坐标（版本 1 没有）
const ALIGN = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46]
}

// 版本信息（18 位，BCH(18,6)），版本 ≥7 才有
const VERSION_BITS = { 7: 0x07c94, 8: 0x085bc, 9: 0x09a99 }

// 纠错等级 M 在格式信息里的 2 位编码
const ECC_BITS = { L: 1, M: 0, Q: 3, H: 2 }

// ---------------------------------------------------------------------------
// GF(256)：二维码用的生成多项式，本原多项式 0x11D
// ---------------------------------------------------------------------------
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
;(function initGF() {
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
})()

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

/** 生成多项式 (x - a^0)(x - a^1)...(x - a^{degree-1}) */
function rsGenerator(degree) {
  let poly = [1]
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

/** 计算纠错码字：数据码字 ÷ 生成多项式 的余式 */
function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen)
  const rem = new Array(ecLen).fill(0)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.shift()
    rem.push(0)
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor)
    }
  }
  return rem
}

// ---------------------------------------------------------------------------
// 位流
// ---------------------------------------------------------------------------
function BitBuffer() {
  this.bits = []
}
BitBuffer.prototype.put = function (value, len) {
  for (let i = len - 1; i >= 0; i--) this.bits.push((value >>> i) & 1)
}
BitBuffer.prototype.length = function () {
  return this.bits.length
}

function dataCapacityBits(version) {
  const v = VERSIONS[version]
  let cw = 0
  for (const [size, count] of v.blocks) cw += size * count
  return cw * 8
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 9; v++) {
    // 模式 4 位 + 字符计数 8 位 + 内容
    const need = 4 + 8 + byteLen * 8
    if (need <= dataCapacityBits(v)) return v
  }
  throw new Error('内容太长：' + byteLen + ' 字节（上限 180 字节）')
}

/** 生成数据码字（含填充），按块切好后返回每块的数据 */
function buildDataCodewords(text, version) {
  const bytes = Buffer.from(text, 'utf8')
  const bb = new BitBuffer()
  bb.put(0b0100, 4)                    // 字节模式
  bb.put(bytes.length, 8)              // 字符计数（版本 1–9 是 8 位）
  for (const b of bytes) bb.put(b, 8)

  const capacity = dataCapacityBits(version)
  // 终止符：最多 4 个 0
  const term = Math.min(4, capacity - bb.length())
  bb.put(0, term)
  // 补齐到整字节
  while (bb.length() % 8 !== 0) bb.bits.push(0)

  const codewords = []
  for (let i = 0; i < bb.length(); i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bb.bits[i + j]
    codewords.push(v)
  }
  // 填充码字 0xEC / 0x11 交替
  let pad = true
  while (codewords.length * 8 < capacity) {
    codewords.push(pad ? 0xec : 0x11)
    pad = !pad
  }
  return codewords
}

/** 按块切分、算纠错、交错排列 —— 顺序错了扫码就失败，所以单独可测 */
function interleaveBlocks(codewords, version) {
  const v = VERSIONS[version]
  const blocks = []
  let pos = 0
  for (const [size, count] of v.blocks) {
    for (let i = 0; i < count; i++) {
      const data = codewords.slice(pos, pos + size)
      pos += size
      blocks.push({ data: data, ec: rsEncode(data, v.ec) })
    }
  }

  const out = []
  const maxData = Math.max.apply(null, blocks.map(b => b.data.length))
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) out.push(b.data[i])
  }
  for (let i = 0; i < v.ec; i++) {
    for (const b of blocks) out.push(b.ec[i])
  }
  return out
}

// ---------------------------------------------------------------------------
// 矩阵
// ---------------------------------------------------------------------------
function makeMatrix(size) {
  const m = []
  for (let r = 0; r < size; r++) m.push(new Array(size).fill(0))
  return m
}

function makeFlags(size) {
  const m = []
  for (let r = 0; r < size; r++) m.push(new Array(size).fill(false))
  return m
}

function setFinder(mod, flag, size, top, left) {
  // 7x7 图形 + 1 格分隔符（画 9x9 区域）
  for (let dy = -1; dy <= 7; dy++) {
    for (let dx = -1; dx <= 7; dx++) {
      const y = top + dy
      const x = left + dx
      if (y < 0 || y >= size || x < 0 || x >= size) continue
      const inRing = (dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6)
      if (!inRing) {
        mod[y][x] = 0 // 分隔符：白
        flag[y][x] = true
        continue
      }
      const border = (dy === 0 || dy === 6 || dx === 0 || dx === 6)
      const core = (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4)
      mod[y][x] = (border || core) ? 1 : 0
      flag[y][x] = true
    }
  }
}

function drawFunctionPatterns(mod, flag, version) {
  const size = mod.length

  setFinder(mod, flag, size, 0, 0)
  setFinder(mod, flag, size, 0, size - 7)
  setFinder(mod, flag, size, size - 7, 0)

  // 时序图形：第 6 行 / 第 6 列，从第 8 格开始黑白交替
  for (let i = 8; i < size - 8; i++) {
    const v = (i % 2 === 0) ? 1 : 0
    mod[6][i] = v; flag[6][i] = true
    mod[i][6] = v; flag[i][6] = true
  }

  // 对齐图形
  const pos = ALIGN[version]
  for (const cy of pos) {
    for (const cx of pos) {
      // 与三个定位角重叠的跳过
      if ((cy <= 8 && cx <= 8) || (cy <= 8 && cx >= size - 9) || (cy >= size - 9 && cx <= 8)) continue
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const y = cy + dy
          const x = cx + dx
          const on = Math.max(Math.abs(dy), Math.abs(dx)) !== 1
          mod[y][x] = on ? 1 : 0
          flag[y][x] = true
        }
      }
    }
  }

  // 预留格式信息区（先占位，最后按掩码写入）
  for (let i = 0; i <= 8; i++) {
    if (!flag[8][i]) { flag[8][i] = true }
    if (!flag[i][8]) { flag[i][8] = true }
  }
  for (let i = 0; i < 8; i++) {
    flag[8][size - 1 - i] = true
    flag[size - 1 - i][8] = true
  }
  // 固定黑模块
  mod[size - 8][8] = 1
  flag[size - 8][8] = true

  // 版本信息区（版本 ≥7）
  if (version >= 7) {
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      flag[b][a] = true
      flag[a][b] = true
    }
  }
}

/** 掩码图案 */
function maskBit(mask, row, col) {
  switch (mask) {
    case 0: return (row + col) % 2 === 0
    case 1: return row % 2 === 0
    case 2: return col % 3 === 0
    case 3: return (row + col) % 3 === 0
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
  }
  return false
}

/** 把码字按之字形填进矩阵 */
function placeData(mod, flag, codewords, mask) {
  const size = mod.length
  let bitIndex = 0
  const total = codewords.length * 8
  let inc = -1
  let row = size - 1

  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col-- // 跳过时序列
    for (;;) {
      for (let c = 0; c < 2; c++) {
        const x = col - c
        if (flag[row][x]) continue
        let bit = 0
        if (bitIndex < total) {
          bit = (codewords[bitIndex >> 3] >>> (7 - (bitIndex & 7))) & 1
        }
        bitIndex++
        if (maskBit(mask, row, x)) bit ^= 1
        mod[row][x] = bit
      }
      row += inc
      if (row < 0 || row >= size) {
        row -= inc
        inc = -inc
        break
      }
    }
  }
}

/** 格式信息：15 位，BCH + 掩码 0x5412 */
function formatBits(mask, ecc) {
  const data = (ECC_BITS[ecc] << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  return ((data << 10) | rem) ^ 0x5412
}

function drawFormat(mod, mask, ecc) {
  const size = mod.length
  const bits = formatBits(mask, ecc)
  const bit = i => (bits >>> i) & 1

  // 第一份
  for (let i = 0; i <= 5; i++) mod[i][8] = bit(i)
  mod[7][8] = bit(6)
  mod[8][8] = bit(7)
  mod[8][7] = bit(8)
  for (let i = 9; i < 15; i++) mod[8][14 - i] = bit(i)

  // 第二份
  for (let i = 0; i < 8; i++) mod[8][size - 1 - i] = bit(i)
  for (let i = 8; i < 15; i++) mod[size - 15 + i][8] = bit(i)

  // 固定黑模块（写在最后，防止被覆盖）
  mod[size - 8][8] = 1
}

function drawVersion(mod, version) {
  if (version < 7) return
  const size = mod.length
  const bits = VERSION_BITS[version]
  for (let i = 0; i < 18; i++) {
    const b = (bits >>> i) & 1
    const a = size - 11 + (i % 3)
    const c = Math.floor(i / 3)
    mod[c][a] = b
    mod[a][c] = b
  }
}

/** 惩罚分：4 条规则，分数越低越好 */
function penalty(mod) {
  const size = mod.length
  let score = 0

  // 规则 1：同色连续 ≥5
  const runScore = line => {
    let s = 0
    let run = 1
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) {
        run++
      } else {
        if (run >= 5) s += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) s += 3 + (run - 5)
    return s
  }
  for (let r = 0; r < size; r++) score += runScore(mod[r])
  for (let c = 0; c < size; c++) {
    const col = []
    for (let r = 0; r < size; r++) col.push(mod[r][c])
    score += runScore(col)
  }

  // 规则 2：2x2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = mod[r][c]
      if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3
    }
  }

  // 规则 3：形如 10111010000 / 00001011101 的图案
  const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
  const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
  const matchAt = (line, i, pat) => {
    for (let k = 0; k < pat.length; k++) if (line[i + k] !== pat[k]) return false
    return true
  }
  for (let r = 0; r < size; r++) {
    for (let c = 0; c + 11 <= size; c++) {
      if (matchAt(mod[r], c, pat1) || matchAt(mod[r], c, pat2)) score += 40
    }
  }
  for (let c = 0; c < size; c++) {
    const col = []
    for (let r = 0; r < size; r++) col.push(mod[r][c])
    for (let r = 0; r + 11 <= size; r++) {
      if (matchAt(col, r, pat1) || matchAt(col, r, pat2)) score += 40
    }
  }

  // 规则 4：黑白比例偏离 50%
  let dark = 0
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += mod[r][c]
  const pct = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(pct - 50) / 5) * 10

  return score
}

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------
/**
 * 编码文本，返回 { version, size, modules }，modules[row][col] 为 0/1。
 */
function encode(text) {
  const bytes = Buffer.from(String(text), 'utf8')
  const version = pickVersion(bytes.length)
  const size = 17 + version * 4
  const dataCodewords = buildDataCodewords(text, version)
  const finalCodewords = interleaveBlocks(dataCodewords, version)

  const baseMod = makeMatrix(size)
  const baseFlag = makeFlags(size)
  drawFunctionPatterns(baseMod, baseFlag, version)

  let best = null
  for (let mask = 0; mask < 8; mask++) {
    const mod = baseMod.map(row => row.slice())
    const flag = baseFlag.map(row => row.slice())
    placeData(mod, flag, finalCodewords, mask)
    drawFormat(mod, mask, ECC_M)
    drawVersion(mod, version)
    const score = penalty(mod)
    if (!best || score < best.score) best = { score: score, mod: mod, mask: mask }
  }

  return { version: version, size: size, mask: best.mask, modules: best.mod }
}

module.exports = {
  encode,
  pickVersion,
  buildDataCodewords,
  interleaveBlocks,
  rsEncode,
  rsGenerator,
  formatBits,
  maskBit,
  penalty,
  ECC_M
}
