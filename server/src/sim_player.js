#!/usr/bin/env node
/**
 * 整期链路模拟播放器（电脑端）
 * ----------------------------
 * 为什么需要它：真机一次跑 22 分钟，而且要人守着，一天试不了两遍。
 * 这个脚本按 pages/live 的同一套逻辑（滚动预取、未就绪就等、失败就跳过）
 * 走完整条时间线，只把「出声」换成「等 dur 秒」，就能在电脑上量出：
 *   · 有没有哪一段缺货（取址时 202 超时）
 *   · 换段要等多久（就绪时间 vs 上一段播完时间）
 *   · 总时长够不够 20 分钟
 *
 * 用法
 *   node src/sim_player.js               # 真实节奏，22 分钟
 *   node src/sim_player.js --speed=6     # 六倍速压测（播放窗口缩短，更容易缺货）
 *   node src/sim_player.js --host=http://10.20.0.1:7797 --token=<SERVER_TOKEN>
 *   （生产模式配了 SERVER_TOKEN 时，请求必须带 X-Demo-Token：--token 或环境变量 SERVER_TOKEN）
 *
 * ⚠️ 加速只压缩「播放时长」，不压缩「生成耗时」—— 所以 speed 越大越严苛。
 *    这是有意的：真机 1 倍速能过，六倍速也能过，才算有余量。
 */

const http = require('http')

function arg(name, def) {
  // 按前缀截取而不是 split('=')[1]：token 之类可能自带 '='，切分会把后半截丢掉
  const prefix = '--' + name + '='
  const hit = process.argv.find(a => a.startsWith(prefix))
  return hit ? hit.slice(prefix.length) : def
}

const HOST = (arg('host', 'http://127.0.0.1:7797')).replace(/\/+$/, '')
const TOKEN = arg('token', process.env.SERVER_TOKEN || '')
const SPEED = Math.max(1, parseFloat(arg('speed', '1')) || 1)
const DEPTH = parseInt(arg('depth', '2'), 10)
const WAIT_CUR = 8000

function get(p, timeout) {
  return new Promise((resolve, reject) => {
    const headers = TOKEN ? { 'X-Demo-Token': TOKEN } : {}
    const req = http.get(HOST + p, { timeout: timeout || 20000, headers }, res => {
      let s = ''
      res.setEncoding('utf8')
      res.on('data', d => { s += d })
      res.on('end', () => {
        let j = null
        try { j = JSON.parse(s) } catch (e) { return reject(new Error('非 JSON：' + s.slice(0, 120))) }
        resolve({ code: res.statusCode, body: j })
      })
    })
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
  })
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
function fmt(sec) {
  const s = Math.round(sec)
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0')
}

async function main() {
  const health = await get('/health', 8000)
  if (!health.body.ok) throw new Error('调度器没应答')

  const plan = await get('/plan', 8000)
  const items = plan.body.items
  const total = plan.body.total
  console.log(`时间线 ${plan.body.title}`)
  console.log(`${total} 段 · 预计 ${fmt(plan.body.estimateSec)} · 速度 ${SPEED}x · 预取深度 ${DEPTH}`)
  console.log('')

  const readyAt = {}      // i -> 就绪时间戳
  const cachedInfo = {}   // i -> 调度器返回的完整对象（必须存对象，不能只存 true，
                          //      否则后续读 info.dur / info.type 全是 undefined，
                          //      总时长会被算成 0 —— 这个坑刚踩过）
  const inflight = {}     // i -> Promise
  const results = []

  // 确保第 i 段已就绪（同 pages/live 的 ensureSeg）
  function ensure(i, maxWait) {
    if (i >= total) return Promise.resolve(null)
    if (cachedInfo[i]) return Promise.resolve(cachedInfo[i])
    if (inflight[i]) return inflight[i]

    const p = (async () => {
      const deadline = Date.now() + maxWait
      for (;;) {
        let r
        try {
          const remain = Math.max(0, deadline - Date.now())
          r = await get('/seg?i=' + i + '&wait=' + Math.min(6000, remain), Math.min(6000, remain) + 8000)
        } catch (e) {
          if (Date.now() >= deadline) return false
          await sleep(400)
          continue
        }
        if (r.code === 200 && r.body.ready) {
          readyAt[i] = Date.now()
          cachedInfo[i] = r.body
          return r.body
        }
        if (Date.now() >= deadline) return false
        await sleep(300)
      }
    })()

    inflight[i] = p
    const clear = () => { delete inflight[i] }
    p.then(clear, clear)
    return p
  }

  let playedSec = 0
  let stalls = 0
  let fallbacks = 0
  let skips = 0
  const t0 = Date.now()

  for (let i = 0; i < total; i++) {
    // 滚动预取：与 pages/live 的 playIdx 一致
    for (let k = 1; k <= DEPTH; k++) {
      if (i + k < total) ensure(i + k, 40000).catch(() => {})
    }

    const had = !!cachedInfo[i]
    const askAt = Date.now()
    const info = await ensure(i, WAIT_CUR)
    const askedMs = Date.now() - askAt

    if (!info || !info.ready) {
      skips++
      console.log(`  ${String(i + 1).padStart(2)}  ✗ 取不到（现等 ${askedMs}ms 超时）`)
      results.push({ i, type: '?', ok: false, askedMs })
      continue
    }

    const dur = info.dur || 0
    const wait = had ? 0 : askedMs
    if (wait > 200) stalls++
    if (info.fallback) fallbacks++
    playedSec += dur

    const mark = info.fallback ? '⚠' : (wait > 200 ? '!' : '✓')
    const typ = info.type === 'live' ? '实时' : (info.type === 'archive' ? '存档' : '音乐')
    console.log(`  ${String(i + 1).padStart(2)}  ${mark} ${typ}  ${String(dur).padStart(5)}s  ` +
      `取址 ${String(askedMs).padStart(5)}ms  ${had ? '已预取' : '现等'}  ${info.name || ''}`)

    results.push({ i, type: info.type, dur, ok: true, askedMs, had, fallback: !!info.fallback })

    // 模拟播放
    if (dur > 0) await sleep(dur * 1000 / SPEED)
  }

  const wall = (Date.now() - t0) / 1000
  const okCount = results.filter(r => r.ok).length

  console.log('')
  console.log('—— 结果 ——')
  console.log(`  段数        ${okCount}/${total}`)
  console.log(`  音频总时长  ${fmt(playedSec)}（${(playedSec / 60).toFixed(2)} 分钟）` +
    (playedSec >= 1200 ? '  ✓ 满足 ≥20 分钟' : '  ✗ 不足 20 分钟'))
  console.log(`  现等 >200ms ${stalls} 次`)
  console.log(`  走兜底      ${fallbacks} 段`)
  console.log(`  取不到      ${skips} 段`)
  console.log(`  实际耗时    ${fmt(wall)}（${SPEED}x 加速）`)
  console.log('')

  if (skips > 0) { console.log('🔴 有段完全取不到 —— 链路会断'); process.exit(1) }
  if (stalls > 1) { console.log('🟡 现等超过 1 次 —— V2 不过，先看是哪几段'); process.exit(2) }
  if (fallbacks > 0) { console.log('🟡 有段走了兜底 —— 声音没断但内容降级'); process.exit(2) }
  console.log('🟢 全程零缺货、零兜底')
}

main().catch(e => {
  console.error('失败：' + e.message)
  process.exit(1)
})
