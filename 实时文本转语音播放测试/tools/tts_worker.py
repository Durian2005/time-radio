#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
edge-tts 常驻 worker
====================
为什么要有这个文件：
    原来每次合成都是 spawn 一个 `python -m edge_tts`，实测冷启动 890ms
    （`python -c "import edge_tts"` 实测 860–930ms），占单次合成 2.5 秒的三分之一。
    这个进程只启动一次，import 只做一次，之后从 stdin 一行一个任务继续干活。

协议（stdin / stdout 各一行 JSON）：
    输入  {"id":"1","text":"...","voice":"zh-CN-YunyangNeural","rate":"-10%","out":"/abs/a.mp3"}
    输出  {"id":"1","ok":true,"ms":1234}
          {"id":"1","ok":false,"err":"..."}
    `python -c` 的坑：Windows 控制台默认 GBK，输出必须强制 UTF-8，否则中文会乱码。
"""
import sys
import os
import json
import time
import asyncio

# Windows 下 stdout 默认是本地代码页，强制改成 UTF-8 且不缓冲
try:
    sys.stdout.reconfigure(encoding='utf-8', line_buffering=True)
except Exception:
    pass
try:
    sys.stdin.reconfigure(encoding='utf-8')
except Exception:
    pass

import edge_tts  # 只 import 一次，这就是省下的 890ms

# 关键：整个进程只建一个事件循环，反复复用它。
# 踩过的坑：最初每个请求都 asyncio.run()，Windows 下 ProactorEventLoop 被反复
# 创建/关闭之后 winsock 状态会坏掉，之后所有连接都报
# "Cannot connect to host ... 指定的网络名不再可用"，
# 而同一个进程里第一次永远是成功的 —— 冷启动方式反而不受影响，极难定位。
LOOP = asyncio.new_event_loop()
asyncio.set_event_loop(LOOP)


async def _synth(text, voice, rate, out):
    communicate = edge_tts.Communicate(text, voice, rate=rate)
    await communicate.save(out)


def handle(req):
    t0 = time.time()
    out = req.get('out')
    if not out:
        return {'id': req.get('id'), 'ok': False, 'err': 'missing out'}
    tmp = out + '.part'
    try:
        LOOP.run_until_complete(_synth(
            req.get('text', ''),
            req.get('voice', 'zh-CN-YunyangNeural'),
            req.get('rate', '-10%'),
            tmp
        ))
        # 先写临时文件再改名：半成品永远不会以正式名字出现，
        # 调用方也就不会把 0 字节或截断的文件当成缓存命中。
        os.replace(tmp, out)
        return {'id': req.get('id'), 'ok': True, 'ms': int((time.time() - t0) * 1000)}
    except Exception as e:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass
        return {'id': req.get('id'), 'ok': False, 'err': str(e)[:300]}


def main():
    # 就绪信号：Node 端等到这一行才认为 worker 可用（import 已经完成）
    print(json.dumps({'ready': True}), flush=True)

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            req = json.loads(raw)
        except Exception:
            continue
        if req.get('cmd') == 'exit':
            break
        print(json.dumps(handle(req), ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
