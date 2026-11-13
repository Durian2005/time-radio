# 时光机电台 · 小程序端（client/）

微信开发者工具**导入这个目录**（不是仓库根）。后端在 `../server/`，两者通过 `7797` 的 HTTP 接口通信，接口契约见 `../server/API.md`。

## 网络配置

`config.js` 是唯一要改的地方：

| 项 | 用途 |
|---|---|
| `DEFAULT_HOST` | 开发者工具里默认填的地址，真机无效 |
| `SERVER_TOKEN` | 与 `server/.env` 的 `SERVER_TOKEN` 一致；留空为开发模式 |
| `API` | 所有接口路径常量 |

`api.js` 统一发 `wx.request` 并注入 `X-Demo-Token`。页面里不再散落鉴权逻辑。

真机使用时，在待机页的地址输入里填 `http://<服务器IP>:7797`（体验版不校验域名；正式版需要 HTTPS + 备案域名）。地址会存在本地 Storage，下次打开自动带出。

## 页面

| 页面 | 用途 |
|---|---|
| `pages/radio` | **正式链路**：待机页双旋钮 + 播放页，唯一需要部署时关注的页面 |
| `pages/live`、`gap`、`queue`、`play`、`probe`、`rt` | 早期探针页，各自存自己的 host，仅本地实验用，不参与正式链路 |
| `pages/common/player.js` | 取段、缓存、后台播放的公共逻辑 |

## 测试

```bash
npm test
```

四套离线用例共 **222 项**（41 / 50 / 42 / 89），不依赖网络、真实音频或 `npm install`。改动 `config.js`、`api.js` 或 `pages/` 之后都要跑一次。

## 导入前注意

`project.config.json` 进库文件里的 `appid` 固定是 `touristappid`。换成自己的 AppID 时请写到 `project.private.config.json`（已被 gitignore），**不要写回 `project.config.json`** —— 微信开发者工具会自动回写这个文件，每次提交前要复查。
