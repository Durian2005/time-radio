#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
实时 TTS 时延探针
-----------------
回答一个问题：从「文字进来」到「第一个音频块到手」要多久？

这是「实时文本转语音播放」能不能成立的唯一硬指标。
- TTFB（首字节时延）决定用户点下去到听见声音的等待
- 总耗时 / 音频时长 决定「边合成边播」是否追得上播放速度

用法：
    python tools/rt_probe.py                  # 跑默认的四档长度
    python tools/rt_probe.py --text "你好"    # 指定文本
    python tools/rt_probe.py --with-ffmpeg    # 额外测年代腔滤镜的耗时
"""

import argparse
import asyncio
import os
import subprocess
import sys
import tempfile
import time

import edge_tts

VOICE = "zh-CN-YunyangNeural"
RATE = "-10%"
# edge-tts 默认输出 audio-24khz-48kbitrate-mono-mp3
BYTES_PER_SEC = 48000 / 8

FFMPEG = r"E:\ffmpeg\bin\ffmpeg.exe"

CASES = [
    ("一句话", "各位听众，晚上好。"),
    ("三句", "各位听众，晚上好。这里是城市广播电台。现在为您播送今晚的节目。"),
    ("一段",
     "各位听众，晚上好。这里是城市广播电台，现在为您播送今晚的节目。"
     "今天的天气，晴，微风，最高气温二十二度。明天白天多云，气温略有回升。"),
    ("整期开场（约 200 字）",
     "各位听众，晚上好。这里是城市广播电台，现在为您播送今晚的节目。"
     "今天是十月二十六号，星期一，农历九月初六。今天的天气，晴，微风，"
     "最高气温二十二度，最低气温十五度。明天白天多云，气温略有回升，"
     "早晚温差较大，请听众朋友们注意添衣。下面播送一则本市的简短消息。"
     "今年秋季，我市的公共交通线路又有了新的调整，新增三条公交线路，"
     "方便市民出行。接下来，请欣赏今晚的第一首歌曲。"),
]

SPLIT_MARKS = "。！？；"


async def synth(text, voice=VOICE, rate=RATE):
    """返回 (TTFB秒, 总耗时秒, 音频字节数, 音频块数)"""
    t0 = time.perf_counter()
    ttfb = None
    total_bytes = 0
    chunks = 0

    comm = edge_tts.Communicate(text, voice, rate=rate)
    async for chunk in comm.stream():
        if chunk["type"] == "audio":
            if ttfb is None:
                ttfb = time.perf_counter() - t0
            total_bytes += len(chunk["data"])
            chunks += 1

    total = time.perf_counter() - t0
    return (ttfb if ttfb is not None else total), total, total_bytes, chunks


def split_sentences(text):
    out, buf = [], ""
    for ch in text:
        buf += ch
        if ch in SPLIT_MARKS:
            if buf.strip():
                out.append(buf.strip())
            buf = ""
    if buf.strip():
        out.append(buf.strip())
    return out


def run_ffmpeg_chain(src, dst):
    """年代腔滤镜，测处理耗时"""
    chain = (
        "[0:a]aformat=channel_layouts=mono,"
        "highpass=f=300,lowpass=f=3400,"
        "equalizer=f=1800:width_type=q:w=1.2:g=3,"
        "acompressor=threshold=-20dB:ratio=3.5:attack=5:release=80,"
        "asoftclip=type=tanh:threshold=0.85,"
        "tremolo=f=0.35:d=0.12[voice];"
        "anoisesrc=color=pink:amplitude=0.0035:sample_rate=44100[nz];"
        "[voice][nz]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,"
        "loudnorm=I=-16:TP=-1.5:LRA=11[out]"
    )
    t0 = time.perf_counter()
    r = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
         "-i", src, "-filter_complex", chain, "-map", "[out]",
         "-ac", "1", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "96k", dst],
        capture_output=True
    )
    elapsed = time.perf_counter() - t0
    return (elapsed, r.returncode == 0, r.stderr.decode("utf-8", "ignore")[:200])


def fmt(sec):
    if sec is None:
        return "-"
    if sec < 1:
        return f"{sec * 1000:.0f} ms"
    return f"{sec:.2f} s"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--text", default=None)
    ap.add_argument("--voice", default=VOICE)
    ap.add_argument("--rate", default=RATE)
    ap.add_argument("--with-ffmpeg", action="store_true")
    args = ap.parse_args()

    print()
    print("=" * 78)
    print("实时 TTS 时延探针   voice=%s  rate=%s" % (args.voice, args.rate))
    print("=" * 78)

    cases = [("自定义", args.text)] if args.text else CASES

    rows = []
    for name, text in cases:
        try:
            ttfb, total, nbytes, nchunks = asyncio.run(synth(text, args.voice, args.rate))
        except Exception as e:
            print(f"  [失败] {name}: {e}")
            continue
        audio_sec = nbytes / BYTES_PER_SEC
        rtf = total / audio_sec if audio_sec else 0
        rows.append((name, len(text), ttfb, total, audio_sec, rtf, nbytes))

    print()
    print(f"{'用例':<20}{'字数':>5}{'首字节':>10}{'总耗时':>10}{'音频时长':>10}{'RTF':>8}")
    print("-" * 78)
    for name, nchar, ttfb, total, audio_sec, rtf, nbytes in rows:
        print(f"{name:<20}{nchar:>5}{fmt(ttfb):>12}{fmt(total):>11}{fmt(audio_sec):>11}{rtf:>8.2f}")
    print("-" * 78)
    print("RTF = 合成耗时 / 音频时长。小于 1 才追得上播放速度（边合成边播的前提）。")

    # ---- 分段合成：模拟「边合成边播」 ----
    if rows:
        name, text = cases[-1]
        sents = split_sentences(text)
        print()
        print("分段合成（模拟边合成边播）  末个用例共 %d 句" % len(sents))
        print("-" * 78)
        print(f"{'句':>3}{'字数':>5}{'首字节':>11}{'总耗时':>11}{'音频':>9}  内容")
        print("-" * 78)

        first_ttfb = None
        acc_audio = 0.0
        acc_time = 0.0
        for i, s in enumerate(sents, 1):
            ttfb, total, nbytes, _ = asyncio.run(synth(s, args.voice, args.rate))
            audio_sec = nbytes / BYTES_PER_SEC
            if first_ttfb is None:
                first_ttfb = ttfb
            acc_audio += audio_sec
            acc_time += total
            short = s if len(s) <= 14 else s[:13] + "…"
            print(f"{i:>3}{len(s):>5}{fmt(ttfb):>13}{fmt(total):>12}{fmt(audio_sec):>10}  {short}")

        print("-" * 78)
        print("第一句出声: %s" % fmt(first_ttfb))
        print("全部合成完: %s   合成出的音频总长: %s" % (fmt(acc_time), fmt(acc_audio)))
        if first_ttfb is not None:
            print("=> 若边合成边播，用户等待 %.1f 秒就能听到第一句。" % first_ttfb)

    # ---- 音效链耗时 ----
    if args.with_ffmpeg and rows:
        print()
        print("年代腔滤镜耗时（叠加在合成之后）")
        print("-" * 78)
        name, text = cases[-1]
        tmpdir = tempfile.mkdtemp(prefix="rtprobe_")
        src = os.path.join(tmpdir, "src.mp3")
        dst = os.path.join(tmpdir, "out.mp3")
        asyncio.run(save(text, src, args.voice, args.rate))
        elapsed, ok, err = run_ffmpeg_chain(src, dst)
        if ok:
            print("处理 1 段约 %.0f 秒的音频：%s" % (rows[-1][4], fmt(elapsed)))
            print("=> 实时链路里加音效链，会额外增加这个量级的时延。")
        else:
            print("滤镜失败：" + err)
        try:
            os.remove(src)
            os.remove(dst)
            os.rmdir(tmpdir)
        except OSError:
            pass

    print()


async def save(text, path, voice, rate):
    comm = edge_tts.Communicate(text, voice, rate=rate)
    await comm.save(path)


if __name__ == "__main__":
    main()
