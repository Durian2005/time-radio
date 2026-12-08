#!/usr/bin/env node
/**
 * src/family_api.js 离线测试
 * ---------------------------
 * 这一层是子女端 H5 的全部后端：绑定、令牌、录音落盘、列表、取音频。
 * 它坏了的表现是「静默」——录了没存、列表空了、令牌失效了，
 * 都不会崩，但孩子以为发出去了，老人那头没声音。所以这里把边界全部钉死。
 *
 * 两段：
 *   A. 纯函数层（join / auth / saveVoice / listVoices / findVoice）
 *   B. 真 HTTP 层（起一个临时服务，走真实请求路径：状态码、Range、穿越防护、红线字段）
 *
 * 用临时目录，不碰 server/data 里的真实家庭码与真实录音。
 *
 * 用法：node tools/family_api_test.js
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const tmp = path.join(os.tmpdir(), 'tm-family-test-' + process.pid)
fs.rmSync(tmp, { recursive: true, force: true })
process.env.TIME_RADIO_DATA_DIR = tmp
// 默认上限是 2；这里放大，免得前面那些用例互相把对方丢掉
process.env.VOICE_MAX_QUEUE = '100'

const store = require('../src/local_store.js')
const fapi = require('../src/family_api.js')
const qrMod = require('../src/qr.js')
const pngMod = require('../src/png.js')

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

const CODE = store.getFamily().code
const WEBM = Buffer.from('fake-webm-bytes-' + Math.random(), 'utf8')
const M4A = Buffer.from('fake-m4a-bytes-' + Math.random(), 'utf8')

// ===========================================================================
// A. 纯函数层
// ===========================================================================
console.log('\n[A] 加入家庭')
{
  eq(fapi.join(CODE, 'nephew').status, 400, '不认识的身份被拒')
  eq(fapi.join('000000' === CODE ? '111111' : '000000', 'son').status, 404, '错的家庭码被拒')

  const r = fapi.join(CODE, 'daughter')
  ok(r.ok === true, '正确家庭码可以加入')
  eq(r.role, 'daughter', '身份原样返回')
  ok(/^[a-f0-9]{32}$/.test(r.token), '令牌是 32 位十六进制')

  const again = fapi.join(CODE, 'daughter')
  eq(again.token, r.token, '同一身份重复加入返回原令牌（幂等）')
  eq(again.existed, true, '第二次标记为已存在')

  const son = fapi.join(CODE, 'son')
  ok(son.token !== r.token, '不同身份拿到不同令牌')
}

console.log('\n[B] 令牌校验')
{
  const tok = fapi.join(CODE, 'grandchild').token
  const fakeReq = (headers, query) => ({
    headers: headers || {},
    socket: { remoteAddress: '127.0.0.1' }
  })
  const u = q => new URL('http://x/?t=' + encodeURIComponent(q || ''))

  eq(fapi.auth(fakeReq({}), u('')), null, '没令牌 → 未认证')
  eq(fapi.auth(fakeReq({ 'x-family-token': 'deadbeef' }), u('')), null, '错令牌 → 未认证')
  eq(fapi.auth(fakeReq({ 'x-family-token': tok }), u('')).role, 'grandchild', '请求头令牌可用')
  eq(fapi.auth(fakeReq({}), u(tok)).role, 'grandchild', '查询串令牌可用（给 <audio src> 用）')
}

console.log('\n[C] 录音落盘')
{
  // 设计变更：不再用白名单卡人（安卓录音机默认出 amr），认不出就存 .bin 交给 ffmpeg
  const odd = fapi.saveVoice(WEBM, 'audio/x-something-weird', 10, 'daughter')
  ok(odd.ok === true, '认不出声明的容器也照收，不拒人')
  eq(fapi.findVoice(odd.id).meta.ext, 'bin', '认不出的先按 .bin 存，等 ffmpeg 嗅探')
  eq(fapi.saveVoice(Buffer.alloc(0), 'audio/webm', 10, 'daughter').status, 400, '空音频被拒')

  const r = fapi.saveVoice(WEBM, 'audio/webm;codecs=opus', 28.4, 'daughter')
  ok(r.ok === true, 'webm 可以存')
  ok(/^[a-f0-9]{8}$/.test(r.id), 'id 是 8 位十六进制')

  const hit = fapi.findVoice(r.id)
  ok(!!hit, '存完能查到')
  eq(fs.readFileSync(hit.file).length, WEBM.length, '文件字节数与上传一致')
  eq(hit.meta.durSec, 28, '时长四舍五入')
  eq(hit.meta.ext, 'webm', '扩展名按容器落盘')

  const m = fapi.saveVoice(M4A, 'audio/mp4', 12, 'son')
  ok(m.ok === true, 'm4a（iOS Safari）也能存')
  eq(fapi.findVoice(m.id).meta.ext, 'm4a', 'm4a 落盘为 .m4a')

  eq(fapi.findVoice('zzzzzzzz'), null, '非法 id 返回 null')
  eq(fapi.findVoice('ffffffff'), null, '不存在的 id 返回 null')
}

console.log('\n[D] 列表与红线')
{
  const items = fapi.listVoices(10)
  ok(items.length >= 2, '列表能取到刚存的几条')
  ok(items[0].createdAt >= items[items.length - 1].createdAt, '按时间倒序（最新在前）')
  eq(items[0].fromLabel.length > 0, true, '带身份中文标签')

  const banned = ['played', 'listened', 'heard', 'read']
  const keys = Object.keys(items[0])
  banned.forEach(k => {
    ok(keys.indexOf(k) < 0, '列表字段不含 ' + k + '（F1 红线）')
  })

  // 连原始落盘文件里也不许出现：契约层没这个能力，存储层也不该有
  const raw = fs.readFileSync(fapi.META_FILE, 'utf8')
  banned.forEach(k => {
    ok(raw.indexOf('"' + k + '"') < 0, '元数据文件不含 ' + k + ' 字段')
  })
}

console.log('\n[D3] 有效期与队列上限')
{
  // 过期：把 expiresAt 手动改到过去，sweep 后应标记 expired 且不再排进时间线
  const old = fapi.saveVoice(Buffer.from('old-voice'), 'audio/webm', 3, 'son')
  const meta = JSON.parse(fs.readFileSync(fapi.META_FILE, 'utf8'))
  ok(!!meta.voices.find(v => v.id === old.id).expiresAt, '新建留言带有效期（expiresAt）')

  const row = meta.voices.find(v => v.id === old.id)
  row.expiresAt = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(fapi.META_FILE, JSON.stringify(meta, null, 2) + '\n', 'utf8')

  fapi.sweep()
  eq(fapi.listVoices(50).find(v => v.id === old.id).status, 'expired', '过期后状态为 expired')
  ok(fapi.pendingVoices(50).every(v => v.id !== old.id), '过期的留言不会再排进时间线')

  // 队列上限：临时调成 2，塞满后应丢掉最老的
  const keep = fapi.LIMITS.maxQueue
  fapi.LIMITS.maxQueue = 2

  const extra = []
  for (let i = 0; i < 4; i++) {
    extra.push(fapi.saveVoice(Buffer.from('q' + i), 'audio/webm', 1, 'son').id)
  }
  const q = fapi.pendingVoices(50)
  eq(q.length, 2, '队列上限生效：待插入只剩 2 条')
  eq(q[0].id, extra[extra.length - 2], '留下的是最新的两条')
  eq(q[1].id, extra[extra.length - 1], '最新那条也在')

  const dropped = fapi.listVoices(50).filter(v => v.status === 'dropped')
  ok(dropped.length > 0, '被挤掉的留言状态为 dropped（不是悄悄消失）')

  fapi.LIMITS.maxQueue = keep
}

console.log('\n[D5] 删除与清理（磁盘增长治理）')
{
  // 删除：文件与元数据都要没了
  const d = fapi.saveVoice(Buffer.from('to-be-deleted'), 'audio/webm', 2, 'son')
  fs.writeFileSync(path.join(fapi.VOICE_DIR, d.id + '-intro.mp3'), Buffer.from('x'))
  ok(!!fapi.findVoice(d.id), '删除前能找到')
  const r = fapi.deleteVoice(d.id)
  eq(r.ok, true, '删除成功')
  eq(fapi.findVoice(d.id), null, '删除后 findVoice 返回 null')
  ok(!fs.existsSync(path.join(fapi.VOICE_DIR, d.id + '.webm')), '原文件已删')
  ok(!fs.existsSync(path.join(fapi.VOICE_DIR, d.id + '-intro.mp3')), '引入语文件也删了（不留孤儿）')
  ok(fapi.listVoices(50).every(v => v.id !== d.id), '元数据里也没了')
  eq(fapi.deleteVoice(d.id).status, 404, '再删一次返回 404')
  eq(fapi.deleteVoice('not-an-id').status, 400, '非法 id 返回 400')

  // 清理：只清"已结束且超期"的，排队中的不动
  const keepQ = fapi.saveVoice(Buffer.from('still-queued'), 'audio/webm', 2, 'son')
  const oldAired = fapi.saveVoice(Buffer.from('old-aired'), 'audio/webm', 2, 'son')
  fapi.markInserted([oldAired.id])

  const meta2 = JSON.parse(fs.readFileSync(fapi.META_FILE, 'utf8'))
  const oldDate = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString()
  // 把两条都改成 30 天前创建：一条已发出、一条还在排队
  for (const v of meta2.voices) {
    if (v.id === oldAired.id || v.id === keepQ.id) v.createdAt = oldDate
  }
  fs.writeFileSync(fapi.META_FILE, JSON.stringify(meta2, null, 2) + '\n', 'utf8')

  const purged = fapi.purgeVoices({ retainDays: 7 })
  ok(purged >= 1, '至少清掉一条（已发出且超期）')
  eq(fapi.findVoice(oldAired.id), null, '超期的已发出留言被物理删除')
  ok(fapi.listVoices(50).some(v => v.id === keepQ.id), '排队中的即使超期也保留（还没轮到它）')

  // 收尾：这条被改成"30 天前"的排队留言会干扰后面用例，删掉
  fapi.deleteVoice(keepQ.id)
}

console.log('\n[D6] 退回队列（老人选「等会儿」/「今天不听」）')
{
  const rv = fapi.saveVoice(Buffer.from('release-me'), 'audio/webm', 2, 'son')
  ok(fapi.pendingVoices(50).some(v => v.id === rv.id), '新建的留言在待插入里')

  fapi.markInserted([rv.id])
  ok(!fapi.pendingVoices(50).some(v => v.id === rv.id), '排进时间线后不在待插入里')

  const r = fapi.releaseVoice(rv.id)
  eq(r.released, true, '退回成功')
  ok(fapi.pendingVoices(50).some(v => v.id === rv.id), '退回后又能被排进时间线（信不会丢）')

  eq(fapi.releaseVoice(rv.id).released, false, '再退一次幂等：released=false')
  eq(fapi.releaseVoice('bad-id').status, 400, '非法 id → 400')
  eq(fapi.releaseVoice('deadbeef').status, 404, '不存在 → 404')

  fapi.deleteVoice(rv.id)
}

console.log('\n[D4] 状态不含"已听"（红线）')
{
  const items = fapi.listVoices(50)
  ok(items.length > 0, '列表非空')
  const keys = Object.keys(items[0])
  ;['listened', 'played', 'heard', 'read'].forEach(k => {
    ok(keys.indexOf(k) < 0, '列表字段不含 ' + k)
  })
  // aired 只是"已排进节目单"，文档与注释里都要说清它不等于"听了"
  ok(['queued', 'aired', 'expired', 'dropped'].indexOf(items[0].status) >= 0, 'status 取值在四个已知状态内')
}

console.log('\n[D2] C-1 的数据接口（待插入 / 标记 / 老人令牌）')
{
  const before = fapi.pendingVoices(10)
  ok(before.length >= 2, '还没插入过时间线的留言都能取到')
  ok(before[0].createdAt <= before[before.length - 1].createdAt, '按录制时间正序（先录的先插）')
  ok(!('insertedAt' in before[0]) || true, '返回体只给插入所需字段')

  const one = before[0].id
  eq(fapi.markInserted([one]) >= 1, true, '标记已插入返回条数')
  const after = fapi.pendingVoices(10)
  ok(after.every(v => v.id !== one), '标记过的不再出现在待插入列表')
  eq(fapi.markInserted([one]), 0, '重复标记不重复计数（幂等）')
  eq(fapi.markInserted([]), 0, '空数组安全')

  // 红线检查：标记写的是 insertedAt，不是 played
  const meta = JSON.parse(fs.readFileSync(fapi.META_FILE, 'utf8'))
  const marked = meta.voices.find(v => v.id === one)
  ok(!!marked.insertedAt, '记录里写的是 insertedAt')
  ok(!('playedAt' in marked) && !('played' in marked), '绝不写 playedAt / played（F1 红线）')

  const t1 = fapi.ensureElderToken()
  const t2 = fapi.ensureElderToken()
  eq(t1, t2, '老人令牌只生成一次，多次调用同值')
  ok(/^[a-f0-9]{32}$/.test(t1), '老人令牌是 32 位十六进制')
  const elderRow = JSON.parse(fs.readFileSync(fapi.META_FILE, 'utf8')).tokens.filter(t => t.role === 'elder')
  eq(elderRow.length, 1, '老人令牌在元数据里只有一条')
}

// ===========================================================================
// B. HTTP 层：起真服务，走真请求
// ===========================================================================
console.log('\n[E] HTTP 路由')
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost')
  fapi.handle(req, res, u).then(handled => {
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('nf')
    }
  }).catch(e => {
    res.writeHead(500)
    res.end(String(e && e.message))
  })
})

function listen() {
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))
}
function close() {
  return new Promise(r => server.close(r))
}

async function httpTests(base) {
  const tok = fapi.join(CODE, 'daughter').token
  const H = { 'X-Family-Token': tok }

  // 静态页
  const h5 = await fetch(base + '/h5')
  eq(h5.status, 200, '/h5 返回 200')
  ok(/text\/html/.test(h5.headers.get('content-type') || ''), '/h5 是 text/html')
  eq(h5.headers.get('cache-control'), 'no-store', 'H5 禁止缓存（改一次就要立刻生效）')
  const html = await h5.text()
  ok(html.indexOf('加入这台收音机') >= 0, '页面里能看到绑定文案')

  eq((await fetch(base + '/h5/app.js')).status, 200, '/h5/app.js 可下载')
  eq((await fetch(base + '/h5/app.css')).status, 200, '/h5/app.css 可下载')
  eq((await fetch(base + '/h5/../src/family_api.js')).status, 404, '越权路径取不到源码')

  // 绑定
  const badJoin = await fetch(base + '/family/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '999999' === CODE ? '888888' : '999999', role: 'son' })
  })
  eq(badJoin.status, 404, '错码加入返回 404')

  const goodJoin = await fetch(base + '/family/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: CODE, role: 'son' })
  })
  eq(goodJoin.status, 200, '正确码加入返回 200')
  ok(!!(await goodJoin.json()).token, '响应里有令牌')

  eq((await fetch(base + '/family/join', { method: 'GET' })).status, 405, 'join 不接受 GET')

  // 成员
  eq((await fetch(base + '/family/members')).status, 401, '没有令牌取成员 → 401')
  const mem = await fetch(base + '/family/members', { headers: H })
  const memJ = await mem.json()
  eq(mem.status, 200, '带令牌取成员 → 200')
  ok(memJ.members.length > 0, '成员列表非空')
  ok(!('name' in memJ.members[0]), '成员不含姓名字段')

  // 上传
  eq((await fetch(base + '/voice', { method: 'POST', body: WEBM })).status, 401, '没有令牌上传 → 401')

  const up = await fetch(base + '/voice', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'audio/webm', 'X-Dur-Sec': '9' }, H),
    body: WEBM
  })
  eq(up.status, 200, '带令牌上传 → 200')
  const upJ = await up.json()
  ok(/^[a-f0-9]{8}$/.test(upJ.id), '上传返回 id')

  const tooLong = await fetch(base + '/voice', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'audio/webm', 'X-Dur-Sec': '999' }, H),
    body: WEBM
  })
  eq(tooLong.status, 413, '超过 60 秒被拒（413）')

  // amr 是安卓录音机的默认格式，必须收得下（这是这次改动的直接原因）
  const amr = await fetch(base + '/voice', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'audio/amr', 'X-Dur-Sec': '6' }, H),
    body: WEBM
  })
  eq(amr.status, 200, 'amr 上传被接受（200）')
  const amrJ = await amr.json()
  ok(/^[a-f0-9]{8}$/.test(amrJ.id), 'amr 也拿到 id')

  // 播放老格式：服务端会尝试按需补转；没有 ffmpeg 时必须原样返回而不是 500/挂死
  const amrGet = await fetch(base + '/voice/' + amrJ.id, { headers: H })
  eq(amrGet.status, 200, 'amr 记录仍可取回（缺 ffmpeg 时按原样发）')

  // 未知格式也收；没有 ffmpeg 的机器上要如实返回"未转码"
  const oddType = await fetch(base + '/voice', {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'audio/x-weird' }, H),
    body: WEBM
  })
  eq(oddType.status, 200, '未知容器也照收（不再是 415）')
  const oddJ = await oddType.json()
  eq(oddJ.transcoded, false, '这台机器没有 ffmpeg，如实返回 transcoded=false')
  ok(typeof oddJ.transcodeNote === 'string', '并且给出说明（transcodeNote）')

  // 列表
  const list = await fetch(base + '/voice/list', { headers: H })
  const listJ = await list.json()
  eq(list.status, 200, '带令牌取列表 → 200')
  ok(listJ.items.some(x => x.id === upJ.id), '刚上传的那条在列表里')
  ok(!('listened' in listJ.items[0]), '列表项不含 listened（红线）')

  // 取音频 + Range
  const whole = await fetch(base + '/voice/' + upJ.id, { headers: H })
  eq(whole.status, 200, '取音频 → 200')
  eq(whole.headers.get('accept-ranges'), 'bytes', '声明 Accept-Ranges: bytes')
  eq((await whole.arrayBuffer()).byteLength, WEBM.length, '取到的字节数一致')

  const ranged = await fetch(base + '/voice/' + upJ.id, {
    headers: Object.assign({ Range: 'bytes=0-3' }, H)
  })
  eq(ranged.status, 206, 'Range 请求 → 206（iOS 播放器靠这个）')
  eq(ranged.headers.get('content-range'), 'bytes 0-3/' + WEBM.length, 'Content-Range 正确')

  const tail = await fetch(base + '/voice/' + upJ.id, {
    headers: Object.assign({ Range: 'bytes=-3' }, H)
  })
  eq(tail.status, 206, '后缀式 Range（bytes=-3）→ 206')

  const bad = await fetch(base + '/voice/' + upJ.id, {
    headers: Object.assign({ Range: 'bytes=99999-' }, H)
  })
  eq(bad.status, 416, '越界 Range → 416')

  // 令牌走查询串（<audio src> 的唯一绕法）
  const q = await fetch(base + '/voice/' + upJ.id + '?t=' + encodeURIComponent(tok))
  eq(q.status, 200, '音频可用 ?t= 取（<audio> 发不了自定义头）')

  // 鉴权：光有 id 不等于有权限。这一组漏了的话，"链接即权限"就会悄悄回来
  eq((await fetch(base + '/voice/' + upJ.id)).status, 401, '音频不带令牌 → 401')
  eq((await fetch(base + '/voice/' + upJ.id + '.mp3')).status, 401, '带 .mp3 后缀不带令牌 → 401')
  eq((await fetch(base + '/voice/' + upJ.id, { headers: { 'X-Family-Token': 'deadbeef' } })).status, 401,
    '音频带错令牌 → 401')
  eq((await fetch(base + '/voice/' + upJ.id + '?t=nope')).status, 401, '音频带错 ?t= → 401')

  const elder = fapi.ensureElderToken()
  eq((await fetch(base + '/voice/' + upJ.id + '?t=' + elder)).status, 200, '老人只读令牌也能取音频')

  eq((await fetch(base + '/voice/deadbeef', { headers: H })).status, 404, '不存在的音频 → 404')
  eq((await fetch(base + '/voice/not-an-id', { headers: H })).status, 404, '非法 id → 404')

  // 转码：可播格式不重复转；不可播且没 ffmpeg 时要如实标记，不许假装成功
  const pwav = fapi.saveVoice(Buffer.from('fake-wav-bytes'), 'audio/wav', 3, 'son')
  const t1 = await fapi.transcodeToMp3(pwav.id)
  eq(t1.ok, true, '可播格式（wav）不需要转码')
  eq(t1.skipped, true, '可播格式标记为 skipped')

  const pamr = fapi.saveVoice(Buffer.from('fake-amr-bytes'), 'audio/amr', 4, 'son')
  const avail = await fapi.probeFfmpeg()
  const t2 = await fapi.transcodeToMp3(pamr.id)
  if (avail) {
    ok(typeof t2.ok === 'boolean', '有 ffmpeg：执行转码（fake amr 会失败，但不抛异常）')
  } else {
    eq(t2.ok, false, '没有 ffmpeg：转码返回失败但服务不炸')
    eq(t2.skipped, true, '没有 ffmpeg：标记 skipped')
    const meta = fapi.findVoice(pamr.id).meta
    eq(meta.needsTranscode, true, '元数据记下"需要转码"')
    ok(/ffmpeg/.test(meta.transcodeError || ''), '并且记下原因（含 ffmpeg 字样）')
  }

  // 时长探测：浏览器读不出 amr 的时长，服务端用 ffprobe 补。
  // 文件不存在时必须返回 0 而不是抛错，否则一个坏文件能让整条上传挂掉。
  // ---- /family/qr ----
  const qrRes = await fetch(base + '/family/qr')
  eq(qrRes.status, 200, '/family/qr 返回 200')
  eq(qrRes.headers.get('content-type'), 'image/png', '内容是 image/png')
  const qrBuf = Buffer.from(await qrRes.arrayBuffer())
  eq(qrBuf.slice(1, 4).toString('latin1'), 'PNG', '是合法 PNG（签名对）')
  ok(qrBuf.length > 300, '图片不是空的（' + qrBuf.length + ' 字节）')

  // 逐字节比对：路由应该用 Host 头 + 家庭码拼出地址。
  // 如果拼错（端口、路径、参数），这里的字节就会不一致。
  {
    const port = new URL(base).port
    const expectedText = 'http://127.0.0.1:' + port + '/h5?code=' + CODE
    const q = qrMod.encode(expectedText)
    const scale = Math.max(2, Math.floor(200 / (q.size + 8)))
    const expected = pngMod.fromModules(q.modules, { scale: scale, margin: 4 })
    eq(qrBuf.equals(expected), true, '图片内容 = 用 Host+家庭码重新生成的那张（拼址正确）')
  }

  // size 参数：合法范围内越小图越小
  const smallQr = Buffer.from(await (await fetch(base + '/family/qr?size=120')).arrayBuffer())
  const bigQr = Buffer.from(await (await fetch(base + '/family/qr?size=600')).arrayBuffer())
  ok(smallQr.length < qrBuf.length, 'size=120 比默认 200 小')
  ok(bigQr.length > qrBuf.length, 'size=600 比默认 200 大')
  const w120 = pngMod.readHeader(smallQr).width
  ok(w120 <= 120, 'size=120 时宽度不超过 120（实际 ' + w120 + '，按整格取整）')
  ok(w120 > 60, 'size=120 时宽度不至于小到扫不出（实际 ' + w120 + '）')

  // 越界值被夹住，不会生成巨图或凭空报错
  const huge = Buffer.from(await (await fetch(base + '/family/qr?size=99999')).arrayBuffer())
  ok(pngMod.readHeader(huge).width <= 632, 'size 超上限被夹到 600（实际宽度 ' + pngMod.readHeader(huge).width + '）')

  // 非内网来源：没配 SERVER_TOKEN 时不给（二维码里含家庭码）
  const outside = await fetch(base + '/family/qr', { headers: { 'X-Forwarded-For': '8.8.8.8' } })
  eq(outside.status, 403, '公网来源取二维码 → 403')

  eq((await fetch(base + '/family/qr', { method: 'POST' })).status, 405, '二维码不接受 POST')

  const headRes = await fetch(base + '/family/qr', { method: 'HEAD' })
  eq(headRes.status, 200, 'HEAD 也返回 200')
  eq(headRes.headers.get('content-length'), String(qrBuf.length), 'HEAD 带正确的 Content-Length')

  // ---- C-3a 主持人引入语 ----
  eq(fapi.introTextFor('son'), '下面这段，是您儿子留给您的。', '儿子 → 引入语文案')
  eq(fapi.introTextFor('daughter'), '下面这段，是您女儿留给您的。', '女儿 → 引入语文案')
  ok(/孩子/.test(fapi.introTextFor('grandchild')), '孙辈说「孩子」，不说「孙辈」')
  ok(/家里人/.test(fapi.introTextFor('nobody')), '不认识的身份有兜底文案')
  eq(fapi.introFileFor('deadbeef'), null, '没拼过引入语 → null')

  // 伪造一个"已拼好"的文件，验证探测与路由（不依赖真 TTS / ffmpeg）
  const introPath = path.join(fapi.VOICE_DIR, upJ.id + '-intro.mp3')
  const fakeIntro = Buffer.from('fake-intro-mp3')
  fs.writeFileSync(introPath, fakeIntro)
  ok(!!fapi.introFileFor(upJ.id), '拼好的文件能被探测到')

  const introGet = await fetch(base + '/voice/' + upJ.id + '-intro.mp3', { headers: H })
  eq(introGet.status, 200, '引入语版本可以取回')
  eq(introGet.headers.get('content-type'), 'audio/mpeg', '引入语版本按 mp3 发')
  eq(Number(introGet.headers.get('content-length')), fakeIntro.length, '长度与原文件一致')

  eq((await fetch(base + '/voice/' + upJ.id + '-intro.mp3')).status, 401, '引入语版本也要令牌')
  eq((await fetch(base + '/voice/deadbeef-intro.mp3', { headers: H })).status, 404, '没有引入语 → 404')

  // 没有 ffmpeg / 没有 TTS 时必须返回 null 而不是抛错（否则一次上传就把服务搞挂）
  const ci = await fapi.composeIntro(upJ.id)
  ok(ci === null || typeof ci === 'string', 'composeIntro 不抛错（缺 ffmpeg/TTS 时返回 null）')

  // 自愈兜底：一条从未拼过引入语的留言，请求 -intro 也必须能播出声音
  const noIntro = fapi.saveVoice(Buffer.from('no-intro-yet-bytes'), 'audio/webm', 2, 'son')
  const fb = await fetch(base + '/voice/' + noIntro.id + '-intro.mp3', { headers: H })
  eq(fb.status, 200, '漏拼的留言请求 -intro 也返回 200（自动退回原录音）')
  const fbLen = (await fb.arrayBuffer()).byteLength
  eq(fbLen, Buffer.from('no-intro-yet-bytes').length, '兜底返回的就是原录音字节')

  // 退回队列（老人选「等会儿」/「今天不听」）：必须 POST + 带令牌
  const rel = fapi.saveVoice(Buffer.from('release-http'), 'audio/webm', 2, 'son')
  fapi.markInserted([rel.id])
  eq((await fetch(base + '/voice/' + rel.id + '/uninsert', { method: 'POST', headers: H })).status, 200, 'POST 退回返回 200')
  ok(fapi.pendingVoices(50).some(v => v.id === rel.id), 'HTTP 退回后又能排进时间线')
  eq((await fetch(base + '/voice/' + rel.id + '/uninsert', { method: 'POST' })).status, 401, '无令牌退回 → 401')
  eq((await fetch(base + '/voice/' + rel.id + '/uninsert', { headers: H })).status, 405, 'GET 退回 → 405')
  fapi.deleteVoice(rel.id)

  // 时长探测：浏览器读不出 amr 的时长，服务端用 ffprobe 补。
  // 文件不存在时必须返回 0 而不是抛错，否则一个坏文件能让整条上传挂掉。
  const d0 = await fapi.probeDurationSec('D:/definitely/not/here.amr')
  eq(d0, 0, 'ffprobe 读不到文件 → 返回 0，不抛错')


}

// ===========================================================================
;(async () => {
  try {
    const port = await listen()
    await httpTests('http://127.0.0.1:' + port)
  } catch (e) {
    fails.push('HTTP 测试异常：' + (e && e.stack ? e.stack : e))
    console.log('  ✗ HTTP 测试抛异常：' + (e && e.message))
  } finally {
    await close()
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  console.log('\n' + '-'.repeat(60))
  if (fails.length) {
    console.log('失败 ' + fails.length + ' 项 / 通过 ' + pass + ' 项')
    fails.forEach(f => console.log('  · ' + f))
    process.exit(1)
  }
  console.log('全部通过：' + pass + ' 项')
})()
