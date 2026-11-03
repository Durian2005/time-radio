#!/usr/bin/env node
/**
 * 把密钥从项目目录搬到用户目录
 * ----------------------------
 * 搬什么：tools/.secrets.json  →  %APPDATA%\time-machine\secrets.json
 * 为什么：密钥留在项目目录里，打包/拷贝/误提交就等于泄露；而 SecretKey 只在
 *         创建时显示一次，丢了只能重建。
 *
 * 这个脚本**不删除任何东西**：
 *   旧文件被 move 到用户目录下带时间戳的备份（secrets.legacy-*.bak），
 *   确认新位置能用之后再自己删备份。
 *
 * 顺便做一件一次性的事：如果配置里没有 server.token，就生成一个。
 * 那个 token 是 /tts 的局域网口令（本机 127.0.0.1 调用不需要）。
 *
 * 用法：
 *   node tools/migrate_secrets.js           # 先看会做什么（不改）
 *   node tools/migrate_secrets.js --yes     # 真的搬
 */

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const config = require('./config')

const CONFIRM = process.argv.includes('--yes')
const LEGACY = config.legacySecretsFile()
const TARGET = config.userSecretsFile()
const DIR = config.userDir()

function readJson(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { return null }
}

function main() {
  console.log('项目内旧文件  ' + LEGACY + (fs.existsSync(LEGACY) ? '  （存在）' : '  （不存在）'))
  console.log('用户目录目标  ' + TARGET + (fs.existsSync(TARGET) ? '  （已存在，会合并）' : '  （将新建）'))
  console.log('')

  const old = fs.existsSync(LEGACY) ? readJson(LEGACY) : null
  if (fs.existsSync(LEGACY) && !old) {
    console.error('✗ 旧文件存在但解析不了，先手工检查 JSON 格式')
    process.exit(1)
  }

  const cur = fs.existsSync(TARGET) ? readJson(TARGET) : null
  if (fs.existsSync(TARGET) && !cur) {
    console.error('✗ 目标文件存在但解析不了，先手工检查：' + TARGET)
    process.exit(1)
  }

  if (!old && !cur) {
    console.log('两边都没有密钥。想用 TTS，请先复制 tools/.secrets.example.json 到')
    console.log('  ' + TARGET)
    console.log('再填 tencent.secretId / tencent.secretKey。')
    process.exit(0)
  }

  // 合并：目标已有的一律不动，只补旧文件里有而目标没有的
  const merged = JSON.parse(JSON.stringify(cur || {}))
  let filled = 0
  if (old) {
    for (const k of Object.keys(old)) {
      if (!(k in merged)) { merged[k] = old[k]; filled++; continue }
      if (old[k] && typeof old[k] === 'object' && !Array.isArray(old[k])) {
        for (const k2 of Object.keys(old[k])) {
          if (merged[k][k2] === undefined || merged[k][k2] === '') {
            merged[k][k2] = old[k][k2]
            filled++
          }
        }
      }
    }
  }

  const needToken = !(merged.server && merged.server.token)
  if (needToken) {
    merged.server = Object.assign({}, merged.server, {
      token: crypto.randomBytes(16).toString('hex'),
      _说明: '局域网访问 /tts 用的口令。本机 127.0.0.1 调用不需要它。改完存盘即生效，不用重启。'
    })
  }

  const hasId = !!(merged.tencent && merged.tencent.secretId)
  const hasKey = !!(merged.tencent && merged.tencent.secretKey)
  console.log('腾讯云密钥    ' + (hasId && hasKey ? '两项齐全' : '不完整（缺 ' + [!hasId && 'secretId', !hasKey && 'secretKey'].filter(Boolean).join(' / ') + '）'))
  console.log('补齐字段      ' + filled + ' 个')
  console.log('局域网口令    ' + (needToken ? '将新生成一个（仅显示长度）' : '已有，保持不动'))
  console.log('')

  if (!CONFIRM) {
    console.log('以上只是预演，什么都没做。')
    console.log('确认要搬，重跑：  node tools/migrate_secrets.js --yes')
    console.log('')
    console.log('搬完旧文件不会被删，会改名成：')
    console.log('  ' + path.join(DIR, 'secrets.legacy-' + stamp() + '.bak'))
    return
  }

  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(TARGET, JSON.stringify(merged, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })

  // 写完立刻读回来比一遍，别在"以为搬好了"的时候把旧文件挪走
  const back = readJson(TARGET)
  const ok = back &&
    JSON.stringify(back.tencent || {}) === JSON.stringify(merged.tencent || {}) &&
    JSON.stringify(back.llm || {}) === JSON.stringify(merged.llm || {})
  if (!ok) {
    console.error('✗ 写入后校验失败，旧文件保持原位，请手工处理')
    process.exit(1)
  }
  console.log('✓ 已写入并校验：' + TARGET)

  if (fs.existsSync(LEGACY)) {
    const bak = path.join(DIR, 'secrets.legacy-' + stamp() + '.bak')
    try {
      fs.renameSync(LEGACY, bak)
      console.log('✓ 旧文件已移出项目目录 → ' + bak)
      console.log('  （没有删除；确认新位置一切正常后，这个 .bak 可以自己删掉）')
    } catch (e) {
      console.error('✗ 旧文件挪不动（' + e.message + '），请手工删除 ' + LEGACY)
    }
  }

  console.log('')
  console.log('下一步：')
  console.log('  1. 重启 tts_server 与调度器（它们每次请求都会重读配置，但启动日志要重启才更新）')
  console.log('  2. 手机/别的设备访问 /tts 时会要求口令，本机 127.0.0.1 不受影响')
}

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes())
}

main()
