#!/usr/bin/env node
/**
 * src/db_rds.js 离线测试
 * ----------------------
 * RDS 只写元数据，写不进去也不能影响播出。两条最容易踩的：
 *   ① 一期 16 段并发首次写入，各建一个连接池 / 各发一次 ping；
 *   ② SQL 出错把整层判死，后面所有段都不再记。
 * 用假 mysql2 驱动，不需要真实 MySQL。
 *
 * 用法：node tools/db_rds_test.js
 */

const Module = require('module')
const path = require('path')
const orig = Module._load

let poolCreates = 0
let pings = 0
let executes = []
let ended = 0
let mode = 'ok' // ok | execFail

const fakeMysql = {
  createPool() {
    poolCreates++
    return {
      query() {
        pings++
        return Promise.resolve([{}, []])
      },
      execute(sql, params) {
        if (mode === 'execFail') return Promise.reject(new Error('Table not found'))
        executes.push({ sql, params })
        return Promise.resolve([{ insertId: 42 }, []])
      },
      end() {
        ended++
        return Promise.resolve()
      }
    }
  }
}

Module._load = function (req, parent, isMain) {
  if (req === 'mysql2/promise') return fakeMysql
  return orig.call(this, req, parent, isMain)
}

process.env.MYSQL_HOST = '127.0.0.1'
const ENTRY = path.resolve(__dirname, '../src/db_rds.js')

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
function fresh() {
  delete require.cache[ENTRY]
  return require(ENTRY)
}

;(async () => {
  // 1. 一期 16 段并发：只建一个池、只 ping 一次
  {
    const db = fresh()
    const ids = await Promise.all(Array.from({ length: 16 }, () => db.startEpisode({ year: 1962 })))
    eq(poolCreates, 1, '只创建 1 个连接池')
    eq(pings, 1, '只 ping 1 次')
    eq(ids.filter(x => x === 42).length, 16, '16 次写入都返回 insertId')
    eq(db.probe().state, 'ready', 'state=ready')
  }

  // 2. episodeId 为空：直接跳过，不发 SQL
  {
    const db = fresh()
    const before = executes.length
    eq(await db.upsertSegment(null, { idx: 0, type: 'live' }), false, 'episodeId 为空返回 false')
    eq(executes.length, before, '没有发出 SQL')
    eq(await db.finishEpisode(null, 100), false, 'finishEpisode 空 id 返回 false')
  }

  // 3. 参数顺序：idx/type/name/chars/dur/engine/cached/synthMs/tries/isFallback
  {
    const db = fresh()
    const before = executes.length
    const okWrite = await db.upsertSegment(7, {
      idx: 3, type: 'live', name: '第三段', chars: 120, dur: 58.5,
      engine: 'tencent', cached: true, synthMs: 909, tries: 1, isFallback: false
    })
    eq(okWrite, true, '正常写入返回 true')
    eq(executes.length, before + 1, '发出 1 条 SQL')
    const p = executes[executes.length - 1].params
    eq(p[0], 7, 'episode_id')
    eq(p[1], 3, 'idx')
    eq(p[2], 'live', 'type')
    eq(p[3], '第三段', 'name')
    eq(p[4], 120, 'chars')
    eq(p[5], 58.5, 'dur')
    eq(p[6], 'tencent', 'engine')
    eq(p[7], 1, 'cached 转成 1')
    eq(p[8], 909, 'synth_ms')
    eq(p[9], 1, 'tries')
    eq(p[10], 0, 'is_fallback 转成 0')
  }

  // 4. SQL 出错：返回 false 并降级，不抛
  {
    const db = fresh()
    mode = 'execFail'
    const r = await db.upsertSegment(7, { idx: 4, type: 'live' })
    eq(r, false, 'SQL 出错返回 false')
    eq(db.probe().state, 'off', 'SQL 出错后降级 off')
    ok(!!db.probe().offReason, '记下 offReason')
    const r2 = await db.upsertSegment(7, { idx: 5, type: 'live' })
    eq(r2, false, '降级后继续调用不抛')
  }

  // 5. 完全没配置
  {
    delete process.env.MYSQL_HOST
    const db = fresh()
    eq(await db.startEpisode({ year: 1962 }), null, '未配置返回 null')
    eq(db.probe().state, 'off', '未配置 state=off')
    eq(db.probe().configured, false, 'configured=false')
  }

  // 6. close 收掉连接池
  {
    process.env.MYSQL_HOST = '127.0.0.1'
    mode = 'ok'
    const db = fresh()
    await db.startEpisode({ year: 1962 })
    const before = ended
    await db.close()
    eq(ended, before + 1, 'close 调用了 pool.end()')
    eq(db.probe().state, 'idle', 'close 后 state=idle')
  }

  console.log('\n' + (fails.length ? '失败 ' + fails.length + ' 项' : '全部通过：' + pass + ' 项'))
  if (fails.length) {
    fails.forEach(f => console.log('  - ' + f))
    process.exit(1)
  }
})()