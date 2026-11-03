#!/usr/bin/env node
/**
 * 腾讯云语音合成接入层（TextToVoice）
 * ----------------------------------
 * 为什么用它替代 edge-tts：edge-tts 走微软境外节点，实测首包 1.08–1.49 秒，
 * 而且那 1 秒几乎全是跨境 WSS 握手，跟文本长短无关（1 个字也要 1654ms）。
 * 腾讯云国内节点 RTT 30–60ms，同样的文本能到 300–600ms。
 *
 * 不装官方 SDK：只用 Node 内置 https + crypto 实现 TC3-HMAC-SHA256 签名，
 * 少一层依赖，出错时也看得见每一行在做什么。
 *
 * 密钥来源（优先级从高到低）
 *   1. 环境变量 TENCENT_SECRET_ID / TENCENT_SECRET_KEY
 *   2. secrets.json 里的 tencent.secretId / secretKey
 *      （位置：%APPDATA%\time-machine\secrets.json，见 tools/config.js；
 *        旧的 tools/.secrets.json 仍兼容，但只作兜底并会打警告）
 *
 * ⚠ 只需要 SecretId + SecretKey。AppID 不参与 TC3 签名，模板里留着只是备用。
 * ⚠ SecretKey 只在新建密钥时显示一次，丢了只能删了重建。
 */

const https = require('https')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const config = require('./config')

const HOST = 'tts.tencentcloudapi.com'
const SERVICE = 'tts'
const VERSION = '2019-08-23'
const ACTION = 'TextToVoice'
// 官方单次上限 150 字（汉字/字母/标点各算 1 个）。留 10 字余量，
// 免得贴边被服务端判超长——这个错误码很反直觉，会让人以为是密钥问题。
const MAX_CHARS = 140

// 精品音色只支持 8k / 16k 采样率，传 24k 会直接报错。
// 大模型音色和超自然音色才支持 24k。默认 16k：
// 我们的音效链本来就要低通到 3400Hz，16k 完全够，还省一半带宽。
const DEFAULT_SAMPLE_RATE = 16000

function findFfmpeg() {
  const candidates = [
    process.env.FFMPEG_BIN,
    'E:\\ffmpeg\\bin\\ffmpeg.exe',
    'E:/ffmpeg/bin/ffmpeg.exe',
    'ffmpeg'
  ].filter(Boolean)
  for (const p of candidates) {
    try {
      const r = spawnSync(p, ['-version'], { stdio: 'ignore', timeout: 5000 })
      if (r.status === 0) return p
    } catch (e) {}
  }
  return null
}
const FFMPEG = findFfmpeg()

// ---------- 密钥 ----------

function loadSecrets() {
  const envId = process.env.TENCENT_SECRET_ID
  const envKey = process.env.TENCENT_SECRET_KEY
  let cfg = {}

  // 位置由 config.js 决定：用户目录优先，仓库内的旧文件兜底（会打警告）
  const j = config.loadRaw()
  if (j) {
    cfg = j.tencent || {}
    cfg._llm = j.llm || null
  }

  if (envId) cfg.secretId = envId
  if (envKey) cfg.secretKey = envKey

  if (!cfg.secretId || !cfg.secretKey) return null
  return {
    secretId: cfg.secretId,
    secretKey: cfg.secretKey,
    appId: cfg.appId || '',
    region: cfg.region || 'ap-guangzhou',
    // 101013 智辉 / 新闻男声 / 精品音色 —— 官方列表里最接近"播音腔"的一档，
    // 且属于 800 万字符的免费包覆盖范围。
    ttsVoiceType: Number(cfg.ttsVoiceType || 101013),
    speechRate: cfg.speechRate != null ? Number(cfg.speechRate) : -0.1,
    sampleRate: Number(cfg.sampleRate || DEFAULT_SAMPLE_RATE),
    llm: cfg._llm || null
  }
}

function hasCreds() {
  return !!loadSecrets()
}

// ---------- TC3 签名 ----------

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex')
}

function hmac(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest()
}

function buildAuthorization(cfg, payload, timestamp) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
  const canonicalHeaders =
    'content-type:application/json; charset=utf-8\n' +
    `host:${HOST}\n` +
    `x-tc-action:${ACTION.toLowerCase()}\n`
  const signedHeaders = 'content-type;host;x-tc-action'
  // 顺序固定：方法 / 路径 / 查询串 / 头部 / 签名头列表 / 载荷哈希
  const canonicalRequest = [
    'POST', '/', '', canonicalHeaders, signedHeaders, sha256hex(payload)
  ].join('\n')

  const scope = `${date}/${SERVICE}/tc3_request`
  const stringToSign = [
    'TC3-HMAC-SHA256', String(timestamp), scope, sha256hex(canonicalRequest)
  ].join('\n')

  const kDate = hmac('TC3' + cfg.secretKey, date)
  const kService = hmac(kDate, SERVICE)
  const kSigning = hmac(kService, 'tc3_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')

  return `TC3-HMAC-SHA256 Credential=${cfg.secretId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`
}

// ---------- 单次请求 ----------

function requestOnce(cfg, text, voiceType) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      Text: text,
      SessionId: crypto.randomBytes(16).toString('hex'),
      VoiceType: voiceType || cfg.ttsVoiceType,
      Speed: cfg.speechRate,
      Volume: 0,
      ProjectId: 0,
      ModelType: 1,
      PrimaryLanguage: 1,
      SampleRate: cfg.sampleRate || DEFAULT_SAMPLE_RATE,
      Codec: 'mp3'
    })

    const timestamp = Math.floor(Date.now() / 1000)
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Host': HOST,
      'X-TC-Action': ACTION,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Version': VERSION,
      'X-TC-Region': cfg.region,
      'Authorization': buildAuthorization(cfg, body, timestamp),
      'Content-Length': Buffer.byteLength(body)
    }

    const req = https.request(
      { host: HOST, path: '/', method: 'POST', headers, timeout: 20000 },
      res => {
        const buf = []
        res.on('data', c => buf.push(c))
        res.on('end', () => {
          const raw = Buffer.concat(buf).toString('utf8')
          let j
          try {
            j = JSON.parse(raw)
          } catch (e) {
            return reject(new Error('返回不是 JSON（HTTP ' + res.statusCode + '）：' + raw.slice(0, 200)))
          }
          const r = j.Response || {}
          if (r.Error) {
            return reject(new Error(`${r.Error.Code}: ${r.Error.Message}`))
          }
          if (!r.Audio) {
            return reject(new Error('返回里没有 Audio 字段'))
          }
          resolve({
            buf: Buffer.from(r.Audio, 'base64'),
            requestId: r.RequestId || ''
          })
        })
      }
    )

    req.on('timeout', () => req.destroy(new Error('请求超时（20s）')))
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

// ---------- 分段 ----------

/**
 * 按句切分，保证每段 <= max。
 * 不能按字数硬切：硬切会把人名、数字、"一九四九年"这种词切断，
 * 合成出来就是两个错读的片段拼在一起。
 */
function splitText(text, max) {
  const clean = String(text).replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return [clean]

  // 在句末标点后断开（保留标点本身）
  const sentences = clean.split(/(?<=[。！？；…!?;])/).filter(s => s.trim())
  const out = []
  let cur = ''

  for (const s of sentences) {
    if ((cur + s).length <= max) {
      cur += s
      continue
    }
    if (cur) {
      out.push(cur)
      cur = ''
    }
    if (s.length <= max) {
      cur = s
      continue
    }
    // 单句本身就超长（比如整段没标点），只能退化成按逗号切，再不行硬切
    const parts = s.split(/(?<=[，,、])/).filter(Boolean)
    let seg = ''
    for (const p of parts) {
      if ((seg + p).length <= max) {
        seg += p
        continue
      }
      if (seg) out.push(seg)
      if (p.length <= max) {
        seg = p
      } else {
        for (let i = 0; i < p.length; i += max) out.push(p.slice(i, i + max))
        seg = ''
      }
    }
    cur = seg
  }
  if (cur) out.push(cur)
  return out.length ? out : [clean]
}

// ---------- 多段拼接 ----------

function concatMp3(buffers) {
  if (buffers.length === 1) return buffers[0]
  if (!FFMPEG) {
    // 没有 ffmpeg 时的降级：同编码参数下直接字节拼接，
    // 大多数播放器能播，代价是接缝处可能有极轻微的咔声。
    return Buffer.concat(buffers)
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-join-'))
  try {
    const list = []
    buffers.forEach((b, i) => {
      const f = path.join(dir, `p${i}.mp3`)
      fs.writeFileSync(f, b)
      list.push(`file 'p${i}.mp3'`)
    })
    const listFile = path.join(dir, 'list.txt')
    fs.writeFileSync(listFile, list.join('\n'), 'utf8')

    const outFile = path.join(dir, 'out.mp3')
    const r = spawnSync(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0',
      '-i', listFile, '-c', 'copy', outFile
    ], { cwd: dir, timeout: 60000 })

    if (r.status === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
      return fs.readFileSync(outFile)
    }
    return Buffer.concat(buffers)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) {}
  }
}

// ---------- 对外 ----------

/**
 * 合成一段文本，写到 out 指定的文件。
 * @param {string} text
 * @param {{out: string, cfg?: object, voiceType?: number}} opts
 */
async function synthesize(text, opts = {}) {
  const cfg = opts.cfg || loadSecrets()
  if (!cfg) {
    const e = new Error('没有腾讯云密钥：请在 ' + config.userSecretsFile() + ' 填 tencent.secretId / secretKey')
    e.code = 'NO_CREDS'
    throw e
  }

  const out = opts.out
  if (!out) {
    const e = new Error('缺少 out 参数（输出文件路径）')
    e.code = 'BAD_ARGS'
    throw e
  }

  const t0 = Date.now()
  const chunks = splitText(text, MAX_CHARS)
  const tSplit = Date.now() - t0

  // 并发发出去：2 段和 1 段的耗时几乎一样，串行才会翻倍
  const parts = await Promise.all(chunks.map(c => requestOnce(cfg, c, opts.voiceType)))
  const tNet = Date.now() - t0

  const buf = concatMp3(parts.map(p => p.buf))
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, buf)

  return {
    file: out,
    ms: Date.now() - t0,
    splitMs: tSplit,
    netMs: tNet,
    chunks: chunks.length,
    bytes: buf.length,
    requestId: parts[0] && parts[0].requestId
  }
}

module.exports = {
  synthesize,
  splitText,
  hasCreds,
  loadSecrets,
  MAX_CHARS,
  hasFfmpeg: () => !!FFMPEG
}

// 直接跑这个文件时做一次自检
if (require.main === module) {
  (async () => {
    const cfg = loadSecrets()
    if (!cfg) {
      console.error('✗ 找不到密钥。先跑 node tools/migrate_secrets.js，再往 ' + config.userSecretsFile() + ' 里填。')
      process.exit(1)
    }
    // 只回显长度和固定前缀。SecretId 的后半段同样是凭据的一半，
    // 日志/截图一旦外流就等于缩小了爆破空间，没必要打出来。
    console.log('密钥已读到：secretId=AKID****（' + cfg.secretId.length + ' 位）  region=' + cfg.region)
    console.log('音色 VoiceType=' + cfg.ttsVoiceType + '  语速=' + cfg.speechRate +
      '  ffmpeg=' + (FFMPEG || '未找到（多段时退化为字节拼接）'))
    const text = process.argv[2] || '各位听众晚上好，这里是测试台。'
    console.log('文本 ' + text.length + ' 字，切分为 ' + splitText(text, MAX_CHARS).length + ' 段')
    const out = path.join(__dirname, '.tts-cache', 'selftest-tencent.mp3')
    try {
      const r = await synthesize(text, { out, cfg })
      console.log(`✓ 成功 ${r.ms}ms（网络 ${r.netMs}ms）${r.chunks} 段 ${r.bytes} 字节`)
      console.log('  文件 ' + r.file)
    } catch (e) {
      console.error('✗ 失败：' + e.message)
      process.exit(1)
    }
  })()
}
