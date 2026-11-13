#!/usr/bin/env node
/**
 * 一键起演示：TTS（7788）+ 段落调度器（7797）。
 *
 * 为什么不是两行 start 命令就够了：
 *   1. "起来了"要能确认 —— 这里用 /health 探测，而不是 sleep 赌时间；
 *   2. 起不来时窗口会一闪而过，报错就没了 —— 这里把每个服务的输出写进
 *      logs/*.log，失败时直接把最后几行打出来；
 *   3. 手机要填的那个地址得有人算 —— 复用 tools/lan_ip.js 的网卡排序。
 *
 * 用法：
 *   node tools/start_demo.js              直接起（服务已在跑就跳过）
 *   node tools/start_demo.js --clear      先清 TTS 缓存再起（现场真合成）
 *   node tools/start_demo.js --ask        先问一句要不要清缓存（批处理用）
 *   node tools/start_demo.js --quiet      不打印使用说明（给脚本用）
 */
'use strict'

const fs = require('fs')
const path = require('path')
const http = require('http')
const readline = require('readline')
const { spawn } = require('child_process')

const { waitReady } = require('./wait_ready')
const { stopPorts } = require('./stop_ports')
const lanIp = require('./lan_ip')

const ROOT = path.resolve(__dirname, '..')
const LOG_DIR = path.join(ROOT, 'logs')

const argv = process.argv.slice(2)
const ASK = argv.includes('--ask')
const QUIET = argv.includes('--quiet')
let DO_CLEAR = argv.includes('--clear')

// node 版本：低于 18 没有全局 fetch，llm.js 会直接崩。
// 这条检查放在 Node 里而不是 .bat 里，是为了让提示能是中文 ——
// 批处理里写中文，cmd 解析时会按字节切错行（实测会把半行当命令执行）。
const NODE_MAJOR = parseInt(process.versions.node.split('.')[0], 10)

const SERVICES = [
  {
    key: 'tts',
    label: 'TTS 合成服务',
    port: 7788,
    script: 'tools/tts_server.js',
    waitMs: 45000,
    hint: '常见原因：密钥没配好（%APPDATA%\\time-machine\\secrets.json），或 7788 被别的程序占用'
  },
  {
    key: 'sched',
    label: '段落调度器',
    port: 7797,
    script: 'tools/gen_scheduler.js',
    waitMs: 45000,
    hint: '常见原因：时间线文件缺失，或 7797 被别的程序占用'
  }
]

function line(s) { process.stdout.write(s + '\n') }
function rule(ch) { line('  ' + (ch || '=').repeat(42)) }

/** 读一次 /health，只取摘要字段。拿不到就返回 null（不影响主流程） */
function getHealth(port) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 2500 }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', d => { body += d })
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null)
        try { resolve(JSON.parse(body)) } catch (e) { resolve(null) }
      })
    })
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.on('error', () => resolve(null))
  })
}

/**
 * /health 的 ok:true 只代表"服务在听"，规划可能还在跑。
 * 规划没跑完时 /plan 里 live 段还是 pending、总时长也不是终值，
 * 这时候把数字报给用户会让人以为已经好了。所以再等一步。
 */
async function waitPlan(port, timeoutMs) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    last = await getHealth(port)
    const st = last && last.plan && last.plan.state
    if (st && st !== 'loading') return last
    await new Promise(r => setTimeout(r, 400))
  }
  return last
}

/** 打日志末尾，起不来时靠它定位 */
function tailLog(file, n) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
    const take = lines.slice(-(n || 20))
    rule('-')
    line('  最后 ' + take.length + ' 行日志（' + path.relative(ROOT, file) + '）：')
    for (const l of take) line('  │ ' + l)
    rule('-')
  } catch (e) {
    line('  （日志读不到：' + e.message + '）')
  }
}

/** 后台拉起一个服务，输出落到 logs/<key>-<port>.log */
function spawnService(svc) {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const logPath = path.join(LOG_DIR, svc.key + '-' + svc.port + '.log')
  const fd = fs.openSync(logPath, 'w')
  try {
    const child = spawn(process.execPath, [svc.script, String(svc.port)], {
      cwd: ROOT,
      detached: true,             // 自己一个进程组：这个窗口关了它还在跑
      stdio: ['ignore', fd, fd],  // stdout+stderr 都写日志文件
      windowsHide: true
    })
    child.unref()
    return { pid: child.pid, logPath }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 批处理里那句"要不要清缓存"改在这里问。
 * 原因见文件头：.bat 里不能放中文，而这个问题必须用中文问清楚
 * （"清掉"听着像"删掉文件"，实际只是让这一轮重新合成）。
 * 8 秒不答默认不清 —— 双击之后人可能就去开开发者工具了。
 */
function askClear() {
  return new Promise(resolve => {
    // 非交互（被管道/脚本/计划任务调用）就不问。
    // 这里不额外打提示：下面 [1/3] 那行已经会说明"保留缓存（要现场合成请加 --clear）"。
    if (!process.stdin.isTTY) return resolve(false)

    line('')
    line('  演示前要不要清掉已经合成好的语音？')
    line('    Y  清掉，现场重新合成，能看到真实耗时，开场会多等十几秒')
    line('    N  不清，直接用缓存，起得最快')
    line('')

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    let answered = false
    const done = v => {
      if (answered) return
      answered = true
      clearTimeout(timer)
      try { rl.close() } catch (e) {}
      resolve(v)
    }

    rl.question('  清缓存吗？8 秒内不答默认 N [Y/N] ', ans => {
      done(/^y/i.test((ans || '').trim()))
    })

    const timer = setTimeout(() => {
      line('')
      line('  8 秒没选择，按 N 处理')
      done(false)
    }, 8000)
  })
}

;(async () => {
  const started = []
  const skipped = []

  // node 版本先查：低于 18 时 llm.js 连 fetch 都没有，后面的报错会很难懂
  if (NODE_MAJOR < 18) {
    line('')
    line('  [x] node 版本太低：当前 ' + process.versions.node + '，需要 18 以上')
    line('      下载：https://nodejs.org')
    line('')
    process.exit(1)
  }

  line('')
  rule()
  line('  时光电台  ·  演示服务')
  rule()
  line('')

  // ---------- 0. 清缓存（可选） ----------
  if (ASK && !DO_CLEAR) DO_CLEAR = await askClear()

  if (DO_CLEAR) {
    line('  [1/3] 清缓存')
    // 先停服务再删：服务还在跑时删掉缓存，它们手里的 key 会指向已删的文件
    const r = stopPorts(SERVICES.map(s => s.port))
    if (r.stopped.length) line('        已先停掉旧的 ' + r.stopped.map(x => x.port).join(' / '))
    try {
      require('child_process').execFileSync(process.execPath, ['tools/clear_cache.js', '--yes'], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8'
      })
      line('        缓存已清空 —— 这一轮会是现场合成')
    } catch (e) {
      line('  [x] 清缓存失败：' + (e.stdout || e.stderr || e.message).toString().trim())
      process.exit(1)
    }
  } else {
    line('  [1/3] 保留缓存（要现场合成请加 --clear）')
  }

  // ---------- 1/2. 逐个起服务 ----------
  for (let k = 0; k < SERVICES.length; k++) {
    const svc = SERVICES[k]
    const step = '  [' + (k + 2) + '/3] ' + svc.label + '  :' + svc.port

    // 已经在跑就不再起一个新的（否则子进程会 EADDRINUSE 直接退出）
    const pre = await waitReady(svc.port, 0)
    if (pre.ok) {
      line(step + '  已经在跑，跳过')
      skipped.push(svc)
      continue
    }

    line(step + '  启动中 ...')
    let spawned
    try {
      spawned = spawnService(svc)
    } catch (e) {
      line('  [x] 拉不起来：' + e.message)
      process.exit(1)
    }

    const r = await waitReady(svc.port, svc.waitMs, { pollMs: 500 })
    if (!r.ok) {
      line('  [x] ' + svc.waitMs / 1000 + ' 秒没起来（pid ' + spawned.pid + '）')
      line('      ' + svc.hint)
      tailLog(spawned.logPath, 20)
      if (started.length) {
        line('  注意：' + started.map(s => s.label + '（:' + s.port + '）').join('、') + ' 已经起来了，')
        line('        要清干净请跑 node tools/stop_ports.js')
      }
      process.exit(1)
    }
    line('        已就绪 ' + (r.ms / 1000).toFixed(1) + 's（pid ' + spawned.pid + '，日志 ' +
      path.relative(ROOT, spawned.logPath) + '）')
    started.push(svc)
  }

  // ---------- 3. 汇总 ----------
  line('')
  line('  等调度器把这一期规划完 ...')
  const h = await waitPlan(7797, 20000)
  const best = lanIp.primary(7797)

  line('')
  rule()
  line('  两个服务都在跑')
  rule()
  line('')
  line('  本期      ' + (h ? h.title : '（读不到 /health）'))
  if (h && h.plan) {
    const st = h.plan.state
    const stText = st === 'ready' ? '就绪' : (st === 'failed' ? '失败（live 段会走兜底音频）' : st)
    line('  排期      ' + h.plan.total + ' 段 · 共 ' + h.estimate +
      ' · ' + stText + (h.plan.planMs ? '（规划 ' + h.plan.planMs + 'ms）' : ''))
    if (h.plan.provider) {
      line('  文本      ' + (h.plan.provider === 'mock'
        ? 'mock —— 从稿库随机取，不是真模型生成'
        : h.plan.provider))
    }
  }
  line('  本机      TTS http://127.0.0.1:7788   ·   调度器 http://127.0.0.1:7797')
  line('')

  if (best) {
    line('  手机要填的地址（小程序里「对频」那一栏）：')
    for (const nic of lanIp.scan()) {
      if (nic.virtual) continue
      const star = nic.ip === best.ip ? '★ ' : '  '
      line('    ' + star + ('http://' + nic.ip + ':7797').padEnd(30) + '[' + nic.name + ']')
    }
    line('')
  } else {
    line('  [!] 没检测到局域网地址 —— 检查 WiFi 是否连着，或手机热点是否开着')
    line('')
  }

  if (!QUIET) {
    line('  接下来：')
    line('    1. 微信开发者工具点「编译」（首页是 pages/radio，改过代码就要重编）')
    line('    2. 点「预览」扫码，或者点「真机调试」')
    line('    3. 手机上第一次会弹「先对一下频率」，填上面带星号那个地址，点「对频」')
    line('    4. 回待机屏，按红色「开机」')
    line('')
    line('  手机连不上的自查顺序：')
    line('    A. 手机浏览器打开  http://上面那个IP:7797/health')
    line('       能看到 ok:true  说明网络通，问题在小程序里填的地址')
    line('       打不开         说明网络不通：手机和电脑不在同一个 WiFi 或热点')
    line('    B. 换过网络之后 IP 会变，重跑一次这个脚本看新地址')
    line('    C. 电脑开着代理软件时，手机访问可能被劫持，先关掉再试')
    line('')
    line('  这个窗口可以关掉，服务已经在后台跑。')
    line('  万一关掉窗口后发现连不上，重新双击 启动演示.bat 即可 ——')
    line('  它会认出服务已在跑，不会重复启动，只把地址再报一遍。')
    line('')
    line('  要停服务：双击 停止演示.bat，或跑 node tools/stop_ports.js')
    line('')
  }
})()
