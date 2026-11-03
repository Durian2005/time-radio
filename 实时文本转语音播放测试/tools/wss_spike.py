# 探针：微软 edge TTS 的 WebSocket 能不能一条连接做多次合成？
import asyncio, time, uuid, sys, json
sys.stdout.reconfigure(encoding='utf-8')
import aiohttp
import edge_tts.constants as C
from edge_tts.drm import DRM as _DRM
generate_sec_ms_gec = _DRM.generate_sec_ms_gec

LOOP = asyncio.new_event_loop()
asyncio.set_event_loop(LOOP)

URL = f"wss://{C.BASE_URL}/edge/v1?TrustedClientToken={C.TRUSTED_CLIENT_TOKEN}" \
      f"&Sec-MS-GEC={generate_sec_ms_gec()}&Sec-MS-GEC-Version={C.SEC_MS_GEC_VERSION}" \
      f"&ConnectionId={uuid.uuid4().hex}"

VOICE = "zh-CN-YunyangNeural"
FMT = "audio-24khz-48kbitrate-mono-mp3"

def config_msg():
    body = {'context': {'synthesis': {'audio': {
        'metadataoptions': {'sentenceBoundaryEnabled': 'false', 'wordBoundaryEnabled': 'false'},
        'outputFormat': FMT}}}}
    return ("X-Timestamp:{ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n"
            + json.dumps(body, separators=(',', ':')))

def ssml_msg(text, rid):
    ssml = (f"<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>"
            f"<voice name='{VOICE}'><prosody rate='-10%'>{text}</prosody></voice></speak>")
    return ("X-RequestId:{rid}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:{ts}Z\r\nPath:ssml\r\n\r\n"
            + ssml)

async def turn(ws, text, idx, t_conn):
    rid = uuid.uuid4().hex
    ts = time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime())
    await ws.send_str(ssml_msg(text, rid).format(rid=rid, ts=ts).encode() if False else ssml_msg(text, rid).replace('{rid}', rid).replace('{ts}', ts))
    t0 = time.time()
    first = None
    audio = 0
    while True:
        msg = await asyncio.wait_for(ws.receive(), timeout=20)
        if msg.type == aiohttp.WSMsgType.BINARY:
            # 前 2 字节是 header 长度（大端）
            hl = int.from_bytes(msg.data[:2], 'big')
            hdr = msg.data[2:2 + hl].decode('utf-8', 'ignore')
            if 'Path:audio' in hdr:
                if first is None:
                    first = time.time() - t0
                audio += len(msg.data) - 2 - hl
        elif msg.type == aiohttp.WSMsgType.TEXT:
            if 'Path:turn.end' in msg.data:
                break
        else:
            break
    return first, time.time() - t0, audio

async def main():
    t_conn = time.time()
    async with aiohttp.ClientSession() as s:
        async with s.ws_connect(URL, headers={'Pragma': 'no-cache'}, timeout=aiohttp.ClientWSTimeout(ws_close=10)) as ws:
            conn_ms = int((time.time() - t_conn) * 1000)
            ts = time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime())
            await ws.send_str(config_msg().replace('{ts}', ts))
            print(f"  连接建立 {conn_ms}ms")

            texts = ["第一条测试，一条连接里的第一次合成。", "第二条测试，复用同一条连接。", "第三条测试，再复用一次。"]
            for i, t in enumerate(texts):
                try:
                    first, total, audio = await turn(ws, t, i, t_conn)
                    print(f"  第 {i+1} 次: 首包 {int((first or 0)*1000)}ms  完成 {int(total*1000)}ms  音频 {audio} 字节")
                except Exception as e:
                    print(f"  第 {i+1} 次失败: {type(e).__name__}: {str(e)[:80]}")
                    break

LOOP.run_until_complete(main())
