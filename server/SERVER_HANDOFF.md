# 给部署同学的一页纸

你要的只是后端：**把 `server/` 整个目录拿走就够了**，不用 clone 整个仓库，也不用管小程序代码。

## 1. 你会拿到两样东西

| 东西 | 放到哪 |
|---|---|
| `server/` 目录（代码 + 文档 + 时间线 json） | 服务器上任意位置，记为 `<server>` |
| `assets.tar.gz`（音频素材包） | 解开到 `<server>/` 下，得到 `<server>/dist/` 和 `<server>/samples/` |

素材不在 Git 仓库里，所以第二样不能漏。`episodes/` 的时间线 json 已经随代码一起给你了。

## 2. 环境

| 依赖 | 版本 / 安装 | 是否必需 |
|---|---|---|
| Node.js | ≥ 18 | **必需** |
| Python 3 | `pip install -r requirements.txt` | 用 edge-tts 时必需；配了腾讯云 TTS 密钥可不要 |
| ffmpeg | 系统包管理器装 | 可选，不装会退化为字节拼接 |
| pm2 | `npm i -g pm2` | 推荐，也可以用两个终端手动起 |

没有任何 npm 第三方依赖，**不用 `npm install`**。

## 3. 配置

```bash
cd <server>
cp .env.example .env
```

必须改这几项：

| 变量 | 填什么 |
|---|---|
| `NODE_ENV` | `production` |
| `SERVER_TOKEN` | 自己生成一个随机串。**生产模式不填会拒绝启动** |
| `TTS_PYTHON` | 留空自动探测；若服务器只有 `python3` 而探测失败，显式填 `python3` |
| `TTS_URL` | 保持 `http://127.0.0.1:7788`，不要改成公网地址 |

腾讯云 TTS 是可选加速项：要用就把密钥写进服务器上的 `~/.config/time-machine/secrets.json`（字段格式见 `src/.secrets.example.json`），**不要写进项目目录，也不要提交**。不配就自动用 edge-tts。

## 4. 启动

```bash
cd <server>
pm2 start ecosystem.config.js
pm2 logs
```

会起两个进程：`tm-tts`(7788) 在后面、`tm-scheduler`(7797) 对外。
**防火墙/安全组只放行 7797**，7788 仅本机回环使用，不要暴露。

## 5. 验收

```bash
curl -s http://127.0.0.1:7788/health | grep '"ok":true'
curl -s http://127.0.0.1:7797/health | grep '"ok":true'
curl -s "http://127.0.0.1:7797/plan" | grep '"total"'
curl -s "http://127.0.0.1:7797/seg?i=0&wait=5000"
curl -i -H "Range: bytes=0-1023" "http://127.0.0.1:7797/audio/_fallback.mp3" | head -5
```

前两条都要看到 `ok:true`，第三条要有 `total`，第四条应返回 `200` 或 `202`（不是 `500`），最后一条应见 `206` 或 `404`（不是 `500`）。
如果启用了 `SERVER_TOKEN`，curl 要加 `-H "X-Demo-Token: <你设的值>"`。

## 6. 告诉小程序端两件事

1. 服务地址：`http://<服务器IP>:7797`
2. 你设的 `SERVER_TOKEN` —— 小程序端 `client/config.js` 里要填同一个值，否则所有请求返回 `401`

小程序体验版不校验域名，用 IP 直连即可；**正式版需要 HTTPS + 已备案域名**，那是另一阶段的事。

## 7. 出问题先看哪

| 现象 | 查什么 |
|---|---|
| 7797 起不来，日志说缺 `SERVER_TOKEN` | `.env` 没填或没被读到（确认在 `server/.env`） |
| `/plan` 里段数是 0 | `episodes/timeline-1962-20min.json` 没随代码过来 |
| `/media/dist/...` 全 404 | 素材包没解开，或解到了别的层级 |
| live 段全部合成失败 | 7788 没起、`TTS_URL` 不通、Python 缺 edge-tts |
| 音频点了没反应 | 先看上面第 5 条的 Range 断言，iOS 必须收到 `206` |

完整接口字段见 **`API.md`**，环境变量清单见 `.env.example`，后端自身说明见 `README.md`。
