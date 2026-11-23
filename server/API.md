# 时光机电台 · 后端接口契约

> 适用版本：拆分自 `31d9532` 的服务端代码，行为未改动。
> 这份文档是**前后端唯一约定**：前端只依赖本文列出的路径与字段，后端改实现不得改本文；要改先改本文再改代码。

## 0. 服务拓扑与端口

| 服务 | 默认端口 | 谁调用 | 说明 |
|---|---|---|---|
| 段落调度器 `src/gen_scheduler.js` | **7797** | 微信小程序（**唯一对外入口**） | 提供节目单、段落地址、音频与静态素材 |
| TTS 合成 `src/tts_server.js` | 7788 | 仅 7797 经 `TTS_URL` 回环调用 | 不应对公网开放 |
| 媒体探针 `src/media_server.js` | 7799 | 仅 `client/pages/gap` 本地实验页 | 不参与正式链路，部署可不启动 |

- 客户端**只需要连 7797 一个端口**。archive / music 素材由 7797 从 `dist/` 直接发，live 段音频由 7797 从共享缓存发。
- 7788 与 7797 共用 `src/.tts-cache/` 目录，因此两者必须部署在**同一台机器的同一个 `server/` 目录**下。
- 全部接口为 `GET` / `HEAD`，`OPTIONS` 返回 `204` 并带 CORS 头，其他方法返回 `405 method not allowed`。
- 所有响应带 `Access-Control-Allow-Origin: *`。JSON 响应用 `application/json`。

### 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `TTS_URL` | `http://127.0.0.1:7788` | 7797 调用 7788 的地址 |
| `TIMELINE` | `<server>/episodes/timeline-1962-20min.json` | 时间线文件 |
| `PORT` | 由启动参数传入（7797 / 7788 / 7799） | 监听端口 |
| `TTS_PYTHON` | 自动探测 `python3` / `python` | edge-tts worker 的解释器 |
| `TTS_PROVIDER` | `tencent` | 首选引擎：`huawei` / `tencent` / `edge`；失败按 `huawei → tencent → edge` 降级 |
| `TTS_CHAIN_BUDGET_MS` | `18000` | 整条引擎链的总预算，必须小于 7797 的 `TTS_TIMEOUT`（默认 20000） |
| `FFMPEG` | `ffmpeg` | 素材生成与多段拼接用的 ffmpeg |
| `SERVER_TOKEN` | 空 | 7797 对外鉴权口令，见 §3 |
| `NODE_ENV` | 空 | 设为 `production` 时**强制要求** `SERVER_TOKEN` |

### 数据目录（相对于 `server/`）

| 路径 | 内容 | 是否入库 |
|---|---|---|
| `dist/` | archive / music 成品 mp3 与 `manifest.json` | 否，随 `server/` 整目录交付 |
| `samples/fallback/fallback.mp3` | live 合成失败时的兜底音频 | 否，随 `server/` 整目录交付 |
| `episodes/` | 时间线 json 与各期台本 | json 入库，音频不入库 |
| `src/.tts-cache/` | 运行时合成缓存，可随时清空 | 否 |
| `data/` | 家庭码 / 台本记忆 / 事件流 | 否，运行时生成，已 gitignore |

> 前两项不入库，但已随 `server/` 整目录交付；只有 `git clone` 拿代码时才需要另附素材包。缺 `samples/fallback/fallback.mp3` 时 7797 会拒绝启动。

---

## 1. 段落调度器（7797）

### `GET /`

`200 text/plain; charset=utf-8`。返回可读的接口索引与当前时间线摘要，供人工排查用。

### `GET /health`

`200` JSON：

```json
{
  "ok": true,
  "port": 7797,
  "ttsBase": "http://127.0.0.1:7788",
  "title": "1962",
  "plan": { "state": "ready", "total": 14, "provider": "mock", "planMs": 3200 },
  "estimate": "21:29",
  "states": ["archive:ready", "live:ready"],
  "queue": 0,
  "synthRunning": false,
  "stats": {}
}
```

字段：`plan.state` 为生成状态，`states` 是每段 `类型:状态` 的简表，`stats` 为合成统计（累计失败 / 成功次数等）。
启动器与小程序都用它做就绪预检。

### `GET /plan`

`200` JSON：

```json
{
  "ok": true,
  "state": "ready",
  "title": "1962",
  "total": 14,
  "provider": "mock",
  "planMs": 3200,
  "estimateSec": 1289,
  "items": [
    { "i": 0, "type": "archive", "name": "大事件", "dur": 210, "state": "ready", "url": "/media/dist/archive/a1.mp3" },
    { "i": 1, "type": "live", "name": "小事件", "state": "text_ready", "chars": 86, "synthMs": 0, "tries": 0, "err": null, "preview": "那年…" }
  ]
}
```

`items[]` 的字段随 `type` 不同：

| `type` | 字段 |
|---|---|
| `archive` / `music` | `i, type, name, dur, state:"ready", url` |
| `live` | `i, type:"live", name, state, chars, synthMs, tries, err, preview`（`preview` 为文本前 20 字 + `…`） |

`live` 的 `state` 取值：`pending` → `text_ready` → `synthesizing` → `ready` / `failed`。

### `GET /reset`

`200`：`{ "ok": true, "total": 14, "note": "文本正在重新生成，轮询 /plan" }`

**有副作用且代价高**：丢弃当前节目单并重新生成全部 live 段文本，随后触发重新合成。调用后需轮询 `/plan` 等 `state` 回到可用状态。公网部署时此接口必须受鉴权保护。

### `GET /ensure`

| 参数 | 默认 | 说明 |
|---|---|---|
| `i` | `0` | 从第几段开始预热 |
| `ahead` | `4` | 连续预热几段，上限 `20` |

`200`：`{ "ok": true, "queued": 3, "i": 1, "ahead": 4 }`。只把处于 `text_ready` 的 live 段排进合成队列。

### `GET /seg`

| 参数 | 默认 | 说明 |
|---|---|---|
| `i` | `0` | 段序号 |
| `wait` | `0` | 长轮询等待毫秒，范围 `0..20000` |

**长轮询**：服务端每 60ms 检查一次段状态，直到就绪或超时。

| 情况 | 状态 | 响应 |
|---|---|---|
| 段不存在 | `404` | `{ "ready": false, "i": 9, "error": "没有第 10 段（共 14 段）" }` |
| 非 live 段 | `200` | 立即可用，见下方「就绪体」，`url` 指向 `/media/dist/...` |
| live 段已就绪 | `200` | 就绪体，`url` 为 `/audio/<key>.mp3` |
| live 段失败 | `200` | `fallback:true`，`url` 为 `/audio/_fallback.mp3`，附 `reason` |
| 节目单被 `/reset` 换掉 | `202` | `{ "ready": false, "i": 1, "state": "replanning", "waitedMs": 5000, "hint": "节目单正在重新生成，稍后重问这一段" }` |
| 等待超时 | `202` | `{ "ready": false, "i": 1, "state": "synthesizing", "waitedMs": 5000, "hint": "音频还在合成" }` |

就绪体（live 成功）：

```json
{
  "ready": true, "i": 1, "type": "live", "name": "小事件", "fallback": false,
  "url": "/audio/1ac57468ff63e32c.mp3",
  "chars": 86, "synthMs": 2410, "cached": false, "size": 48213, "dur": 12,
  "text": "那年…"
}
```

### `GET /audio/<key>.mp3`

返回 `audio/mpeg`。`key` 取 `basename`，不接受路径。
`<key>` 为 `_fallback.mp3` 时返回 `samples/fallback/fallback.mp3`，否则从 `src/.tts-cache/` 取。

| 头 / 状态 | 行为 |
|---|---|
| `Accept-Ranges: bytes` | 始终声明 |
| 无 `Range` | `200` + 完整文件 |
| 合法 `Range` | `206` + `Content-Range: bytes start-end/size` |
| 非法 `Range` | `416` + `Content-Range: bytes */size` |
| 文件不存在或为空 | `404 not found` / `404 empty` |

支持后缀式 `bytes=-2048` 与 `HEAD`。**这是 iOS `BackgroundAudioManager` 的硬要求，不能退化成只回 200 全量流。**

### `GET /media/dist/<file>`

从 `dist/` 发 archive / music 素材，Range 行为同 `/audio/`。
路径会先 `decodeURIComponent`，再做 `path.resolve` 检查是否越出 `dist/`：

| 情况 | 状态 |
|---|---|
| 百分号编码非法 | `400 bad request: malformed percent-encoding` |
| `../` 穿越 | `403 forbidden` |
| 不存在 | `404` |

### `GET /family/code`

家庭码（FEATURES-V2 F1）。6 位数字，首次访问生成，之后重启不变。

`200` JSON：`{ "ok": true, "code": "482917", "createdAt": "2026-11-21T…" }`

| 情况 | 状态 |
|---|---|
| 未配置 `SERVER_TOKEN` 且来源不是本机/局域网 | `403` |
| 同一 IP 每分钟超过 6 次 | `429` |

> 这是演示级保护：家庭码是绑定凭证，生产环境必须配置 `SERVER_TOKEN`，并换成一次性邀请码 + 设备绑定。数据存 `server/data/families.json`，不入库。

### `GET /memory` · `POST /memory`

台本记忆三字段（FEATURES-V2 F3）。**本版只落库，不参与内容选择。**

`GET` `200`：

```json
{ "ok": true, "year": 1965, "place": "", "craft": "", "remember": true, "updatedAt": "…" }
```

`POST` 请求体（字段都可选，未知字段忽略）：

```json
{ "year": 1965, "place": "南昌", "craft": "纺织", "remember": true }
```

- `year`：1949–2030 的整数，其余丢弃
- `place` / `craft`：字符串，截断到 32 字
- `remember`：布尔，`false` = 关闭画像
- 上限 8 KB；非法 JSON 返回 `400`

### `POST /events`

被动事件流（FEATURES-V2 §4.5 / P5），按天写 `server/data/events-YYYY-MM-DD.jsonl`。

请求体：

```json
{ "events": [ { "name": "seg_play", "i": 3, "ts": 1700000000000, "meta": { "from": 40 } } ] }
```

- 一次最多 50 条，单次上限 64 KB
- `name` 只接受 `seg_play` / `seg_skip` / `seg_repeat` / `volume_up` / `volume_down` / `session_end`，其余计入 `ignored`
- 响应 `{ "ok": true, "saved": N, "ignored": M }`
- 同一 IP 每分钟超过 120 次 → `429`

> 客户端只在真实动作处调用；未配对（host 为空）时直接丢弃，不上报。

### 通用错误

| 状态 | 体 |
|---|---|
| `404` | `not found`（text/plain） |
| `405` | `method not allowed`（text/plain，charset=utf-8） |
| `500` | `internal error`（text/plain）—— 单条请求异常不会终止进程 |

---

## 2. TTS 合成服务（7788）

### `GET /health`

`200` JSON：`{ ok, port, cache, pool, poolStats, engines: { default, provider, chain, huawei: { ready, region, endpoint, property }, tencent: { ready, voiceType, region }, edge: { ready, pool } } }`。
`engines.provider` 是配置的首选引擎，`engines.chain` 是过滤掉缺凭据引擎后的实际回退链。`engines.default` 等于 `chain[0]`。`huawei` 等新增字段为向后兼容扩展，小程序端不消费。

### `GET /tts`

| 参数 | 默认 | 说明 |
|---|---|---|
| `text` | 必填 | 待合成文本，trim 后不能为空 |
| `voice` | `zh-CN-YunyangNeural` | edge 音色名 |
| `rate` | `-10%` | 语速 |
| `engine` | 自动 | 可指定 `huawei` / `tencent` / `edge`；指定后仍会沿回退链降级（`edge` 无下级除外） |

`200` JSON：

```json
{
  "url": "http://127.0.0.1:7788/cache/1ac57468ff63e32c.mp3",
  "engine": "edge", "via": "pool", "ms": 2450, "synthMs": 2410,
  "netMs": null, "chunks": 1, "cached": false, "retried": 0,
  "chars": 86, "voice": "zh-CN-YunyangNeural"
}
```

`7797` 只从 `url` 里解析出 `key`，再从共享缓存目录读文件，**并不通过 HTTP 下载**。

| 状态 | 体 |
|---|---|
| `400` | `{ "error": "text 不能为空" }` |
| `401` | `{ "error": "需要口令", "hint": "…" }` —— 非本机回环且配置了 `server.token` 时，需带 `X-Demo-Token` 头或 `token` 查询参数 |
| `413` | `{ "error": "文本太长：N 字，单次上限 M 字", "limit": M, "chars": N }` |
| `500` | `{ "error": "<合成失败原因>" }` |

### `GET /cache/<key>.mp3`

`audio/mpeg`，支持 `Range` / `206` / `416` / `HEAD`，文件不存在返回 `404 not found`。

---

## 3. 鉴权

| 服务 | 现状 | 分离后 |
|---|---|---|
| 7788 | 配置 `server.token` 后，非回环请求需 `X-Demo-Token` | 保持不变，且应只监听回环或置于 7797 之后 |
| **7797** | **无鉴权**，监听 `0.0.0.0` | 增加 `SERVER_TOKEN`：设置后所有非 `OPTIONS` 请求需带 `X-Demo-Token`；`NODE_ENV=production` 时未设置则拒绝启动 |

客户端在 `client/config.js` 统一注入该请求头。**未设置 `SERVER_TOKEN` 时为开发模式，行为与拆分前完全一致**，因此本地演示与现有测试不受影响。

---

## 4. 最小验收

在服务器上依次起 7788 与 7797 后：

```bash
curl -s http://127.0.0.1:7788/health | grep '"ok":true'
curl -s http://127.0.0.1:7797/health | grep '"ok":true'
curl -s "http://127.0.0.1:7797/plan" | grep '"total"'
curl -s "http://127.0.0.1:7797/seg?i=0&wait=5000"
curl -i -H "Range: bytes=0-1023" "http://127.0.0.1:7797/audio/_fallback.mp3" | head -5
```

四项分别验证：TTS 存活、调度器存活、节目单可生成、音频 Range 正常（应见 `206` 或 `404` 而非 `500`）。
