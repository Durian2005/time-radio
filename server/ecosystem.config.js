// pm2 编排：先起 7788，再起 7797。7799 媒体探针不参与正式链路，默认不启动。
// 用法（在 server/ 目录下）：pm2 start ecosystem.config.js && pm2 logs
const path = require('path')

const common = {
  cwd: __dirname,
  exec_mode: 'fork',
  max_memory_restart: '300M',
  env: { NODE_ENV: 'production' }
}

module.exports = {
  apps: [
    { ...common, name: 'tm-tts', script: path.join('src', 'tts_server.js'), args: '7788' },
    { ...common, name: 'tm-scheduler', script: path.join('src', 'gen_scheduler.js'), args: '7797' }
  ]
}
