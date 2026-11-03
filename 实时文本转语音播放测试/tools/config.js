#!/usr/bin/env node
/**
 * 配置读取（密钥）
 * ----------------
 * 为什么要有这一层：密钥原来放在 `tools/.secrets.json`，虽然进了 .gitignore，
 * 但它仍然在**项目目录里**。一旦把整个文件夹打包发给别人、传网盘、或者误提交，
 * 密钥就跟着走了；而 SecretKey 只在创建时显示一次，丢了只能重建。
 *
 * 所以查找顺序改成（先命中先用）：
 *   1. 环境变量（CI / 临时覆盖）
 *   2. 用户目录 %APPDATA%\time-machine\secrets.json   ← 正式位置，项目目录之外
 *   3. 旧的 tools/.secrets.json                      ← 兼容，只警告不报错
 *
 * 迁移用：node tools/migrate_secrets.js（会把第 3 项搬到第 2 项并留一份备份）
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const DIR_NAME = 'time-machine'

function userDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), '.config')
  return path.join(base, DIR_NAME)
}

function userSecretsFile() {
  return path.join(userDir(), 'secrets.json')
}

function legacySecretsFile() {
  return path.join(__dirname, '.secrets.json')
}

let warned = false

/**
 * 读出整份配置对象；读不到返回 null（调用方自己决定怎么降级）。
 * 每次调用都重新读盘：填完密钥不用重启服务，这是刻意保留的行为。
 */
function loadRaw() {
  const f = userSecretsFile()
  if (fs.existsSync(f)) {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'))
    } catch (e) {
      console.error('[配置] 读不了 ' + f + '：' + e.message)
      return null
    }
  }

  const old = legacySecretsFile()
  if (fs.existsSync(old)) {
    if (!warned) {
      warned = true
      console.warn('[配置] 正在用仓库内的 tools/.secrets.json —— 这个位置不安全。')
      console.warn('       跑一次 node tools/migrate_secrets.js 把它搬到 ' + f)
    }
    try {
      return JSON.parse(fs.readFileSync(old, 'utf8'))
    } catch (e) {
      return null
    }
  }

  return null
}

module.exports = { userDir, userSecretsFile, legacySecretsFile, loadRaw }
