#!/usr/bin/env node
/**
 * 本地数据层：家庭码 / 台本记忆 / 被动事件流
 * -------------------------------------------
 * 只写 server/data/，不入库（.gitignore 已排除）。
 *
 * 三条约束：
 *   1. 任何一次读写失败都不许把调度器带崩 —— 调用方 try/catch 兜住，路由层出错只回 500。
 *   2. 写文件用「临时文件 + rename」，避免断电/重启留下半截 JSON。
 *   3. 事件只收白名单里的名字，其余丢弃；单个 meta 限 512 字节，防止被刷盘。
 *
 * 为什么不用数据库：这三样都是单机演示数据，量级几十条。接 RDS 的是期次元数据
 * （见 db_rds.js），不要为了「看着云原生」把单机数据也塞进云上。
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// 测试与部署都允许换目录；默认仍在 server/data（已 gitignore）
const DATA = process.env.TIME_RADIO_DATA_DIR || path.resolve(__dirname, '..', 'data')
const MEMORY_FILE = path.join(DATA, 'memory.json')
const FAMILY_FILE = path.join(DATA, 'families.json')

// FEATURES-V2 §4.5。invite_open / invite_recorded 属于 F2，等功能做出来再放进来。
const EVENT_NAMES = new Set([
  'seg_play',
  'seg_skip',
  'seg_repeat',
  'volume_up',
  'volume_down',
  'session_end'
])

function ensureDir() {
  fs.mkdirSync(DATA, { recursive: true })
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    return null
  }
}

function writeJson(file, obj) {
  ensureDir()
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

// 用本地日期切文件（UTC 会在凌晨 0–8 点算成前一天，和人的直觉对不上）
function dayKey(now) {
  const d = new Date(now || Date.now())
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

// ---------------------------------------------------------------------------
// 台本记忆（FEATURES-V2 F3）：三个字段 + 一个总开关
// ---------------------------------------------------------------------------
function defaultMemory() {
  return { year: 0, place: '', craft: '', remember: true, updatedAt: '' }
}

function getMemory() {
  return Object.assign(defaultMemory(), readJson(MEMORY_FILE) || {})
}

function patchMemory(patch) {
  const cur = getMemory()
  if (patch && typeof patch === 'object') {
    if (Number.isInteger(patch.year) && patch.year >= 1949 && patch.year <= 2030) cur.year = patch.year
    if (typeof patch.place === 'string') cur.place = patch.place.slice(0, 32)
    if (typeof patch.craft === 'string') cur.craft = patch.craft.slice(0, 32)
    if (typeof patch.remember === 'boolean') cur.remember = patch.remember
  }
  cur.updatedAt = new Date().toISOString()
  writeJson(MEMORY_FILE, cur)
  return cur
}

// ---------------------------------------------------------------------------
// 家庭码（FEATURES-V2 F1）：6 位数字，首次访问生成，之后保持稳定
// ---------------------------------------------------------------------------
function getFamily() {
  const j = readJson(FAMILY_FILE)
  if (j && /^\d{6}$/.test(String(j.code || ''))) return j
  const rec = {
    code: String(crypto.randomInt(0, 1000000)).padStart(6, '0'),
    createdAt: new Date().toISOString()
  }
  writeJson(FAMILY_FILE, rec)
  return rec
}

// ---------------------------------------------------------------------------
// 被动事件流（FEATURES-V2 P5）：按天追加 jsonl
// ---------------------------------------------------------------------------
function appendEvents(list, now) {
  const out = []
  let ignored = 0
  for (const raw of Array.isArray(list) ? list : []) {
    if (!raw || typeof raw.name !== 'string' || !EVENT_NAMES.has(raw.name)) {
      ignored++
      continue
    }
    const e = { name: raw.name, at: new Date(now || Date.now()).toISOString() }
    if (Number.isInteger(raw.i)) e.i = raw.i
    if (Number.isFinite(raw.ts)) e.ts = Math.round(raw.ts)
    if (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) {
      const s = JSON.stringify(raw.meta)
      if (s.length <= 512) e.meta = raw.meta
    }
    out.push(e)
  }
  if (!out.length) return { saved: 0, ignored }
  ensureDir()
  const file = path.join(DATA, 'events-' + dayKey(now) + '.jsonl')
  fs.appendFileSync(file, out.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  return { saved: out.length, ignored }
}

module.exports = {
  DATA,
  EVENT_NAMES,
  getMemory,
  patchMemory,
  getFamily,
  appendEvents
}