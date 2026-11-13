#!/usr/bin/env node
/**
 * 探测 / 等待本地服务的 /health 变成 ok:true。
 *
 * 存在意义：给启动脚本一个确定的"起好了"信号，而不是靠 sleep 赌时间
 * （TTS 要拉 3 个 python worker，调度器要读时间线并跑一轮规划，耗时差别很大）。
 *
 * 也可当脚本用：
 *   node tools/wait_ready.js 7788           最多等 30 秒
 *   node tools/wait_ready.js 7797 60000     最多等 60 秒
 *   node tools/wait_ready.js 7797 0         只看一眼（0 = 不等待）
 *
 * 退出码：0 现在可用（刚起来的） / 2 早就可用（本来就在跑）/ 1 超时
 */
'use strict'

const http = require('http')

/**
 * 单次探测。成功 resolve true；连接失败、超时、非 200、JSON 不合法、ok!==true
 * 一律 resolve false —— 对调用方来说这些都只意味着"还没好"。
 */
function probe(port, timeoutMs) {
  return new Promise(resolve => {
    let settled = false
    const finish = v => { if (!settled) { settled = true; resolve(v) } }

    const req = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: timeoutMs || 1500 },
      res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', d => { body += d })
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(false)
          try {
            const j = JSON.parse(body)
            finish(!!(j && j.ok === true))
          } catch (e) {
            finish(false)
          }
        })
      }
    )
    req.on('timeout', () => { req.destroy(); finish(false) })
    req.on('error', () => finish(false))
  })
}

/**
 * 等端口可用。
 * 返回 { ok, already, ms }：
 *   already=true 表示在开始等之前它就已经在服务了（调用方不该重复启动）。
 */
async function waitReady(port, timeoutMs, opts) {
  const o = opts || {}
  const t0 = Date.now()

  if (await probe(port, o.probeTimeout)) {
    return { ok: true, already: true, ms: 0 }
  }

  while (Date.now() - t0 < timeoutMs) {
    await new Promise(r => setTimeout(r, o.pollMs || 400))
    if (await probe(port, o.probeTimeout)) {
      return { ok: true, already: false, ms: Date.now() - t0 }
    }
  }

  return { ok: false, already: false, ms: Date.now() - t0 }
}

module.exports = { probe, waitReady }

// ---------------- CLI ----------------
if (require.main === module) {
  const port = parseInt(process.argv[2] || '0', 10)
  const timeout = process.argv[3] == null ? 30000 : parseInt(process.argv[3], 10)

  if (!port) {
    console.error('用法: node tools/wait_ready.js <port> [timeoutMs]')
    process.exit(1)
  }

  waitReady(port, timeout).then(r => {
    if (!r.ok) {
      process.stderr.write(`:${port} 等了 ${timeout}ms 还没起来\n`)
      process.exit(1)
    }
    if (r.already) {
      process.stdout.write(`:${port} 已经在跑\n`)
      process.exit(2)
    }
    process.stdout.write(`:${port} 已就绪（${r.ms}ms）\n`)
    process.exit(0)
  })
}
