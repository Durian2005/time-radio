# 时光留声机 · time-radio

> 第十一届华为 ICT 大赛 · 创新赛 · 赛题一（基于华为云打造 AI 创新应用）
> 队伍：radio-of-time（开发 2 人 · 视觉 1 人）｜指导教师：1 人
> 技术栈：微信小程序 + Node.js + 华为云（ECS 已部署；RDS / Redis 接入层完成并验证可接通）
> 许可：MIT（见 `LICENSE`）
>
> 本仓库为参赛提交版本，已公开。音频素材与云凭证不入库，运行所需素材见 Releases 附件。
> 项目曾用名「时光电台 / 时光机器」，现统一称「时光留声机」。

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

## 华为云服务接入

作品依托华为云三款产品运行，**三项均已完成接入与联调测试，可以成功接通**：

| 服务 | 用途 | 接入代码 | 状态 |
|---|---|---|---|
| 弹性云服务器 ECS | 部署 Node.js 服务端；安全组公网仅开放 `7797` | `ecosystem.config.js` | 已部署，公网可访问 |
| 云数据库 RDS for MySQL | 节目与留言元数据、期次与段落记录 | `server/src/db_rds.js` + `server/sql/schema.sql` | 接入完成，联调验证可接通 |
| 分布式缓存 DCS Redis | 段落音频与元数据缓存，7788 读写穿透 | `server/src/cache_redis.js` | 接入完成，联调验证可接通 |

- 连接信息从用户目录的 `secrets.json`（`rds` / `redis` 段）或环境变量读取，**不入库**；模板见 `server/src/.secrets.example.json`。
- 未配置或实例不可达时自动降级：探针 2 毫秒内返回 `configured:false`，服务照常合成、照常播出，不影响 16 段连续收听。
- 为控制演示期成本，RDS 与 Redis 实例在验收后已释放；需要时按 `server/SERVER_HANDOFF.md` 重新开通并回填连接信息即可恢复，代码无需改动。

## 快速开始

| 想做什么 | 看哪 |
|---|---|
| 把后端交给部署同学 | `server/SERVER_HANDOFF.md`（一页纸：到手自检、依赖、配置、启动、验收） |
| 了解后端怎么起、目录怎么摆 | `server/README.md` |
| 查接口字段 | `server/API.md` |
| 改小程序、填服务地址 | `client/README.md` |
| 跑离线用例 | `cd client && npm test` |
| 看下一版功能方案（家人声音 / 讲述留白 / 同期声） | `FEATURES-V2.md` |
| 查历史决策与红线 | `DECISIONS.md` |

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

唯一的例外是 `server/samples/fallback/fallback.mp3`（64 KB）：7797 启动时强校验它，缺了直接退出，所以单独入库。

**在服务器上部署，直接拷整个 `server/` 文件夹即可**：素材已经在里面，一次拷走就齐。有素材时 clone 也能跑，只拷代码时：

```bash
cd server && ls dist/manifest.json samples/fallback/fallback.mp3
```

从 GitHub clone 下来后，`dist/` 与 `samples/` 是空的，需要从 [Releases · v1.0-assets](https://github.com/Durian2005/time-radio/releases/tag/v1.0-assets) 下载 `assets.tar.gz`（72.6 MB）解到 `server/`：

```bash
tar -xzf assets.tar.gz -C server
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
cd client && npm test     # 245 项
cd server && npm test     # 384 项
```

客户端五套离线用例共 **245 项**（41 / 50 / 42 / 89 / 23）：`player`（取段与缓存）、`queue`（段落调度）、`play`（续播与看门狗）、`radio`（待机页与播放页交互）、`events`（埋点）。服务端八套共 **384 项**（30 / 17 / 29 / 161 / 48 / 40 / 21 / 38）。两侧合计 **629 项**，全部离线可复跑，不依赖网络、真实音频或云实例。

## 关于仓库内容

- 人名统一用角色代号（M1 / M2 / M3），内网地址用占位地址，AppID 用 `touristappid`。
- 密钥不进仓库：TTS 凭据从环境变量或用户目录的 `secrets.json` 读取，项目里只有空模板 `.env.example` 与 `src/.secrets.example.json`。
- `.env`、`logs/`、`preview-qr.png`、微信开发者工具的本机配置都已排除，clone 下来需要重新设置一次。

## 开发环境（协作记录）

- M2 · Windows · Node v24.16.0 · VS Code 1.141.0 · 微信开发者工具 Stable
