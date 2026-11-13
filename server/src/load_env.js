// 零依赖的 .env 加载器。pm2 与手动 node 启动都能生效。
// 已有环境变量优先，.env 只补缺，方便 CI/临时覆盖。
const fs = require('fs')
const path = require('path')

const file = path.join(__dirname, '..', '.env')
if (fs.existsSync(file)) {
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const i = line.indexOf('=')
    if (i < 0) continue
    const key = line.slice(0, i).trim()
    const val = line.slice(i + 1).trim().replace(/^["']|["']$/g, '')
    if (key && process.env[key] === undefined) process.env[key] = val
  }
}
