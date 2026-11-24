# 时光机电台 · 后端（server/）

这个目录是**自包含的**：整目录拷走即可运行，不依赖仓库里的 `client/`、`docs/` 或其它上层文件。音频素材 `dist/` / `samples/` 也在这个目录里，只是没进版本库。

## 里面是什么

| 路径 | 内容 |
|---|---|
| `src/gen_scheduler.js` | **7797 段落调度器**，小程序唯一对外入口 |
| `src/tts_server.js` | 7788 TTS 合成，只被 7797 回环调用 |
| `src/tts_pool.js` + `src/tts_worker.py` | edge-tts 常驻 worker，避免每段冷启动 890ms |
| `src/tts_tencent.js` / `src/tts_huawei.js` / `src/llm.js` / `src/config.js` | 腾讯云 / 华为云 SIS TTS、LLM 文本、密钥读取 |
| `src/media_server.js` | 7799 媒体探针，仅本地实验页用，正式部署不启动 |
| `src/build_*.js` 等 | 素材生成、基准、本地演示脚本（离线用，不参与运行时） |
| `dist/` `samples/` | 音频素材，**不入库、但已随整目录交付**；只有 git clone 拿代码时才需要另附素材包 |
| `episodes/` | 时间线 json 与台本 |
| `API.md` | **接口契约**，前后端唯一约定 |
| `SERVER_HANDOFF.md` | 给部署同学的一页纸（从「拷完文件夹」开始的操作顺序） |
| `.env.example` | 环境变量模板 |
| `ecosystem.config.js` | pm2 编排（7788 → 7797） |

## 依赖关系

- **Node.js ≥ 18**。只有接 RDS / Redis 时才需要两个第三方依赖（`mysql2` / `ioredis`，版本已写死在 `package.json`），此时执行 `npm install`。**不装也能跑**：两层都会检测到依赖缺失并自动降级。
- **Python 3 + edge-tts**：`pip install -r requirements.txt`。有腾讯云密钥时会优先走腾讯云 TTS，此时 Python 可以不要。
- **ffmpeg**（可选）：多段无损拼接与素材生成用；不装会退化为字节拼接，服务仍能跑。
- 7788 与 7797 共用 `src/.tts-cache/`，**必须放在同一台机器、同一个 `server/` 目录**。

## 本地起服务

```bash
cd server
cp .env.example .env      # 然后按实际填写
npm run tts               # 终端 A，7788
npm run sched             # 终端 B，7797
```

或者用 pm2（推荐，服务器部署走这条）：

```bash
cd server
pm2 start ecosystem.config.js
pm2 logs
pm2 stop all
```

`npm start` 是 Windows 本机演示编排（`src/start_demo.js` + 两个 .bat），会打印局域网地址，Linux 上不用它。

## 环境变量

见 `.env.example`。要点：`SERVER_TOKEN` 在 `NODE_ENV=production` 时**必填**，否则 7797 拒绝启动；`TTS_PYTHON` 留空会自动探测 `python3`；密钥本体放 `~/.config/time-machine/secrets.json`，字段格式见 `src/.secrets.example.json`，**不要放进项目目录**。

`TTS_PROVIDER=huawei|tencent|edge` 决定首选引擎，默认 `tencent`，现场行为不变。选 `huawei` 时回退链是 `huawei → tencent → edge`：华为凭据缺失或调用失败都会自动落到下一级。华为凭据写在 secrets.json 的 `huawei` 段（`ak` / `sk` / `projectId`）。切默认前先跑 `node src/tts_bench.js --samples` 人工试听。`TTS_CHAIN_BUDGET_MS` 默认 18000，必须小于 7797 的 `TTS_TIMEOUT`（默认 20000）。

接 RDS / Redis 时另有 `MYSQL_*` / `REDIS_*` 非敏感项（见 `.env.example`），账号密码仍只放 secrets.json 的 `rds` / `redis` 段。

## RDS / Redis（可选，用于赛题一的华为云服务关联）

- **Redis**：合成结果缓存。key 与本地 `.tts-cache` 完全一致（`sha1(engine|voice|rate|text)`），前缀 `tts:v1:`；命中即跳过合成，并把音频写回本地文件，`/cache/<key>.mp3` 仍可取。
- **RDS(MySQL)**：只存元数据。一期一行 `episodes`，每段一行 `segments`（段序、时长、引擎、是否缓存命中、合成耗时）。

建表（可重复执行）：

```bash
mysql -h <host> -u <user> -p < sql/schema.sql
```

**连不上就降级**：Redis 一律当 miss（走本地缓存 + 真实合成），RDS 直接不写，7797 / 7788 都能正常启动并播完 16 段。两层都只在首次失败时打一条日志，之后每 30 秒才重试一次，不会刷屏。

## 本地数据（F1 家庭码 / F3 台本记忆 / P5 事件流）

| 文件 | 内容 |
|---|---|
| `data/families.json` | 6 位家庭码，首次访问生成，之后不变 |
| `data/memory.json` | 台本记忆三字段 + `remember` 开关 |
| `data/events-YYYY-MM-DD.jsonl` | 被动事件流，按天切 |

`data/` 全部运行时生成、已 gitignore，不进版本库。接口见 `API.md` §1 的 `/family/code`、`/memory`、`/events`。

可用 `TIME_RADIO_DATA_DIR` 指定数据目录（默认 `server/data`）；`npm test` 会用它把数据写到临时目录，不碰真实家庭码。

**本版只落库，不参与内容选择**：`/memory` 记了年份，但 `gen_scheduler` 还没有按记忆选内容的逻辑。别在答辩里说「已经能按画像推荐」。

## 素材（整目录拷贝的话这一节可以跳过）

`dist/`、`samples/` 被 gitignore，**但已经在这个目录里**。只要对方是文件系统层面拷贝整个 `server/`（U 盘 / 压缩包 / scp），素材就一起过去了，不用再做任何事。放到服务器后自检：

```bash
ls dist/manifest.json samples/fallback/fallback.mp3
```

两个都在即可。`git clone` 拿到的副本没有这两个目录，7797 会因为缺 `samples/fallback/fallback.mp3` 直接启动失败。

只有在「只传代码、另外单独传素材包」这种交付方式下，才需要素材提供方执行：

```bash
ASSETS_SRC=<素材源目录> node src/pack_assets.js   # 源目录含中文时用环境变量，别走命令行参数
tar -czf assets.tar.gz -C server dist samples
```

服务器把 `assets.tar.gz` 解到 `server/` 下（解开后应得到 `server/dist/` 与 `server/samples/`）。缺素材时 `/media/dist/*` 会 404，live 合成失败也没有兜底音频。

## 接口与验收

所有接口的入参、出参、状态码、Range 行为见 **`API.md`**。最小验收：

```bash
curl -s http://127.0.0.1:7788/health
curl -s http://127.0.0.1:7797/health
curl -s "http://127.0.0.1:7797/plan"
curl -s "http://127.0.0.1:7797/seg?i=0&wait=5000"
curl -i -H "Range: bytes=0-1023" "http://127.0.0.1:7797/audio/_fallback.mp3"
```

一条命令跑机器能验的部分（缺凭据 / 实例 / 人工输入一律写 `SKIP`，不写 `PASS`）：

```bash
npm run accept
node src/accept.js --eip=<ECS 公网 IP>     # 部署后用，额外验公网 7797/7788
```

结果写 `eval/acceptance.md`。这份报告反映的是「跑脚本那一刻」的状态，每次跑都会变，因此不入库。

## 安全

7797 拆分前是**无鉴权**监听 `0.0.0.0`，公网直曝会被刷 `/reset` 触发合成。现在 `SERVER_TOKEN` 一旦设置，所有请求都要带 `X-Demo-Token`；生产模式强制要求设置。这是演示级保护，正式上线仍需换成真正的身份认证与 HTTPS。
