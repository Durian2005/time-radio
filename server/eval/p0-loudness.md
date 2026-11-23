# P0 听力参数调整 · 实测记录

> 日期：2026-11-21
> 依据：`FEATURES-V2.md` §6 P0
> 脚本：`server/src/build_episode.js`、`server/src/radioise.js`

## 改了什么

| 参数 | 旧值 | 新值 | 目的 |
|---|---|---|---|
| `acompressor ratio` | 3.5 | 2 | 少压平，保留语气起伏 |
| `asoftclip threshold` | 0.85 | 0.92 | 减少软削波失真 |
| `tremolo depth` | 0.12 | 0.05 | 减少音量起伏（老人听不清的主因之一） |
| `loudnorm I` | -16 | -14 | 目标响度提高 2 LU |
| `loudnorm` 出现位置 | 3 处链 / 4 处链 | 全部同步 | 干声、年代腔、换台噪声、收音腔工具 |

## 实测方法

```bash
# 4 分钟素材：同一条链，旧参数 vs 新参数
node src/radioise.js samples/probe-4min.mp3 --out logs/p0/legacy-4min   # 从 git HEAD 取旧版脚本跑
node src/radioise.js samples/probe-4min.mp3 --out logs/p0/v2-4min

# 响度测量（EBU R128）
ffmpeg -hide_banner -i <file> -af loudnorm=print_format=json -f null -
```

## 结果

### 4 分钟素材（可直接 A/B）

| 版本 | 实测 LUFS | TP | LRA |
|---|---|---|---|
| 旧参数 | **-19.65** | -1.76 | 6.10 |
| 新参数 | **-18.93** | -1.58 | 9.20 |

- 响度 **+0.72 dB**
- LRA 6.10 → 9.20：压缩比降低确实生效了（动态变大）
- 但离 -14 目标仍差 4.9 dB

### 整期成品（旧参数，作为基线）

| 文件 | 实测 LUFS | TP | LRA |
|---|---|---|---|
| `dist/1962-episode-aged.mp3` | **-19.61** | -1.51 | 17.5 |
| `dist/1962m-episode-aged.mp3` | -17.52 | -1.64 | 22.5 |
| `dist/1962t-episode-aged.mp3` | -17.58 | -1.51 | 22.5 |

**结论：旧版标称的 -16 LUFS 从未真正达到。** 整期 LRA 在 17–22，`loudnorm` 的目标 `LRA=11` 与 `TP=-1.5` 组合会把增益卡住，实际落在 -17.5～-19.6。

## 为什么单遍 `loudnorm` 到不了 -14

测量前置链输出的峰值因子约 21 dB（-27.5 LUFS / -6.3 dBTP）。要提升到 -14 LUFS 需 +13.5 dB 增益，峰值会到 +7 dBTP，远超 `TP=-1.5`。`loudnorm` 只能按 TP 上限截断增益，于是落在 -16～-19。

已验证的补偿方案：`dynaudnorm=f=200:g=15:p=0.9` 前置

- 实测 **-14.90 LUFS / TP -1.61**，不削波
- 但 LRA 被压到 **4.30**（旧参数 6.10）
- 整期的 `AGED_CHAIN` 是对**拼接后的整期**一次性套的，语音和音乐分不开；`dynaudnorm` 会把年代音乐也压平

因此**未采用**。这不是参数没改，是“够响”与“不压平音乐”在当前整期处理结构下不可兼得。

## 当前交付状态

| 项 | 状态 |
|---|---|
| 压缩比 3.5→2 | ✅ 已生效（LRA 变大可证） |
| 软削波 0.85→0.92 | ✅ 已生效 |
| 颤音 0.12→0.05 | ✅ 已生效 |
| 响度目标 -16→-14 | ⚠️ 名义已改，实测 -16～-19，**未达 -14** |

## 需要产品决策

1. **接受现状**：参数按文档改完，实测偏轻但动态自然；答辩时按实测数字写，不写 -14。
2. **加 `dynaudnorm`**：能到 -14.9，但音乐段会被压平；需要接受或改为按段处理（改 `build_episode` 的整期套链结构，工作量大）。
3. **按段处理**：语音段 `dynaudnorm`、音乐段只 `loudnorm`，最理想，但要拆现有流程。

## 复现

样音留在本地（不入库）：`server/logs/p0/legacy-4min/`、`server/logs/p0/v2-4min/`。整期需用新参数重建 `dist/` 后才能测。