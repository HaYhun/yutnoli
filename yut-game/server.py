"""윷놀이 방 서버 (FastAPI + WebSocket)

역할은 "방 코드 발급 + 메시지 중계"만 합니다.
게임 규칙 판정(던지기, 이동, 잡기)은 방장 브라우저의 static/engine.js 가 담당합니다. (알파 구조)

실행:  uvicorn server:app --host 0.0.0.0 --port 8000
접속:  http://localhost:8000
"""
import json
import random
import secrets
from pathlib import Path
from typing import Dict, Optional

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

# 영문 + 숫자 4자리. 헷갈리는 문자(0/O, 1/I)는 제외
CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
CODE_LEN = 4
MAX_HUMANS = 4
MAX_MSG_BYTES = 32 * 1024

BASE_DIR = Path(__file__).parent
STATIC_DIR = BASE_DIR / "static"

app = FastAPI(title="Yut Nori")


class Client:
    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.cid = secrets.token_hex(4)
        self.name = "플레이어"
        self.room: Optional["Room"] = None

    async def send(self, obj: dict) -> None:
        try:
            await self.ws.send_text(json.dumps(obj, ensure_ascii=False))
        except Exception:
            pass  # 끊긴 연결은 disconnect 처리에서 정리됨


class Room:
    def __init__(self, code: str, host: Client):
        self.code = code
        self.host = host
        self.guests: Dict[str, Client] = {}

    def human_count(self) -> int:
        return 1 + len(self.guests)


rooms: Dict[str, Room] = {}


def new_code() -> str:
    while True:
        code = "".join(random.choice(CODE_CHARS) for _ in range(CODE_LEN))
        if code not in rooms:
            return code


def clean_name(raw) -> str:
    name = str(raw or "").strip()[:10]
    return name or "플레이어"


async def leave_room(client: Client) -> None:
    room = client.room
    if room is None:
        return
    client.room = None
    if room.host is client:
        rooms.pop(room.code, None)
        for g in list(room.guests.values()):
            g.room = None
            await g.send({"t": "closed", "reason": "방장이 나가서 방이 닫혔습니다."})
        room.guests.clear()
    else:
        room.guests.pop(client.cid, None)
        await room.host.send({"t": "peer_leave", "cid": client.cid})


async def handle(client: Client, msg: dict) -> None:
    t = msg.get("t")

    if t == "ping":
        await client.send({"t": "pong"})

    elif t == "create":
        await leave_room(client)
        client.name = clean_name(msg.get("name"))
        room = Room(new_code(), client)
        rooms[room.code] = room
        client.room = room
        await client.send({"t": "created", "code": room.code, "cid": client.cid})

    elif t == "join":
        await leave_room(client)
        client.name = clean_name(msg.get("name"))
        code = str(msg.get("code", "")).strip().upper()
        room = rooms.get(code)
        if room is None:
            await client.send({"t": "error", "msg": "해당 코드의 방이 없습니다."})
            return
        if room.human_count() >= MAX_HUMANS:
            await client.send({"t": "error", "msg": "방이 가득 찼습니다. (최대 4명)"})
            return
        room.guests[client.cid] = client
        client.room = room
        await client.send({"t": "joined", "code": room.code, "cid": client.cid})
        await room.host.send({"t": "peer_join", "cid": client.cid, "name": client.name})

    elif t == "to_host":  # 참가자 -> 방장
        room = client.room
        if room and room.host is not client:
            await room.host.send({"t": "from", "cid": client.cid, "data": msg.get("data")})

    elif t == "bcast":  # 방장 -> 모든 참가자
        room = client.room
        if room and room.host is client:
            for g in list(room.guests.values()):
                await g.send({"t": "msg", "data": msg.get("data")})

    elif t == "to":  # 방장 -> 특정 참가자
        room = client.room
        if room and room.host is client:
            g = room.guests.get(str(msg.get("cid")))
            if g:
                await g.send({"t": "msg", "data": msg.get("data")})

    elif t == "leave":
        await leave_room(client)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    client = Client(ws)
    try:
        while True:
            raw = await ws.receive_text()
            if len(raw.encode("utf-8")) > MAX_MSG_BYTES:
                continue
            try:
                msg = json.loads(raw)
            except ValueError:
                continue
            if isinstance(msg, dict):
                await handle(client, msg)
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        await leave_room(client)


@app.get("/healthz")
async def healthz():
    return JSONResponse({"ok": True, "rooms": len(rooms)})


# 정적 파일(게임 화면). 반드시 마지막에 mount
app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
