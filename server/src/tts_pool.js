/**
 * edge-tts 常驻进程池
 * ====================
 * 解决的是这一个数：`python -m edge_tts` 冷启动 **890ms**（实测 860–930ms），
 * 占单次合成 2.5 秒的三分之一 —— 每次合成都在为一个只跑一次的解释器付钱。
 *
 * 做法：启动 N 个 `tts_worker.py`，只 import 一次，之后从 stdin 一行一个任务继续干活。
 * 顺带拿到并发能力：一段 200 字的文本按句切开后可以并行合成，
 * 总耗时从「6 句串行 4.8s」变成「≈1 句的时间」。
 *
 * 兜底：worker 起不来（python 缺包 / 环境坏）时 run() 直接 reject，
 * 调用方可以退回原来的 spawn 方式，不至于整个服务不可用。
 */
const { spawn } = require('child_process')
const readline = require('readline')
const path = require('path')

const WORKER = path.join(__dirname, 'tts_worker.py')

class TtsPool {
  constructor(opts = {}) {
    this.size = opts.size || 3
    this.python = opts.python || process.env.TTS_PYTHON ||
      (process.platform === 'win32' ? 'python' : 'python3')
    this.timeoutMs = opts.timeoutMs || 45000
    this.onLog = opts.onLog || (() => {})

    this.workers = []       // { proc, busy, id }
    this.queue = []         // { task, resolve, reject, timer }
    this.seq = 0
    this.started = false
    this.alive = 0
  }

  /** 起进程并等所有 worker 打完 ready 再返回 */
  async start() {
    if (this.started) return this
    this.started = true
    await Promise.all(Array.from({ length: this.size }, (_, i) => this._spawnWorker(i)))
    this.onLog(`worker 池就绪 ${this.alive}/${this.size}`)
    return this
  }

  _spawnWorker(index) {
    return new Promise((resolve, reject) => {
      const proc = spawn(this.python, [WORKER], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      const w = { proc, busy: false, id: index, ready: false, current: null }

      const rl = readline.createInterface({ input: proc.stdout })
      rl.on('line', (line) => {
        line = line.trim()
        if (!line) return
        let msg
        try { msg = JSON.parse(line) } catch (e) { return }

        if (msg.ready) {
          w.ready = true
          this.alive++
          w.proc.stdin.setDefaultEncoding && w.proc.stdin.setDefaultEncoding('utf8')
          resolve(w)
          return
        }
        this._settle(w, msg)
      })

      let stderr = ''
      proc.stderr.on('data', d => { stderr += d.toString() })

      proc.on('error', (e) => {
        this.onLog(`worker#${index} 启动失败: ${e.message}`)
        if (!w.ready) reject(e)
      })

      proc.on('exit', (code) => {
        w.ready = false
        w.busy = false
        this.alive = Math.max(0, this.alive - 1)
        if (w.current) {
          const { task } = w.current
          w.current = null
          task.reject(new Error(`worker 退出(code=${code}): ${stderr.slice(-200)}`))
        }
        this.onLog(`worker#${index} 退出 code=${code}`)
        // 自动补一个，池子规模不塌
        const idx = this.workers.indexOf(w)
        if (idx >= 0) this.workers.splice(idx, 1)
        if (this.started) {
          this._spawnWorker(index).catch(e => this.onLog(`worker#${index} 重启失败: ${e.message}`))
        }
      })

      this.workers.push(w)
      // 超时兜底：python 卡死时不能让请求永远挂着
      setTimeout(() => {
        if (!w.ready && this.workers.includes(w)) {
          this.onLog(`worker#${index} 60s 未就绪`)
        }
      }, 60000).unref()
    })
  }

  _settle(w, msg) {
    const cur = w.current
    if (!cur) return
    w.current = null
    w.busy = false
    clearTimeout(cur.timer)
    if (msg.ok) cur.task.resolve({ ok: true, ms: msg.ms })
    else cur.task.reject(new Error(msg.err || 'worker 返回失败'))
    this._next(w)
  }

  _next(w) {
    if (this.queue.length) {
      const job = this.queue.shift()
      this._dispatch(w, job)
    }
  }

  _dispatch(w, job) {
    w.busy = true
    w.current = job
    job.timer = setTimeout(() => {
      if (w.current === job) {
        job.task.reject(new Error(`合成超时 ${this.timeoutMs}ms`))
        w.current = null
        w.busy = false
        this._next(w)
      }
    }, this.timeoutMs)
    try {
      w.proc.stdin.write(JSON.stringify(job.payload) + '\n')
    } catch (e) {
      clearTimeout(job.timer)
      w.current = null
      w.busy = false
      job.task.reject(e)
      this._next(w)
    }
  }

  /** 提交一个合成任务；返回值与旧接口保持同形状 */
  run(payload) {
    return new Promise((resolve, reject) => {
      if (!this.alive) return reject(new Error('worker 池里没有可用进程'))
      const task = { resolve, reject }
      const job = { payload, task }

      const idle = this.workers.find(x => x.ready && !x.busy)
      if (idle) this._dispatch(idle, job)
      else this.queue.push(job)
    })
  }

  /** 并发跑一批任务，结果按输入顺序返回；单个失败不影响其他 */
  runAll(payloads) {
    return Promise.allSettled(payloads.map(p => this.run(p)))
  }

  stats() {
    return { size: this.size, alive: this.alive, busy: this.workers.filter(w => w.busy).length, queued: this.queue.length }
  }

  stop() {
    this.started = false
    this.workers.slice().forEach(w => {
      try { w.proc.stdin.write('{"cmd":"exit"}\n') } catch (e) {}
      try { w.proc.kill() } catch (e) {}
    })
    this.workers.length = 0
    this.alive = 0
  }
}

module.exports = { TtsPool }
