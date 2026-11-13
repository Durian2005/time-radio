# 时光机电台 · 后端（server/）

这个目录是**自包含的**：整目录拷走即可运行，不依赖仓库里的 `client/`、`docs/` 或其它上层文件。

## 里面是什么

| 路径 | 内容 |
|---|---|
| `src/gen_scheduler.js` | **7797 段落调度器**，小程序唯一对外入口 |
| `src/tts_server.js` | 7788 TTS 合成，只被 7797 回环调用 |
| `src/tts_pool.js` + `src/tts_worker.py` | edge-tts 常驻 worker，避免每段冷启动 890ms |
| `src/tts_tencent.js` / `src/llm.js` / `src/config.js` | 腾讯云 TTS、LLM 文本、密钥读取 |
| `src/media_server.js` | 7799 媒体探针，仅本地实验页用，正式部署不启动 |
| `src/build_*.js` 等 | 素材生成、基准、本地演示脚本（离线用，不参与运行时） |
| `dist/` `samples/` | 音频素材，**不入库**，由素材包提供 |
| `episodes/` | 时间线 json 与台本 |
| `API.md` | **接口契约**，前后端唯一约定 |
| `SERVER_HANDOFF.md` | 给部署同学的一页纸 |
| `.env.example` | 环境变量模板 |
| `ecosystem.config.js` | pm2 编排（7788 → 7797） |

## 依赖关系

- **Node.js ≥ 18**，无 npm 第三方依赖，不用 `npm install`。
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

## 素材

`dist/`、`samples/` 被 gitignore，clone 下来是空的。由素材提供方执行：

```bash
node src/pack_assets.js <素材源目录>
# 源目录含中文时：ASSETS_SRC=<素材源目录> node src/pack_assets.js
tar -czf assets.tar.gz -C server dist samples
```

服务器在 `server/` 目录下解开即可。缺少 `samples/fallback/fallback.mp3` 时，live 合成失败会没有兜底音频。

## 接口与验收

所有接口的入参、出参、状态码、Range 行为见 **`API.md`**。最小验收：

```bash
curl -s http://127.0.0.1:7788/health
curl -s http://127.0.0.1:7797/health
curl -s "http://127.0.0.1:7797/plan"
curl -s "http://127.0.0.1:7797/seg?i=0&wait=5000"
curl -i -H "Range: bytes=0-1023" "http://127.0.0.1:7797/audio/_fallback.mp3"
```

## 安全

7797 拆分前是**无鉴权**监听 `0.0.0.0`，公网直曝会被刷 `/reset` 触发合成。现在 `SERVER_TOKEN` 一旦设置，所有请求都要带 `X-Demo-Token`；生产模式强制要求设置。这是演示级保护，正式上线仍需换成真正的身份认证与 HTTPS。
