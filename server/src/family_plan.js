#!/usr/bin/env node
/**
 * C-1 · 把家人留言插进时间线（FEATURES-V2 §4.1 / §4.2）
 * =====================================================
 * 为什么单独一个模块，而不是直接改 gen_scheduler.js 的 plan 构造：
 *
 *   gen_scheduler.js 归 M1 所有（见 开发分工 v3 §7）。这个文件是他要改的
 *   云接线入口，也是我要改的 family 段插入点 —— 同一个文件两个人改，靠"时间错开"
 *   是防不住的（他 12/4 起改路由，我 12/2-12/3 改 plan，中间任何一次 pull 都可能撞）。
 *
 *   所以把插入逻辑搬到这里，他只用在 plan 构造处加一行：
 *
 *       const familyPlan = require('./family_plan')
 *       ...
 *       plan.items = familyPlan.planOnce({ items: plan.items }).items
 *
 *   冲突面从"50 行逻辑"降到"1 行调用"，而且这 50 行能被单独测。
 *
 * 两个约定（与设计文档的差异，已记录）：
 *   1. url 用现有的 `/voice/<id>?t=<token>`，不用 §4.2 示例里的 `/voices/f/<id>.mp3`。
 *      后者需要一套按 scope 分目录的新路由，而 `/voice/<id>` 已经在跑、有 85 项用例兜着。
 *      真要切成 §4.2 的形态，是一次独立的路由改造，不该塞进 C-1。
 *   2. 段上带 `ask: true`。§4.2 的示例里没有这个字段，但 §3.5 要求「播前确认」，
 *      客户端需要知道"这一段要先问一句"，否则 C-3 没法做。这是加法，不影响老客户端。
 *
 * 红线：这里只用 insertedAt（是否插入过时间线），永远不碰「老人听没听」。
 */

const fapi = require('./family_api')

// F1：一天最多 1 条，超出的排队到下一个自然段间隙
const MAX_PER_DAY = 1

/**
 * 构造一个 family 段。形状对齐 FEATURES-V2 §4.2：
 *   { "type": "family", "name": "女儿留言", "url": "/voices/f/8f2a.mp3", "dur": 32, "from": "女儿" }
 */
function buildFamilySegment(voice, token) {
  const from = voice.fromLabel || fapi.ROLE_LABEL[voice.from] || '家人'
  const dur = Number.isFinite(voice.durSec) ? Math.max(0, Math.round(voice.durSec)) : 0
  const q = token ? '?t=' + encodeURIComponent(token) : ''
  // C-3a：始终指向「引入语 + 留言」那个地址。
  // 拼好的文件可能还没生成（历史留言、或上传时 TTS 正好没起），
  // 由 `/voice/<id>-intro.mp3` 路由负责补拼；真拼不出来它会退回原录音。
  // 所以这里不做条件判断 —— 少一句介绍可以，老人没声音不行。
  const withIntro = !!fapi.introFileFor(voice.id) // 只是构段那一刻的快照，仅供排查
  return {
    type: 'family',
    name: from + '留言',
    url: '/voice/' + voice.id + '-intro.mp3' + q,
    dur,
    from,
    // C-3 播前确认：客户端看到它要先问一句，不自动响（§3.5）
    ask: true,
    voiceId: voice.id,
    withIntro: withIntro
  }
}

/**
 * 把留言插到时间线最前面（F1：每天第一次开机、第一段之前）。
 * 纯函数：不读盘、不写盘，方便单测。
 *
 * @param {Array} items    现有时间线段（不动原数组）
 * @param {Object} opts    { voices, token, maxPerDay, position }
 * @returns {{ items: Array, insertedIds: string[] }}
 */
function insertFamilySegments(items, opts) {
  const o = opts || {}
  const list = Array.isArray(items) ? items.slice() : []
  const voices = Array.isArray(o.voices) ? o.voices : []
  const max = Number.isInteger(o.maxPerDay) && o.maxPerDay >= 0 ? o.maxPerDay : MAX_PER_DAY
  const position = o.position === 'after-first' ? 'after-first' : 'first'

  const picked = voices.slice(0, Math.max(0, max))
  if (!picked.length) return { items: list, insertedIds: [] }

  const segs = picked.map(v => buildFamilySegment(v, o.token))
  const at = position === 'after-first' ? Math.min(1, list.length) : 0
  const out = list.slice(0, at).concat(segs, list.slice(at))
    // 段序号会整体后移一位，这里显式重排，别让上层自己去猜。
    // 必须 map 成新对象：list.slice() 只浅拷贝数组、元素仍是原引用，
    // 直接改 it.i 会连调用方传入的原数组一起污染（浅拷贝陷阱）。
    .map((it, i) => Object.assign({}, it, { i }))

  return { items: out, insertedIds: picked.map(v => v.id) }
}

/**
 * 从存储里取「还没插入过」的留言，构造成段。写完不自动标记 —— 
 * 标记必须等这一段真的进了 /plan 之后再做，否则重复调用会丢留言。
 */
function planOnce(opts) {
  const o = opts || {}
  const items = Array.isArray(o.items) ? o.items : []
  const maxPerDay = Number.isInteger(o.maxPerDay) ? o.maxPerDay : MAX_PER_DAY

  const voices = fapi.pendingVoices(maxPerDay)
  if (!voices.length) return { items, insertedIds: [] }

  const token = fapi.ensureElderToken()
  return insertFamilySegments(items, {
    voices: voices.map(v => Object.assign({}, v, {
      fromLabel: fapi.ROLE_LABEL[v.from] || '家人'
    })),
    token,
    maxPerDay,
    position: o.position
  })
}

/** 段真的进了 /plan 之后调用（通常紧跟 planOnce） */
function commit(insertedIds) {
  return fapi.markInserted(insertedIds)
}

module.exports = {
  MAX_PER_DAY,
  buildFamilySegment,
  insertFamilySegments,
  planOnce,
  commit
}
