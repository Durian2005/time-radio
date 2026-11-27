# 评测结果（脚本生成）

> 本文件由 `node src/eval_metrics.js` 生成，**不要手改**。
> 生成时间 2026-11-27T05:59:17.175Z ｜ seed 20261121（仅记录，未参与抽样）｜ Node v24.19.0 ｜ server 0.1.0
> 时间线 1962-20min（sha1 `d812d5ca4c3d`） ｜ provider mock ｜ live 段 8

| 指标 | 值 | 单位 | 状态 | 定义 | 备注 |
|---|---|---|---|---|---|
| `timeline_segments` | 16 | count | design | 时间线段数 |  |
| `timeline_live_segments` | 8 | count | design | 现场合成段数 |  |
| `timeline_total_sec` | 1333 | s | design | 各段时长之和；live 段按时长预算估算，不等于实测音频总长 |  |
| `timeline_total_min` | 22.2 | min | design | 同上，换算成分钟；验收门槛 ≥20 分钟必须用实测音频结论，不能用这个值 |  |
| `perceptible_gap_count` | 0 | count | measured_summary | 相邻段间隙 > 200ms 的次数（真机汇总值，非逐次数据） | 来源：iPhone 16 Pro 真机实测，2026-10-28（PROGRESS.md V2 / R1） |
| `perceptible_gap_rate` | 0 | ratio | measured_summary | 可感知停顿占比 = 上述次数 / 换段次数（汇总口径） |  |
| `gap_max_ms` | 140 | ms | measured_summary | 最大换段间隙（汇总值） |  |
| `gap_avg_ms` | 112 | ms | measured_summary | 平均换段间隙（汇总值） |  |
| `year_consistency_rate` | — | ratio | skipped | 同上 | 本轮文本里没有出现四位年份，无法计算 |
| `cross_segment_ngram_overlap` | 0.002 | ratio | rule_based | 同轮各段两两 4-gram Jaccard 相似度均值。越接近 0 说明各段越不重复 |  |
| `reorder_rounds` | 3 | count | measured | 重排样本轮数 |  |
| `reorder_changed_segments_avg` | 7.5 | count | simulated | 相邻两轮之间逐位置文本不同的段数均值（整期 live 段视为一次重排） |  |
| `reorder_plan_ms_avg` | 3348 | ms | simulated | 平均规划耗时。provider=mock 时含人为 delay，不是真实模型延迟 | 当前 provider=mock；接真模型后重跑才可作为实测 |
| `fact_accuracy` | — | ratio | skipped | 基准事实里 must_include 关键词全部命中的条数占比 | 基准文件存在但 facts 为空（待 M3 填写）。不写 0 |
| `mos` | — | score_1_5 | manual_only | 可懂度主观评分均值。脚本只产出评分表模板，不生成、不推断任何分数 |  |

## 状态含义

- **design**：设计估算，不能当实测结论
- **measured**：脚本实测（含真实播放记录或真实模型）
- **measured_summary**：真机实测的汇总值（次数/均值/最大值），不是逐次数据
- **rule_based**：规则近似，定义见右栏；不等于人工判定
- **simulated**：mock 环境模拟，接真模型/真机后需重跑
- **skipped**：缺输入，未计算（不是 0）
- **invalid_input**：输入不自洽，拒绝计算
- **manual_only**：人工评分，脚本不填

## 重排逐轮

| 轮 | provider | 规划 ms | 段数 | 总字数 | 改动段数 | 与上轮重叠段数 |
|---|---|---|---|---|---|---|
| 1 | mock | 3351 | 8 | 1949 | — | — |
| 2 | mock | 3343 | 8 | 2061 | 8 | 0 |
| 3 | mock | 3351 | 8 | 2072 | 7 | 4 |

## 还缺什么

- `fact_accuracy`：需要 M3 的人工预审基准（`eval/baseline.json`），脚本只做关键词命中比对。
- `perceptible_gap_rate`：已有 `eval/playback.json` 的汇总口径；若要逐次分布，需补 `gapsMs` 数组。
- `mos`：需要真人评分表（`eval/mos_template.csv`），**不录原始人声**。
