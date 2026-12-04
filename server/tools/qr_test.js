#!/usr/bin/env node
/**
 * src/qr.js + src/png.js 离线测试
 * -------------------------------
 * 二维码错了**不会报错**：它会生成一张很漂亮的、扫不出来的图。
 * 所以这里必须用"已知答案"和"结构不变量"两头夹住：
 *
 *   A. Reed-Solomon 用规范里的公开例子（"HELLO WORLD" v1-M）做已知答案
 *   B. 矩阵结构：三个定位图形、时序图形、固定黑模块、版本信息
 *   C. 格式信息：能解回 (纠错等级, 掩码)，即自洽
 *   D. 容量与版本选择：边界值
 *   E. PNG：签名、尺寸、位深、颜色类型
 *
 * 注意：**这个测试不能证明"手机扫得出来"**。扫得出来只能真机扫。
 * 所以 tools/ 里另有一个 --png 开关，可以把样例图导出给你自己扫。
 *
 * 用法：node tools/qr_test.js [--png <输出目录>]
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const qr = require('../src/qr.js')
const png = require('../src/png.js')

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

console.log('\n[A] Reed-Solomon 已知答案（规范公开例子）')
{
  // "HELLO WORLD" 版本1-纠错M 的数据码字（含填充）与对应纠错码字
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17]
  const expectEc = [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]
  const ec = qr.rsEncode(data, 10)
  eq(JSON.stringify(ec), JSON.stringify(expectEc), 'RS 纠错码字与公开例子一致')

  // 生成多项式首项恒为 1，长度 = 度数+1
  const g = qr.rsGenerator(10)
  eq(g.length, 11, '生成多项式长度 = 度数+1')
  eq(g[0], 1, '生成多项式首项为 1')
}

console.log('\n[B] 版本选择与容量')
{
  eq(qr.pickVersion(14), 1, '14 字节 → 版本 1（刚好装满）')
  eq(qr.pickVersion(15), 2, '15 字节 → 版本 2')
  eq(qr.pickVersion(42), 3, '42 字节 → 版本 3')
  eq(qr.pickVersion(1), 1, '1 字节 → 版本 1')

  // 典型场景：一条 H5 地址
  const url = 'http://10.20.118.176:7797/h5?code=482917'
  const v = qr.pickVersion(Buffer.byteLength(url))
  ok(v >= 2 && v <= 4, '40 字节的地址落在版本 2–4（实际 v' + v + '）')

  let threw = false
  try { qr.pickVersion(200) } catch (e) { threw = true }
  ok(threw, '超过 180 字节明确报错，不静默截断')
}

console.log('\n[C] 矩阵结构')
{
  const r = qr.encode('http://10.20.118.176:7797/h5?code=482917')
  const n = r.size
  eq(n, 17 + r.version * 4, '尺寸 = 17 + 4×版本')

  const m = r.modules
  ok(m.length === n && m[0].length === n, '矩阵是方的')

  // 三个定位图形：7x7，中心 3x3 为黑，外框为黑
  function finderOk(top, left) {
    for (let dy = 0; dy < 7; dy++) {
      for (let dx = 0; dx < 7; dx++) {
        const border = dy === 0 || dy === 6 || dx === 0 || dx === 6
        const core = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4
        const want = (border || core) ? 1 : 0
        if (m[top + dy][left + dx] !== want) return false
      }
    }
    return true
  }
  ok(finderOk(0, 0), '左上定位图形正确')
  ok(finderOk(0, n - 7), '右上定位图形正确')
  ok(finderOk(n - 7, 0), '左下定位图形正确')

  // 时序图形：第 6 行/列，从第 8 格起黑白交替
  let timingOk = true
  for (let i = 8; i < n - 8; i++) {
    const want = i % 2 === 0 ? 1 : 0
    if (m[6][i] !== want || m[i][6] !== want) timingOk = false
  }
  ok(timingOk, '时序图形黑白交替')

  // 固定黑模块
  eq(m[n - 8][8], 1, '固定黑模块为黑')

  // 全部格子都必须是 0/1（没有漏填的空洞）
  let filled = true
  for (let r2 = 0; r2 < n; r2++) {
    for (let c2 = 0; c2 < n; c2++) {
      const v2 = m[r2][c2]
      if (v2 !== 0 && v2 !== 1) filled = false
    }
  }
  ok(filled, '矩阵没有空洞（每个格子都是 0/1）')
}

console.log('\n[D] 格式信息自洽')
{
  // 用同一套公式反解：给定掩码，生成 15 位，再把数据位读回来
  for (let mask = 0; mask < 8; mask++) {
    const bits = qr.formatBits(mask, 'M')
    // 取高 5 位（格式数据的原始 5 位），与 0x5412 异或后应等于 (M<<3|mask)
    const decoded = ((bits ^ 0x5412) >>> 10) & 0x1f
    eq(decoded, mask, '掩码 ' + mask + ' 的格式位可解回')
  }
  // 规范要求：8 种掩码各有不同的格式位
  const set = new Set()
  for (let mask = 0; mask < 8; mask++) set.add(qr.formatBits(mask, 'M'))
  eq(set.size, 8, '8 种掩码的格式位互不相同')
}

console.log('\n[E] 编码确定性')
{
  const a = qr.encode('same text')
  const b = qr.encode('same text')
  eq(JSON.stringify(a.modules), JSON.stringify(b.modules), '同样输入产生同样矩阵（可复现）')

  const c = qr.encode('other text')
  ok(JSON.stringify(a.modules) !== JSON.stringify(c.modules), '不同输入产生不同矩阵')

  ok(a.mask >= 0 && a.mask <= 7, '掩码在 0–7 之间（实际 ' + a.mask + '）')
}

console.log('\n[F] PNG')
{
  const r = qr.encode('http://127.0.0.1:7797/h5?code=123456')
  const buf = png.fromModules(r.modules, { scale: 6, margin: 4 })
  const h = png.readHeader(buf)

  ok(!!h, 'PNG 头可读')
  if (h) {
    const dim = (r.size + 8) * 6
    eq(h.width, dim, '宽度 = (格数+留白×2)×scale')
    eq(h.height, dim, '高度与宽度一致')
    eq(h.bitDepth, 8, '位深 8')
    eq(h.colorType, 0, '颜色类型 0（灰度）')
  }
  eq(buf.slice(1, 4).toString('latin1'), 'PNG', '签名正确')
  eq(buf.slice(buf.length - 8, buf.length - 4).toString('latin1'), 'IEND', '以 IEND 结尾')

  // 小尺寸也不能崩
  const tiny = png.fromModules(r.modules, { scale: 1, margin: 0 })
  const th = png.readHeader(tiny)
  eq(th.width, r.size, 'scale=1、无留白时宽度 = 格数')

  // 留白越大图越大
  const big = png.readHeader(png.fromModules(r.modules, { scale: 4, margin: 8 }))
  const small = png.readHeader(png.fromModules(r.modules, { scale: 4, margin: 4 }))
  ok(big.width > small.width, '留白变大时图片变大')
}

// 导出样例图，供真机扫
const argi = process.argv.indexOf('--png')
if (argi >= 0 && process.argv[argi + 1]) {
  const outDir = process.argv[argi + 1]
  fs.mkdirSync(outDir, { recursive: true })
  const samples = [
    'http://10.20.118.176:7797/h5?code=482917',
    'http://localhost:7797/h5?code=000000',
    'https://example.com/h5?code=999999'
  ]
  samples.forEach((s, i) => {
    const r = qr.encode(s)
    const buf = png.fromModules(r.modules, { scale: 8, margin: 4 })
    const f = path.join(outDir, 'qr-sample-' + (i + 1) + '.png')
    fs.writeFileSync(f, buf)
    console.log('  导出 v' + r.version + '  ' + f + '  ← 内容是 ' + s)
  })
}

console.log('\n' + '-'.repeat(60))
if (fails.length) {
  console.log('失败 ' + fails.length + ' 项 / 通过 ' + pass + ' 项')
  fails.forEach(f => console.log('  · ' + f))
  process.exit(1)
}
console.log('全部通过：' + pass + ' 项')
console.log('提醒：结构对不代表扫得出来。真要确认，跑 `node tools/qr_test.js --png <目录>` 再用手机扫。')
