#!/usr/bin/env node
/**
 * 停掉占着指定端口的本地服务。
 *
 * 为什么不直接在 .bat 里 netstat + taskkill：
 *   1. netstat 输出是 GBK，在 UTF-8 的批处理里没法可靠地匹配；
 *   2. 光看端口就 kill 太危险 —— 万一端口被别的程序占了，不该去杀它。
 *      所以这里先确认进程是 node.exe 才动手。
 *
 * 用法：
 *   node tools/stop_ports.js            默认 7788 7797
 *   node tools/stop_ports.js 7799       只停指定端口
 *   node tools/stop_ports.js --dry      只报告，不动手
 */
'use strict'

const { execFileSync } = require('child_process')

/** 用 netstat -ano 找监听指定端口的 PID（IPv4/IPv6 可能各一条） */
function pidsOn(port) {
  let out = ''
  try {
    out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true })
  } catch (e) {
    return []
  }
  const pids = new Set()
  for (const line of out.split(/\r?\n/)) {
    // 形如：  TCP    0.0.0.0:7797    0.0.0.0:0    LISTENING    12345
    const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i)
    if (!m) continue
    if (parseInt(m[1], 10) !== port) continue
    pids.add(parseInt(m[2], 10))
  }
  return [...pids]
}

/** 进程名（拿不到就返回 '?'） */
function imageName(pid) {
  try {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true
    })
    const m = out.match(/"([^"]+)"/)
    return m ? m[1] : '?'
  } catch (e) {
    return '?'
  }
}

/**
 * 停掉这些端口上的 node 进程。
 * 返回 { stopped:[{port,pid}], skipped:[{port,pid,name,why}] }
 */
function stopPorts(list, opts) {
  const dry = !!(opts && opts.dry)
  const stopped = []
  const skipped = []

  for (const port of list) {
    const pids = pidsOn(port)
    if (!pids.length) continue

    for (const pid of pids) {
      const name = imageName(pid)
      if (!/^node\.exe$/i.test(name)) {
        skipped.push({ port, pid, name, why: '不是我们的服务' })
        continue
      }
      if (dry) {
        stopped.push({ port, pid })
        continue
      }
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true })
        stopped.push({ port, pid })
      } catch (e) {
        skipped.push({ port, pid, name, why: '停止失败：' + e.message })
      }
    }
  }

  return { stopped, skipped }
}

module.exports = { stopPorts, pidsOn }

// ---------------- CLI ----------------
if (require.main === module) {
  const argv = process.argv.slice(2)
  const dry = argv.includes('--dry')
  const ports = argv.filter(a => /^\d+$/.test(a)).map(Number)
  const list = ports.length ? ports : [7788, 7797]

  const { stopped, skipped } = stopPorts(list, { dry })

  for (const p of list) {
    if (!stopped.some(x => x.port === p) && !skipped.some(x => x.port === p)) {
      console.log(`  :${p} 没有在跑`)
    }
  }
  for (const x of stopped) {
    console.log(dry ? `  :${x.port} 是 node（pid ${x.pid}），会被停掉` : `  :${x.port} 已停止（pid ${x.pid}）`)
  }
  for (const x of skipped) {
    console.log(`  :${x.port} 被 ${x.name}（pid ${x.pid}）占着，跳过 —— ${x.why}`)
  }

  if (!stopped.length) console.log('  没有需要停止的服务')
  else console.log(dry ? `  共 ${stopped.length} 个` : `  共停止 ${stopped.length} 个`)

  process.exit(!stopped.length && skipped.length ? 1 : 0)
}
