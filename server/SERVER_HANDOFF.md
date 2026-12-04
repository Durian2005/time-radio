# 给部署同学的一页纸

你只需要后端：拿到 **`server/` 整个文件夹**就够了，不用 clone 仓库，也不用管小程序代码。

> ⚠️ 请**直接拷贝整个文件夹**（U 盘 / 压缩包 / scp / 网盘）。**不要改用 `git clone`**：音频素材被 gitignore，clone 下来的 `dist/` 和 `samples/` 是空的，7797 会起不来。

## 0. 到手先自检一次

拷到服务器后，第一件事：

```bash
cd <server>          # 你放 server/ 的位置；路径随便，目录改名也行
ls dist/manifest.json samples/fallback/fallback.mp3 episodes/timeline-1962-20min.json
```

- **三个文件都在** → 素材齐了，直接进第 1 步。
- **`dist/` 或 `samples/` 是空的** → 你拿到的是 clone 出来的代码，不是整目录拷贝。找素材提供方补一个 `assets.tar.gz`，解到 `<server>/` 下（解开后应得到 `<server>/dist/` 和 `<server>/samples/`）。

文件夹里已经有：服务代码 `src/`、音频素材 `dist/` + `samples/`、时间线 `episodes/`、接口契约 `API.md`、配置模板 `.env.example`、pm2 编排 `ecosystem.config.js`。
**里面故意没有 `.env` 和任何密钥**，这两样由你在服务器上自己创建。

## 接下来按顺序做 5 步

| 步 | 做什么 | 章节 |
|---|---|---|
| 1 | 装 Node ≥ 18 / Python 3 + edge-tts / pm2 | §1 |
| 2 | `cp .env.example .env`，填 `SERVER_TOKEN` | §2 |
| 3 | `pm2 start ecosystem.config.js` | §3 |
| 4 | 跑 5 条 curl 验收 | §4 |
| 5 | 把服务地址和 token 发回小程序端 | §5 |

## 1. 环境

| 依赖 | 版本 / 安装 | 是否必需 |
|---|---|---|
| Node.js | ≥ 18 | **必需** |
| Python 3 + edge-tts | `pip install -r requirements.txt` | **必需**（除非配了华为云或腾讯云 TTS 密钥，见 §2） |
| ffmpeg | 系统包管理器装 | **F1 家庭留言转码需要**（子女端 amr/webm → mp3）；不装则旧格式留言老人端可能无声（前端新录 WAV 可直接播）。不接 F1 时可选，主链路照常 |
| pm2 | `npm i -g pm2` | 推荐，也可以开两个终端手动起 |

需要装第三方依赖的情况只有一种：**要接 RDS / Redis**（赛题的云服务关联）。此时在 `<server>` 下执行 `npm install`（`package.json` 已写死 `mysql2` / `ioredis` 两个版本）。不接云服务就不用装，服务照常跑——两层都会自动降级。

## 2. 配置

```bash
cd <server>
cp .env.example .env
```

`.env` 只留在服务器上，不要提交、不要外传。必须改这几项：

| 变量 | 填什么 |
|---|---|
| `NODE_ENV` | `production` |
| `SERVER_TOKEN` | 自己生成一个随机串。**生产模式不填会拒绝启动** |
| `TTS_PYTHON` | 留空自动探测；若服务器只有 `python3` 且探测失败，显式填 `python3` |
| `TTS_URL` | 保持 `http://127.0.0.1:7788`，不要改成公网地址 |

腾讯云 TTS 是可选加速项：要用就把密钥写进服务器上的 `~/.config/time-machine/secrets.json`（字段格式见 `src/.secrets.example.json`），**不要写进项目目录，也不要提交**。不配就自动用 edge-tts。

华为云 SIS 也是可选加速项，配置方式相同：在 secrets.json 里增加 `huawei` 段（`ak` / `sk` / `projectId`，区域默认 `cn-north-4`），再把 `.env` 里的 `TTS_PROVIDER` 设为 `huawei`。回退链是 `huawei → tencent → edge`，任何一级缺凭据或调用失败都会自动落到下一级。**默认仍是 `tencent`，不改现场行为**；切默认前必须先跑 `node src/tts_bench.js --samples` 人工试听。服务器时间必须同步（AK/SK 签名时间偏差超过 15 分钟会被拒绝），ECS 一般默认已开 NTP。

接 RDS / Redis（可选，赛题一的云服务关联）时，再到 `.env` 里填 `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_USER` / `MYSQL_DATABASE`、`REDIS_HOST` / `REDIS_PORT` / `REDIS_DB`，账号密码写进 secrets.json 的 `rds` / `redis` 段（字段见 `src/.secrets.example.json`）。然后建表一次：

```bash
mysql -h <host> -u <user> -p < sql/schema.sql
```

建表脚本可重复执行。**没有这两项时不要紧**：Redis 当 miss、RDS 不写，播出与合成都不受影响，只是答辩时少了云服务证据。

## 3. 启动

```bash
cd <server>
pm2 start ecosystem.config.js
pm2 logs
```

会起两个进程：`tm-tts`(7788) 在后面、`tm-scheduler`(7797) 对外。
**防火墙 / 安全组只放行 7797**，7788 仅本机回环使用，不要暴露。
文件夹里那两个 `.bat` 是 Windows 本机演示用的，Linux 上不用。

## 4. 验收

```bash
curl -s http://127.0.0.1:7788/health | grep '"ok":true'
curl -s http://127.0.0.1:7797/health | grep '"ok":true'
curl -s "http://127.0.0.1:7797/plan" | grep '"total"'
curl -s "http://127.0.0.1:7797/seg?i=0&wait=5000"
curl -i -H "Range: bytes=0-1023" "http://127.0.0.1:7797/audio/_fallback.mp3" | head -5
```

前两条都要看到 `ok:true`，第三条要有 `total`，第四条应返回 `200` 或 `202`（不是 `500`），最后一条应见 `206`（不是 `500`）。
启用了 `SERVER_TOKEN` 的话，每条 curl 都要加 `-H "X-Demo-Token: <你设的值>"`。

## 5. 告诉小程序端两件事

1. 服务地址：`http://<服务器IP>:7797`
2. 你设的 `SERVER_TOKEN` —— 小程序端 `client/config.js` 里要填同一个值，否则所有请求返回 `401`

小程序体验版不校验域名，用 IP 直连即可；**正式版需要 HTTPS + 已备案域名**，那是另一阶段的事。

## 6. 出问题先看哪

| 现象 | 查什么 |
|---|---|
| 7797 起不来，日志说缺 `fallback.mp3` | 素材没带过来，回到第 0 步自检 |
| 7797 起不来，日志说缺 `SERVER_TOKEN` | `.env` 没填或没被读到（确认在 `<server>/.env`） |
| `/plan` 里段数是 0 | `episodes/timeline-1962-20min.json` 没随代码过来 |
| `/media/dist/...` 全 404 | 素材没解开，或解到了别的层级 |
| live 段全部合成失败 | 7788 没起、`TTS_URL` 不通、Python 缺 edge-tts |
| 音频点了没反应 | 先看第 4 条的 Range 断言，iOS 必须收到 `206` |

完整接口字段见 **`API.md`**，环境变量清单见 `.env.example`，后端自身说明见 `README.md`。
