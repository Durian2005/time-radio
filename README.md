# 时光电台 · time-radio

一台会说话的收音机。微信小程序负责界面，后端把文字合成为语音、再按时间线一段段喂给小程序。

界面是给 60–80 岁的人用的：一个开机键，没有列表、没有搜索、没有设置项。打开就是在放当年那一天的节目。

## 工程结构

2026-11-13 起做了前后端工程分离：**同一个仓库，两个互不依赖的顶层目录**。

| 目录 | 内容 | 谁用 |
|---|---|---|
| `client/` | 微信小程序工程（`app.*`、`pages/`、`config.js`、`api.js`、离线用例） | 微信开发者工具导入这个目录 |
| `server/` | 后端全部代码与文档，**整目录拷走即可独立运行** | 部署同学 / 服务器 |
| `docs/` | 拆分前的原始工程说明 | 查历史时看 |
| 根目录 md / html | 两次评审记录、开发进度、决策清单、早期界面原型 | 项目资料 |

前后端唯一的约定是 **`server/API.md`**。运行时小程序只连 `7797` 一个端口；`7788` 是 7797 的内部 TTS 上游，不对公网开放。

## 快速开始

| 想做什么 | 看哪 |
|---|---|
| 把后端交给部署同学 | `server/SERVER_HANDOFF.md`（一页纸：到手自检、依赖、配置、启动、验收） |
| 了解后端怎么起、目录怎么摆 | `server/README.md` |
| 查接口字段 | `server/API.md` |
| 改小程序、填服务地址 | `client/README.md` |
| 跑离线用例 | `cd client && npm test` |

后端本地起服务：

```bash
cd server
cp .env.example .env
npm run tts      # 7788
npm run sched    # 7797
```

服务器上推荐 `pm2 start ecosystem.config.js`。音频素材不在版本库里、但已在 `server/` 目录内，见下一节。

## 音频不在版本库，但在 server/ 目录里

`dist/`、`*.mp3` 都排除了：一期节目约 11.6 MB，而且每次重新生成都会变，进版本库没有意义。

**给部署同学直接拷整个 `server/` 文件夹即可**：素材已经在里面，一次拷走就齐。唯一的红线是不能用 `git clone` 代替——clone 下来的 `dist/` 和 `samples/` 是空的，7797 起不来。拷过去后自检：

```bash
cd server && ls dist/manifest.json samples/fallback/fallback.mp3
```

只有在「代码与素材分开传」时，才需要素材提供方重新归集并打素材包：

```bash
ASSETS_SRC=<素材源目录> node src/pack_assets.js
# 源目录含中文时改用环境变量更稳（Windows 命令行会转换中文路径）
tar -czf assets.tar.gz -C server dist samples
```

服务器把 `assets.tar.gz` 解到 `server/` 即可。缺素材时 `/media/dist/*` 会返回 404，live 合成失败也没有兜底音频。

## 测试

```bash
cd client && npm test
```

四套离线用例共 **222 项**（41 / 50 / 42 / 89）：`player`（取段与缓存）、`queue`（段落调度）、`play`（续播与看门狗）、`radio`（待机页与播放页交互）。不依赖网络、真实音频或 `npm install`。

## 关于仓库内容

- 人名统一用角色代号（M1 / M2 / M3），内网地址用占位地址，AppID 用 `touristappid`。
- 密钥不进仓库：TTS 凭据从环境变量或用户目录的 `secrets.json` 读取，项目里只有空模板 `.env.example` 与 `src/.secrets.example.json`。
- `.env`、`logs/`、`preview-qr.png`、微信开发者工具的本机配置都已排除，clone 下来需要重新设置一次。
