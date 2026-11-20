#!/usr/bin/env node
/**
 * 华为云语音交互服务（SIS）语音合成接入层
 * ----------------------------------------
 * 与 tts_tencent.js 保持同一套调用签名与返回结构，
 * 这样 tts_server.js 只需要换引擎，不必改上层的重试、缓存与回退逻辑。
 *
 * 接口：POST https://{endpoint}/v1/{project_id}/tts
 *   - 文本上限 500 字符（这里留 20 字余量，按 480 切）
 *   - config.audio_format = mp3，sample_rate = 16000
 *   - 响应 result.data 是 base64 音频
 *
 * 鉴权：AK/SK 签名（SDK-HMAC-SHA256）。只需要 ak / sk / projectId。
 *   - 签名时 CanonicalURI 必须以 "/" 结尾，实际请求可以不带（官方签名指南）
 *   - X-Sdk-Date 与服务器时间偏差超过 15 分钟会被 API 网关拒绝，ECS 必须开 NTP
 *
 * 凭据来源（优先级从高到低）
 *   1. 环境变量 HUAWEI_AK / HUAWEI_SK / HUAWEI_PROJECT_ID（以及 REGION/ENDPOINT/PROPERTY）
 *   2. secrets.json 里的 huawei.*（位置见 src/config.js，在项目目录之外）
 *
 * 不装华为 SDK：只用 Node 内置 https + crypto 实现签名，保持零 npm 依赖。
 */

const https = require('https')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const config = require('./config')
const { splitText } = require('./tts_tencent')

const DEFAULT_REGION = 'cn-north-4'
const DEFAULT_ENDPOINT = 'sis-ext.cn-north-4.myhuaweicloud.com'
// 普通发音人里的标准男声；精品音色（如 chinese_huaxiaodong_common）按 50 字计费，
// 最终由人工试听后决定，代码只认配置。
const DEFAULT_PROPERTY = 'chinese_xiaoyu_common'
const DEFAULT_SAMPLE_RATE = 16000
// 0 是正常语速；略慢一点给老人听。腾讯那边的 -0.1 与本参数不是同一标尺。
const DEFAULT_SPEED = -50
const DEFAULT_PITCH = 0
const DEFAULT_VOLUME = 50
// 单请求超时要给腾讯留出场时间：7797 调 7788 的预算是 20s，
// 这里 7s 失败后还有约 11s 让下一级引擎完成合成。
const DEFAULT_TIMEOUT = 7000
const DEFAULT_CONCURRENCY = 3

// 官方上限 500 字符。留 20 字余量，避免贴边被服务端判超长。
const MAX_CHARS = 480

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

// ---------- 凭据 ----------

function envOr(v, fallback) {
  return v != null && v !== '' ? v : fallback
}

/**
 * 读出华为云配置；读不到返回 null。
 * 每次调用重新读盘：填完密钥不用重启 7788，和腾讯层的行为一致。
 */
function loadSecrets() {
  const j = config.loadRaw()
  const cfg = (j && j.huawei) || {}

  const ak = envOr(process.env.HUAWEI_AK, cfg.ak)
  const sk = envOr(process.env.HUAWEI_SK, cfg.sk)
  const projectId = envOr(process.env.HUAWEI_PROJECT_ID, cfg.projectId)
  if (!ak || !sk || !projectId) return null

  const sampleRate = Number(envOr(process.env.HUAWEI_SAMPLE_RATE, cfg.sampleRate || DEFAULT_SAMPLE_RATE))
  return {
    ak,
    sk,
    projectId,
    region: envOr(process.env.HUAWEI_REGION, cfg.region || DEFAULT_REGION),
    endpoint: String(envOr(process.env.HUAWEI_ENDPOINT, cfg.endpoint || DEFAULT_ENDPOINT)).replace(/^https?:\/\//, '').replace(/\/+$/, ''),
    property: envOr(process.env.HUAWEI_PROPERTY, cfg.property || DEFAULT_PROPERTY),
    sampleRate: sampleRate === 8000 ? 8000 : 16000,
    speed: Number(envOr(process.env.HUAWEI_SPEED, cfg.speed != null ? cfg.speed : DEFAULT_SPEED)),
    pitch: Number(cfg.pitch != null ? cfg.pitch : DEFAULT_PITCH),
    volume: Number(cfg.volume != null ? cfg.volume : DEFAULT_VOLUME),
    timeout: Number(cfg.timeout || DEFAULT_TIMEOUT),
    concurrency: Number(cfg.concurrency || DEFAULT_CONCURRENCY)
  }
}

function hasCreds() {
  return !!loadSecrets()
}

// ---------- 签名 ----------

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex')
}

function hmacHex(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex')
}

function xSdkDate(d) {
  // ISO8601 UTC：YYYYMMDDTHHMMSSZ
  return (d || new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

/**
 * 规范请求。单独拿出来是为了能拿官方示例做离线对比：
 * 官方示例的 HashedCanonicalRequest = b25362e603ee30f4f25e7858e8a7160fd36e803bb2dfe206278659d71a9bcd7a
 */
function buildCanonicalRequest(method, canonicalUri, query, headers, payload) {
  const names = Object.keys(headers).map(h => h.toLowerCase()).sort()
  const canonicalHeaders = names.map(n => {
    const raw = headers[Object.keys(headers).find(k => k.toLowerCase() === n)]
    return n + ':' + String(raw).trim() + '\n'
  }).join('')
  const signedHeaders = names.join(';')
  return [
    method,
    canonicalUri,
    query || '',
    canonicalHeaders,
    signedHeaders,
    sha256hex(payload == null ? '' : payload)
  ].join('\n')
}

function buildAuthorization(cfg, payload, sdkDate, uriPath, headers) {
  const bodyHash = sha256hex(payload)
  const canonical = buildCanonicalRequest(
    'POST',
    // 计算签名时 URI 必须以 "/" 结尾；发送请求时可以不结尾。
    uriPath.endsWith('/') ? uriPath : uriPath + '/',
    '',
    headers,
    payload
  )
  const stringToSign = ['SDK-HMAC-SHA256', sdkDate, sha256hex(canonical)].join('\n')
  const signature = hmacHex(cfg.sk, stringToSign)
  const signedHeaders = Object.keys(headers).map(h => h.toLowerCase()).sort().join(';')
  return {
    authorization: `SDK-HMAC-SHA256 Access=${cfg.ak}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    canonical,
    bodyHash
  }
}

// ---------- 单次请求 ----------

function endpointParts(endpoint) {
  const m = /^([^:]+)(?::(\d+))?$/.exec(endpoint)
  return {
    hostname: m ? m[1] : endpoint,
    port: m && m[2] ? Number(m[2]) : 443
  }
}

function requestOnce(cfg, text) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      text,
      config: {
        audio_format: 'mp3',
        sample_rate: String(cfg.sampleRate),
        property: cfg.property,
        speed: cfg.speed,
        pitch: cfg.pitch,
        volume: cfg.volume
      }
    })

    const uriPath = `/v1/${cfg.projectId}/tts`
    const sdkDate = xSdkDate()
    const contentType = 'application/json;charset=UTF-8'
    const signHeaders = {
      'content-type': contentType,
      host: cfg.endpoint,
      'x-sdk-date': sdkDate
    }
    const { authorization } = buildAuthorization(cfg, payload, sdkDate, uriPath, signHeaders)
    const ep = endpointParts(cfg.endpoint)

    const headers = {
      'Content-Type': contentType,
      'Host': cfg.endpoint,
      'X-Sdk-Date': sdkDate,
      'Authorization': authorization,
      'Content-Length': Buffer.byteLength(payload)
    }

    const req = https.request(
      { hostname: ep.hostname, port: ep.port, path: uriPath, method: 'POST', headers, timeout: cfg.timeout },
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

          if (j.error_code || j.error_msg) {
            const e = new Error(`${j.error_code || 'SIS.UNKNOWN'}: ${j.error_msg || '未知错误'}`)
            e.code = j.error_code || 'SIS.UNKNOWN'
            return reject(e)
          }
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode}：${raw.slice(0, 200)}`))
          }
          const data = j.result && j.result.data
          if (!data) {
            return reject(new Error('返回里没有 result.data'))
          }
          resolve({
            buf: Buffer.from(data, 'base64'),
            requestId: j.trace_id || ''
          })
        })
      }
    )

    req.on('timeout', () => req.destroy(new Error(`请求超时（${cfg.timeout}ms）`)))
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

// ---------- 多段拼接（与腾讯层同策略） ----------

function concatMp3(buffers) {
  if (buffers.length === 1) return buffers[0]
  if (!FFMPEG) return Buffer.concat(buffers)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-hw-join-'))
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

// ---------- 并发限流 ----------

/**
 * SIS 有并发/QPS 限制，长稿切段后不能无限并发。
 * 这里按 concurrency 派发，任一失败就停止再派新任务，避免继续烧额度。
 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  let failed = null

  async function worker() {
    while (true) {
      if (failed) return
      const i = next++
      if (i >= items.length) return
      try {
        out[i] = await fn(items[i], i)
      } catch (e) {
        failed = e
        throw e
      }
    }
  }

  const n = Math.max(1, Math.min(limit || 1, items.length))
  await Promise.all(Array.from({ length: n }, () => worker()))
  return out
}

// ---------- 对外 ----------

/**
 * 合成一段文本，写到 out 指定的文件。
 * @param {string} text
 * @param {{out: string, cfg?: object, property?: string, speed?: number, maxChars?: number}} opts
 */
async function synthesize(text, opts = {}) {
  const cfg = opts.cfg || loadSecrets()
  if (!cfg) {
    const e = new Error('没有华为云凭据：请在 ' + config.userSecretsFile() + ' 填 huawei.ak / sk / projectId')
    e.code = 'NO_CREDS'
    throw e
  }

  const out = opts.out
  if (!out) {
    const e = new Error('缺少 out 参数（输出文件路径）')
    e.code = 'BAD_ARGS'
    throw e
  }

  const useCfg = {
    ...cfg,
    property: opts.property || cfg.property,
    speed: opts.speed != null ? opts.speed : cfg.speed
  }
  const maxChars = opts.maxChars || MAX_CHARS

  const t0 = Date.now()
  const chunks = splitText(text, maxChars)
  const tSplit = Date.now() - t0

  const parts = await mapLimit(chunks, useCfg.concurrency, c => requestOnce(useCfg, c))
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
  hasFfmpeg: () => !!FFMPEG,
  // 供离线对比官方签名示例 / 线上排障用，不属于业务调用面
  buildCanonicalRequest,
  buildAuthorization,
  xSdkDate
}

// 直接跑这个文件时做一次自检
if (require.main === module) {
  (async () => {
    const cfg = loadSecrets()
    if (!cfg) {
      console.error('✗ 找不到华为云凭据。请在 ' + config.userSecretsFile() + ' 增加 huawei 段：')
      console.error('  { "ak": "...", "sk": "...", "projectId": "..." }')
      console.error('  也可以临时用环境变量 HUAWEI_AK / HUAWEI_SK / HUAWEI_PROJECT_ID。')
      process.exit(1)
    }
    // 只回显区域、端点、音色；AK/SK 不打印。
    console.log('凭据已读到：region=' + cfg.region + '  endpoint=' + cfg.endpoint + '  projectId 已配置')
    console.log('音色 property=' + cfg.property + '  采样率=' + cfg.sampleRate +
      '  语速=' + cfg.speed + '  ffmpeg=' + (FFMPEG || '未找到（多段时退化为字节拼接）'))

    const text = process.argv[2] || '各位听众晚上好，这里是测试台。'
    console.log('文本 ' + text.length + ' 字，切分为 ' + splitText(text, MAX_CHARS).length + ' 段')
    const out = path.join(__dirname, '.tts-cache', 'selftest-huawei.mp3')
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