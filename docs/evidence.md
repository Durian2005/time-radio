# 答辩证据清单

> 更新：2026-12-02
> 用途：写初赛文档、录演示视频、答辩时直接抄。
> 原则：**每条都要能指向文件或命令**；没有脚本或真机来源的数字不写。

## 一句话

链路已经在 iPhone 上跑满整期；华为云接入的**代码已完成**，但**尚未在真实云实例上验收**；P0 响度目标**未达成**。

---

## 一、可直接引用的真机实测（2026-10-28 ~ 10-29）

| 项 | 数字 | 来源 |
|---|---|---|
| 段数 | **16 / 16** | `PROGRESS.md` V1 / R1 |
| 整期时长 | **21:59** | 同上 |
| 换段间隙 | **平均 112ms / 最大 140ms / 0 次 >200ms**（15 次） | `PROGRESS.md` V2 + `server/eval/playback.json` |
| 首段起播 | **592ms** | `PROGRESS.md` 真机表 |
| 预取提前量 | **平均 169 秒 / 最长 279 秒** | `PROGRESS.md` 真机表 |
| 熄屏连播 | **22 分钟、16 段首尾相接** | `PROGRESS.md` V5 / R2 |
| 真合成耗时 | **993ms / 2303ms**（清空缓存后） | `PROGRESS.md` V6 |
| TTS 全关兜底 | **16 / 16 段仍有声**（时长降到 14:29） | `PROGRESS.md` V3 / V4 |

**引用口径（必须一起说）**：间隙是 2026-10-28 iPhone 真机的**汇总值**（15 次、均值、最大值、超阈次数），当时没有保留逐次数组。不能说成“逐次测了 15 条”。

---

## 二、脚本可复现的本地指标

运行 `cd server && node src/eval_metrics.js`，输出 `server/eval/metrics.md`。

| 指标 | 当前值 | 状态 | 能不能引用 |
|---|---|---|---|
| 时间线 | 16 段 / 1333 秒 / 22.2 分钟 | `design` | 只能当设计估算，不能当实测音频时长 |
| 可感知空档率 | **0** | `measured_summary` | 可引用，注明汇总口径 |
| 最大 / 平均间隙 | **140ms / 112ms** | `measured_summary` | 可引用，注明汇总口径 |
| 跨段 4-gram 重叠 | **0.001** | `rule_based` | 可引用，注明是规则近似 |
| 重排改动段数 | 8 段/轮（3 轮） | `simulated` | mock 环境，不能说成真模型效果 |
| 事实正确率 | — | `skipped` | **不可引用**（待 M3 基准） |
| 可懂度 MOS | — | `manual_only` | **不可引用**（待真人评分） |

状态含义（与 `metrics.md` 一致）：`design` 设计估算、`measured` 实测、`measured_summary` 真机汇总、`rule_based` 规则近似、`simulated` mock 模拟、`skipped` 缺输入（不是 0）、`manual_only` 人工评分。

---

## 三、离线回归

| 侧 | 项数 | 命令 |
|---|---|---|
| 服务端 | **328 项**（local_store 30 / cache_redis 17 / db_rds 29 / family_api 112 / family_plan 41 / h5_wav 40 / h5_audio_meta 21 / qr 38） | `cd server && npm test` |
| 客户端 | **245 项**（player 41 / queue 50 / play 42 / radio 89 / events 23） | `cd client && npm test` |
| 合计 | **521 项** | 两条命令分别跑 |

两边都是零外部服务、可离线复跑。更新：2026-12-03，F1 合入后服务端新增 family_plan / h5_wav / h5_audio_meta 三组，family_api 从 68 增至 98。

---

## 四、华为云相关：代码就绪，验收未做

| 项 | 代码 | 云资源 | 验收状态 | 还缺什么 |
|---|---|---|---|---|
| A 华为 SIS | `tts_huawei.js` + 三级回退链（huawei → tencent → edge） | 无 AK/SK | **从未真实调用** | ak / sk / projectId |
| B Redis | `cache_redis.js` + 7788 读写穿透 | 无实例 | **未验收** | host / port / 密码 |
| B RDS | `db_rds.js` + 7797 写入 + `sql/schema.sql` | 无实例 | **未验收** | 连接信息 + 建表 |
| C ECS | `ecosystem.config.js` | 无 ECS | **未部署** | ECS + 安全组只开 7797 |

**可以说的**：代码已完成，缺云时自动降级；本地实测降级状态下仍播完 16/16 段。
**不能说的**：已在华为云跑通、SIS 已接入、RDS/Redis 已验收、公网已可用。

---

## 五、一条命令验收

```bash
cd server
npm run demo        # 起 7788 + 7797
npm run accept      # 生成 eval/acceptance.md
```

当前无云状态下应得到 **PASS 7 / FAIL 0 / SKIP 7**。部署后加公网三项：

```bash
node src/accept.js --eip=<ECS 公网 IP>
```

`SKIP` 表示“缺凭据 / 实例 / 人工输入，未验证”，**不是通过**。

---

## 六、P0 响度：改了参数，没到 -14

| 项 | 结果 |
|---|---|
| 压缩比 / 软削波 / 颤音 | 已按 `FEATURES-V2` §6 调整并生效 |
| 响度目标 -16 → -14 LUFS | **未达成**；整期实测 -17.5 ~ -19.6（旧参数也在这个区间） |
| 原因与方案 | 见 `server/eval/p0-loudness.md`（峰值因子约 21dB，`TP=-1.5` 卡住增益；`dynaudnorm` 可到 -14.9 但会压平音乐） |

**不能说**“响度已达 -14”。可选方案：接受现状 / 加 dynaudnorm / 按段处理。

---

## 七、明确不能写进材料的

- 未经真机的鸿蒙、安卓结论；
- 任何状态为 `SKIP` 却写成“已验收”的云服务项；
- 手填的 MOS、事实正确率；
- “老人测试录了原始音频”（红线：只留词表与主观评分）；
- 真名（一律 M0–M3）；
- 把 `design` / `simulated` 的值当实测值引用。

---

## 八、复现命令速查

```bash
# 服务
cd server && npm run demo

# 自动验收（本地）
cd server && npm run accept

# 评测
cd server && node src/eval_metrics.js

# 离线测试
cd server && npm test
cd client && npm test

# 整期模拟播放（六倍速，约 3.7 分钟）
cd server && node src/sim_player.js --speed=6
```

---

## 九、子女端 H5 入口实测（2026-12-02）

**要验证的命题**：微信内置浏览器能否打开「http + 内网 IP + 未备案域名」的页面。
如果被拦，「老人端出二维码 → 子女扫码进 H5」这条设计当场作废，得改方案。

**做法**：本地起临时静态服务（8080，`Cache-Control: no-store`），页面自带三项自检
（当前地址 / `localStorage` / 同源 `fetch`）；服务端记录来源 IP 与 User-Agent 做交叉验证，
避免"看起来能开"这种主观判断。

**结果**：

```
HIT 10.20.126.96  [WECHAT] GET /h5?code=482917
    UA: ... Android 16; ELI-AN00 ... MicroMessenger/8.0.80.3220 ... XWEB/1560053
HIT 10.20.126.96  [WECHAT] GET /api/ping
```

| 检查项 | 结果 |
|---|---|
| 是否弹风险提示页 | **否**，直接渲染 |
| 地址是否被重写 | 否，`?code=` 参数完整带进页面 |
| `localStorage` | 可用（写入后读回成功） |
| 同源 `fetch` | 可用 |
| 内核 | 微信 XWeb（`XWEB/1560053`），非系统浏览器 |

**可引用口径（必须带上条件）**：

> 局域网 http + 内网 IP 场景下，安卓微信 8.0.80（XWeb 内核）可正常打开 H5：无风险提示页，
> `localStorage` 与同源 `fetch` 均可用，URL 参数未被重写。
> 设备 HONOR ELI-AN00 / Android 16，测量时间 2026-12-01 17:26。

**尚未验证（不许写成已验证）**：

- **iOS 微信**：WKWebView 与 XWeb 策略不同，尤其 `localStorage` 有 7 天不活跃清理策略
- **公网 IP + http**：微信对内网地址基本不拦，公网环境可能弹风险提示；需 ECS 部署后复测

**二维码入口真机验证（2026-12-04）**：

- 服务端 `GET /family/qr` 实时生成 PNG（零依赖：`src/qr.js` + `src/png.js`，未引入任何第三方库）
- 内容 = `http://<Host>/h5?code=<6 位家庭码>`，用请求头 `Host` 拼地址，局域网/公网两种部署各自成立
- **手机扫码通过**：解出上述地址并进入 H5 绑定页，家庭码自动带进页面
- 编码器正确性另有两道兜底：Reed-Solomon 用规范公开例子做已知答案（"HELLO WORLD" v1-M 的纠错码字逐个对上）；
  单测会把 `/family/qr` 的返回与本地重算结果**逐字节比对**
- 注意：**普通二维码，不是微信小程序码**。不依赖微信接口、不需要 appid 权限；
  代价是没有平台背书，公网 http 下微信可能弹风险提示（未验证）

**F1 留言链路真机验收（2026-12-04）**：

子女端 H5 录音 → 上传 → 服务端转码 → 插入时间线 → 老人端小程序播出，**整条链路在真机上走通**。

| 环节 | 实测 |
|---|---|
| 端 | 子女端 H5 在手机上（安卓微信）；老人端微信小程序 |
| 上传来源 | 手机录音机 `.amr`；另有本机 `localhost` 直接录制的 WAV |
| 转码 | 服务端统一转 mp3，日志 `[voice] … type=audio/amr … 转码：已转 mp3` |
| 插入 | `/plan` 第 0 段为 `type=family`，url 带老人令牌（`/voice/<id>-intro.mp3?t=…`） |
| 播出 | 老人端点「再听一遍」→ **先听到主持人引入语**「下面这段，是您儿子留给您的」，再是留言本体 |
| 引入语拼接 | ffprobe 实测 10.99s = 留言 7.95s + 引入语 3.04s（`server/data/voices/<id>-intro.mp3`） |

**可引用口径（必须带上条件）**：

> 局域网 http 场景下，F1 全链路（H5 录音 → 上传 → 转码 → 时间线第 0 段 → 小程序播放）
> 于 2026-12-04 在真机走通，并确认播出前有主持人引入语。

**已知缺口（不许当成已完成）**：

- **播前确认（C-3b）未做**：family 段是自动播的，`ask:true` 客户端还没消费
- **续播会跳过第 0 段**：老人端开机默认从"上次听到的那一段"接着播（`client/pages/radio/index.js` 的
  `startFrom = lastIdx || 0`），所以**必须点「再听一遍」才会从第 0 段开始**；直接开机就听不到留言。
  演示前务必记得这一点，修法与 C-3b 一起做
- 子女端状态只到「已发出 / 排队中 / 已过期 / 没能送出」四态，
  **永远不显示"已听"**（`FEATURES_V2 §3.2` 红线，测试里钉死）

**顺带确定的两条技术事实**：

1. H5 与 API **同源**（都由 7797 提供），因此**不需要 CORS**，接口全用相对路径；
2. `getUserMedia` / `MediaRecorder` 只在**安全上下文**可用。`http://内网IP` 下网页**不能直接录音**，
   H5 已降级为「用手机录音机录一段 + 选文件上传」。
   **因此现场演示"子女录音"必须在跑服务的那台机器上用 `localhost` 打开 H5**，
   从别的设备访问局域网 IP 只能选文件。这一条要进彩排检查表。

---

## 十、相关文件

| 文件 | 内容 |
|---|---|
| `PROGRESS.md` | V1–V6 验收记录、真机实测表、历史决策 |
| `server/eval/metrics.md` | 评测指标与状态（脚本生成） |
| `server/eval/playback.json` | 真机播放记录（汇总口径） |
| `server/eval/baseline.json` | 事实正确率基准模板（待 M3 填） |
| `server/eval/p0-loudness.md` | P0 实测与三个可选方案 |
| `server/API.md` | 前后端接口契约 |
| `server/h5/` | 子女端 H5（绑定 / 录音 / 已发列表） |
| `server/src/family_api.js` | 家庭绑定、留言上传与播放（含音频鉴权） |
| `server/SERVER_HANDOFF.md` | 部署一页纸 |
| `DECISIONS.md` | 红线与历史决策 |