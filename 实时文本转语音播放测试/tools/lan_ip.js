#!/usr/bin/env node
/**
 * 打印本机局域网地址，挑一个最可能被手机访问到的作为推荐。
 *
 * 为什么需要它：这台机器同时挂着 iPhone USB 热点（172.20.10.x）、校园 WLAN
 * （10.20.x.x），还有一堆 VMware / vEthernet / LetsTAP 虚拟网卡。人在开发者工具里
 * 要填哪一个是靠猜的，填错了手机上永远「对不上频率」。
 *
 * 用法：
 *   node tools/lan_ip.js              打印带 ★ 的推荐地址
 *   node tools/lan_ip.js --port 7797  指定端口（默认 7797）
 *   node tools/lan_ip.js --one        只输出推荐 URL（给脚本用）
 *   node tools/lan_ip.js --json       输出结构化结果
 */
'use strict'

const os = require('os')

// 虚拟网卡的名字特征。这些地址手机永远连不上，必须排在最后。
const VIRTUAL = /(VMware|VirtualBox|vEthernet|Hyper-V|Loopback|Tailscale|ZeroTier|WSL|Docker|LetsTAP|Npcap|TAP-Windows|Bluetooth|蓝牙)/i

// 手机热点的网段：iOS 共享网络固定 172.20.10.0/28，安卓常见 192.168.43.x / 192.168.42.x
const HOTSPOT_IOS = /^172\.20\.10\./
const HOTSPOT_ANDROID = /^192\.168\.4[2-9]\./

/**
 * 给一张网卡打分。分数只用来排序，没有绝对含义。
 * 思路：手机热点的网段最优先（那是「手机和电脑肯定互通」的唯一保证），
 *      其次私有网段，虚拟网卡直接扣到负分。
 */
function score(nic) {
  const { name, ip } = nic
  let s = 0

  if (VIRTUAL.test(name)) s -= 200

  if (HOTSPOT_IOS.test(ip)) s += 100
  else if (HOTSPOT_ANDROID.test(ip)) s += 95
  else if (ip.startsWith('192.168.')) s += 60
  else if (ip.startsWith('10.')) s += 50
  else s += 20

  // 同分段时，物理 Wi-Fi / 以太网略优先于叫不出名字的适配器
  if (/WLAN|Wi-?Fi|无线/i.test(name)) s += 6
  if (/以太网|Ethernet/i.test(name)) s += 4

  return s
}

/** 扫出所有非回环 IPv4，按「手机最可能连上」排序 */
function scan() {
  const nics = os.networkInterfaces()
  const out = []
  for (const name of Object.keys(nics)) {
    for (const ni of nics[name] || []) {
      if (ni.family !== 'IPv4' && ni.family !== 4) continue
      if (ni.internal) continue
      const ip = ni.address
      // 169.254.x.x 是没拿到 DHCP 的自分配地址，连不通
      if (/^169\.254\./.test(ip)) continue
      out.push({ name, ip, virtual: VIRTUAL.test(name), score: score({ name, ip }) })
    }
  }
  out.sort((a, b) => b.score - a.score)
  return out
}

/** 推荐地址（没有可用网卡时返回 null） */
function primary(port) {
  const list = scan()
  const best = list.find(x => !x.virtual) || null
  if (!best) return null
  return { name: best.name, ip: best.ip, url: 'http://' + best.ip + ':' + port }
}

module.exports = { scan, primary, score }

// ---------------- CLI ----------------
if (require.main === module) {
  const argv = process.argv.slice(2)
  let port = 7797
  const pi = argv.indexOf('--port')
  if (pi >= 0 && argv[pi + 1]) port = parseInt(argv[pi + 1], 10) || 7797

  const list = scan()
  const best = primary(port)

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ port, primary: best, all: list }, null, 2))
    process.exit(best ? 0 : 1)
  }

  if (argv.includes('--one')) {
    if (!best) {
      console.error('没有可用的局域网地址')
      process.exit(1)
    }
    process.stdout.write(best.url + '\n')
    process.exit(0)
  }

  if (!list.length) {
    console.log('  没有检测到局域网地址 —— 检查 WiFi 是否连着，或手机热点是否开着')
    process.exit(1)
  }

  console.log('  手机要填的地址（端口 ' + port + '）：')
  for (const x of list) {
    const url = ('http://' + x.ip + ':' + port)
    const star = best && x.ip === best.ip && x.name === best.name ? '★ ' : '  '
    const tag = x.virtual ? '  （虚拟网卡，手机连不上）' : ''
    console.log('    ' + star + url.padEnd(30) + '[' + x.name + ']' + tag)
  }
  process.exit(0)
}
