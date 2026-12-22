"""Watch Together (Guarda Insieme) real-time synchronization backend.

Manages real-time watch party rooms, participant state, chat history, and WebSocket
broadcast events (play, pause, seek, sync drift corrections, media change, and chat).
"""

from __future__ import annotations

import asyncio
import collections
import json
import logging
import os
import secrets
import string
import time
from typing import Any, Dict, List, Optional, Set

from fastapi import APIRouter, Depends, HTTPException, Query, Request, WebSocket, WebSocketDisconnect, status
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, Field, field_validator

from auth import bearer, token_hash
from db import connect, now
from security import (
    CONTROL_CHARS_RE,
    create_ws_ticket,
    limit_requests,
    sanitize_avatar_url,
    sanitize_display_name,
    sanitize_guest_color,
    validate_room_code,
    validate_slug,
    verify_ws_ticket,
)

log = logging.getLogger("streaming-dashboard")

router = APIRouter(prefix="/party", tags=["watch-party"])

MAX_ACTIVE_ROOMS = 500
MAX_ROOM_MEMBERS = 50
MAX_WS_MESSAGE_CHARS = 8192
MAX_WS_CONNECTIONS_PER_IP = 20

_ws_connections_per_ip: Dict[str, int] = collections.defaultdict(int)


def _ws_client_ip(websocket: WebSocket) -> str:
    client_host = websocket.client.host if websocket.client else "unknown"
    trust_proxy = os.environ.get("SC_TRUST_PROXY", "0") == "1" or client_host in (
        "127.0.0.1",
        "::1",
        "localhost",
    )
    if trust_proxy:
        xff = websocket.headers.get("x-forwarded-for")
        if xff:
            first_ip = xff.split(",")[0].strip()
            if first_ip:
                return first_ip[:64]
        xri = websocket.headers.get("x-real-ip")
        if xri:
            return xri.strip()[:64]
    return client_host[:64]


# --------------------------------------------------------------------------- #
# Helpers & Token Authentication
# --------------------------------------------------------------------------- #

def get_account_from_token(token: str) -> Optional[Dict[str, Any]]:
    """Resolve an account dict from a short-lived ws ticket or raw session token string."""
    if not token:
        return None
    try:
        if token.startswith("ws."):
            ws_account_id = verify_ws_ticket(token)
            if ws_account_id is None:
                return None
            with connect() as conn:
                row = conn.execute(
                    "SELECT id, name, role, color, profile_picture FROM accounts WHERE id = ?",
                    (ws_account_id,),
                ).fetchone()
                if row:
                    return dict(row)
            return None

        with connect() as conn:
            row = conn.execute(
                """
                SELECT a.id, a.name, a.role, a.color, a.profile_picture
                FROM sessions s
                JOIN accounts a ON a.id = s.account_id
                WHERE s.token_hash = ? AND s.expires_at > ?
                """,
                (token_hash(token), now()),
            ).fetchone()
            if row:
                return dict(row)
    except Exception as exc:
        log.warning("error validating party token: %s", exc)
    return None


def get_party_account_optional(
    request: Request,
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer),
) -> Optional[Dict[str, Any]]:
    """Try to resolve an authenticated account from Bearer header or HTTP session cookie. Returns None if unauthenticated."""
    if credentials and credentials.scheme.lower() == "bearer" and credentials.credentials:
        acc = get_account_from_token(credentials.credentials)
        if acc:
            return acc
    cookie_token = request.cookies.get("streamapp_session")
    if cookie_token:
        acc = get_account_from_token(cookie_token)
        if acc:
            return acc
    return None


def get_party_account(
    request: Request,
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer),
) -> Dict[str, Any]:
    """Authenticate user for Watch Together endpoints via Bearer header or HTTP session cookie."""
    acc = get_party_account_optional(request, credentials)
    if acc:
        return acc
    raise HTTPException(status_code=401, detail="Not signed in")


def resolve_party_participant(
    account: Optional[Dict[str, Any]] = None,
    guest_id: Optional[str] = None,
    guest_name: Optional[str] = None,
    guest_color: Optional[str] = None,
    guest_avatar: Optional[str] = None,
    room: Optional["PartyRoom"] = None,
) -> Dict[str, Any]:
    """Return the authenticated account or build a stable, sanitized guest participant.

    If two different devices/browsers (distinguished by `guest_id`) join the same room
    while logged into the same account (e.g. both using the default `Admin` profile),
    the second device is assigned a distinct participant ID so both devices can sync
    independently without colliding.
    """
    gid = (guest_id or "").strip()[:64]

    if account:
        base_id = int(account["id"])
        if room is not None and gid:
            bound_gid = room.member_client_ids.get(base_id)
            if bound_gid is None:
                room.member_client_ids[base_id] = gid
            elif bound_gid != gid:
                # Another device is already in this room under the same account ID.
                # Derive a deterministic device-scoped participant ID for this second device.
                device_id = (abs(hash(f"acct-{base_id}-{gid}")) % 900000) + 100000
                if device_id == base_id:
                    device_id += 1
                room.member_client_ids[device_id] = gid
                return {
                    **account,
                    "id": device_id,
                    "_client_id": gid,
                }
        return {
            **account,
            "_client_id": gid,
        }

    if not gid:
        gid = f"guest-{secrets.token_hex(4)}"

    # Deterministic positive integer ID for this guest
    numeric_id = (abs(hash(gid)) % 900000) + 100000
    raw_name = (guest_name or "").strip()
    try:
        display_name = sanitize_display_name(raw_name, max_length=32) if raw_name else f"Ospite {str(numeric_id)[-3:]}"
    except ValueError:
        display_name = f"Ospite {str(numeric_id)[-3:]}"
    color = sanitize_guest_color(guest_color, default="#f59e0b")
    avatar = sanitize_avatar_url(guest_avatar)

    return {
        "id": numeric_id,
        "name": display_name,
        "color": color,
        "profile_picture": avatar,
        "profilePicture": avatar,
        "isGuest": True,
        "_client_id": gid,
    }


def generate_room_code(length: int = 6) -> str:
    """Generate a friendly, collision-resistant room code like 'KMV492' (letters + digits)."""
    # Prefix uses unambiguous letters only so codes never look like numeric/scientific notation in URL parsers
    clean_letters = "".join(c for c in string.ascii_uppercase if c not in "OI")
    prefix = "".join(secrets.choice(clean_letters) for _ in range(length // 2))
    suffix = "".join(secrets.choice(string.digits) for _ in range(length - (length // 2)))
    return f"{prefix}{suffix}"


# --------------------------------------------------------------------------- #
# Schemas
# --------------------------------------------------------------------------- #

class MediaPayload(BaseModel):
    slug: str = Field(min_length=1, max_length=200)
    tmdbId: Optional[int] = Field(default=None, ge=0, le=100_000_000)
    type: str = Field(min_length=2, max_length=16)  # "movie" or "tv"
    season: Optional[int] = Field(default=None, ge=0, le=1000)
    episode: Optional[int] = Field(default=None, ge=0, le=10000)
    titleName: Optional[str] = Field(default=None, max_length=300)
    lang: Optional[str] = Field(default=None, max_length=12)
    provider: Optional[str] = Field(default=None, max_length=24)

    @field_validator("slug")
    @classmethod
    def slug_ok(cls, value: str) -> str:
        return validate_slug(value)

    @field_validator("type")
    @classmethod
    def type_ok(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if cleaned not in ("movie", "tv", "series"):
            raise ValueError("type must be 'movie' or 'tv'")
        return "tv" if cleaned == "series" else cleaned

    @field_validator("titleName")
    @classmethod
    def title_ok(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.replace("<", "").replace(">", "").replace("\x00", "").strip()
        return cleaned[:300] or None

    @field_validator("lang")
    @classmethod
    def lang_ok(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip().lower()
        if not cleaned:
            return None
        if not all(c.isalpha() or c == "-" for c in cleaned) or len(cleaned) > 10:
            raise ValueError("invalid language code")
        return cleaned

    @field_validator("provider")
    @classmethod
    def provider_ok(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip().lower()
        if not cleaned:
            return None
        if cleaned not in ("vixsrc", "bingeapi"):
            raise ValueError("invalid provider")
        return cleaned


class CreatePartyRequest(BaseModel):
    media: MediaPayload
    initialTime: float = Field(default=0.0, ge=0.0)
    isPlaying: bool = Field(default=False)
    guestId: Optional[str] = None
    guestName: Optional[str] = None
    guestColor: Optional[str] = None
    guestAvatar: Optional[str] = None


class PartyMemberInfo(BaseModel):
    id: int
    name: str
    color: str
    profilePicture: Optional[str] = None
    isHost: bool = False


class PartyPlaybackState(BaseModel):
    time: float = 0.0
    isPlaying: bool = False
    lastUpdated: int = 0


class PartyRoomState(BaseModel):
    code: str
    media: MediaPayload
    hostId: int
    members: List[PartyMemberInfo]
    state: PartyPlaybackState
    chatHistory: List[Dict[str, Any]] = []
    createdAt: int


# --------------------------------------------------------------------------- #
# In-Memory Party Room Manager
# --------------------------------------------------------------------------- #

class PartyRoom:
    def __init__(
        self,
        code: str,
        media: MediaPayload,
        host_account: Dict[str, Any],
        initial_time: float = 0.0,
        is_playing: bool = False,
    ):
        self.code = code
        self.media = media
        self.host_id = host_account["id"]
        self.created_at = int(time.time() * 1000)
        self.last_activity: float = time.time()
        self.state = PartyPlaybackState(
            time=initial_time,
            isPlaying=is_playing,
            lastUpdated=self.created_at,
        )
        self.members: Dict[int, Dict[str, Any]] = {
            host_account["id"]: {
                "id": host_account["id"],
                "name": host_account["name"],
                "color": host_account.get("color", "#6366f1"),
                "profilePicture": host_account.get("profile_picture"),
                "isHost": True,
            }
        }
        self.member_last_seen: Dict[int, float] = {host_account["id"]: time.time()}
        self.member_client_ids: Dict[int, str] = {}
        if host_account.get("_client_id"):
            self.member_client_ids[host_account["id"]] = str(host_account["_client_id"])
        self.last_explicit_event_at: float = 0.0
        # account_id -> set of active WebSockets (supports multiple tabs / reconnects)
        self.connections: Dict[int, Set[WebSocket]] = {}
        # Recent chat messages persisted in memory for participants who join or reconnect
        self.chat_history: List[Dict[str, Any]] = []
        # Recent broadcast events buffered for HTTP polling fallback clients
        self.recent_events: List[Dict[str, Any]] = []
        self.lock = asyncio.Lock()

    def touch(self, account_id: Optional[int] = None):
        self.last_activity = time.time()
        if account_id is not None:
            self.member_last_seen[account_id] = self.last_activity

    def record_event(self, event: Dict[str, Any]):
        now_ms = int(time.time() * 1000)
        if not hasattr(self, "_last_ts"):
            self._last_ts = 0
        if "timestamp" not in event:
            if now_ms <= self._last_ts:
                now_ms = self._last_ts + 1
            event["timestamp"] = now_ms
        else:
            if event["timestamp"] <= self._last_ts:
                event["timestamp"] = self._last_ts + 1
        self._last_ts = event["timestamp"]

        if "id" not in event:
            event["id"] = f"{event['timestamp']}-{secrets.token_hex(4)}"
        self.recent_events.append(event)
        if len(self.recent_events) > 100:
            self.recent_events.pop(0)

    async def ensure_member(self, account: Dict[str, Any]) -> bool:
        """Register or refresh a member in the room. Returns True if this member is newly joined."""
        account_id = account["id"]
        self.touch(account_id)
        is_new = False
        async with self.lock:
            if account_id not in self.members:
                if len(self.members) >= MAX_ROOM_MEMBERS:
                    raise HTTPException(status_code=403, detail="Watch party room is full")
                new_member = {
                    "id": account_id,
                    "name": account["name"],
                    "color": account.get("color", "#6366f1"),
                    "profilePicture": account.get("profile_picture") or account.get("profilePicture"),
                    "isHost": (account_id == self.host_id),
                }
                self.members[account_id] = new_member
                is_new = True

        if is_new:
            log.info("User %s (%s) joined room %s", account["name"], account_id, self.code)
            await self.broadcast({
                "type": "MEMBER_JOINED",
                "member": self.members[account_id],
                "members": list(self.members.values()),
            }, exclude_account_id=account_id)
        return is_new

    def get_room_state_dict(self) -> Dict[str, Any]:
        state_dump = self.state.model_dump()
        if self.state.isPlaying and self.state.lastUpdated > 0:
            elapsed = (time.time() * 1000 - self.state.lastUpdated) / 1000.0
            if elapsed >= 0.5:
                state_dump["time"] = round(self.state.time + min(10.0, elapsed), 2)

        return {
            "code": self.code,
            "media": self.media.model_dump(),
            "hostId": self.host_id,
            "members": [
                {
                    "id": m["id"],
                    "name": m["name"],
                    "color": m.get("color", "#6366f1"),
                    "profilePicture": m.get("profilePicture") or m.get("profile_picture"),
                    "isHost": (m["id"] == self.host_id),
                }
                for m in self.members.values()
            ],
            "state": state_dump,
            "chatHistory": list(self.chat_history),
            "createdAt": self.created_at,
        }

    async def broadcast(self, message: Dict[str, Any], exclude_account_id: Optional[int] = None):
        """Broadcast a JSON message to all connected WebSocket participants and record to recent_events."""
        self.record_event(message)
        payload = json.dumps(message)
        dead_connections = []
        for account_id, sockets in list(self.connections.items()):
            if exclude_account_id and account_id == exclude_account_id:
                continue
            for ws in list(sockets):
                try:
                    await ws.send_text(payload)
                except Exception:
                    dead_connections.append((account_id, ws))

        for account_id, ws in dead_connections:
            if account_id in self.connections:
                self.connections[account_id].discard(ws)
                if not self.connections[account_id]:
                    del self.connections[account_id]


class PartyManager:
    def __init__(self):
        self.rooms: Dict[str, PartyRoom] = {}
        self._lock = asyncio.Lock()

    async def create_room(
        self,
        media: MediaPayload,
        host_account: Dict[str, Any],
        initial_time: float = 0.0,
        is_playing: bool = False,
    ) -> PartyRoom:
        async with self._lock:
            if len(self.rooms) >= MAX_ACTIVE_ROOMS:
                # Evict stale rooms without active connections
                now_ts = time.time()
                stale_codes = [
                    c for c, r in self.rooms.items()
                    if not r.connections and (now_ts - r.last_activity) > 120.0
                ]
                for c in stale_codes:
                    self.rooms.pop(c, None)
                if len(self.rooms) >= MAX_ACTIVE_ROOMS:
                    raise HTTPException(status_code=503, detail="Maximum active watch party rooms reached")

            for _ in range(10):
                code = generate_room_code()
                if code not in self.rooms:
                    break
            else:
                code = f"ROOM-{int(time.time()) % 10000}"

            clean_code = code.upper().strip()
            room = PartyRoom(clean_code, media, host_account, initial_time, is_playing)
            self.rooms[clean_code] = room
            log.info("Watch party created: %s by user %s (%s)", clean_code, host_account["name"], media.titleName)
            return room

    async def get_room(self, code: str) -> Optional[PartyRoom]:
        clean = validate_room_code(code)
        if not clean:
            return None
        return self.rooms.get(clean)

    async def remove_room_if_empty(self, code: str, delay_seconds: float = 120.0):
        """Wait a grace period (e.g. 120s) before removing an empty room to survive page reloads and brief reconnects."""
        if delay_seconds > 0:
            await asyncio.sleep(delay_seconds)
        async with self._lock:
            clean_code = code.upper().strip()
            room = self.rooms.get(clean_code)
            if room:
                has_recent_http = (time.time() - room.last_activity) < 120.0
                if not room.connections and not has_recent_http:
                    log.info("Cleaning up empty watch party room after grace period: %s", clean_code)
                    self.rooms.pop(clean_code, None)


party_manager = PartyManager()


# --------------------------------------------------------------------------- #
# Event Application Helper
# --------------------------------------------------------------------------- #

async def apply_room_event(
    room: PartyRoom,
    account: Dict[str, Any],
    msg: Dict[str, Any],
    exclude_ws_account_id: Optional[int] = None,
) -> Optional[Dict[str, Any]]:
    """Applies a sync, playback, or chat event to the room state and broadcasts it."""
    account_id = account["id"]
    room.touch(account_id)
    event_type = msg.get("type")
    raw_time = msg.get("time")
    try:
        cur_time = float(raw_time) if (raw_time is not None and raw_time != "") else float(room.state.time)
    except (ValueError, TypeError):
        cur_time = float(room.state.time)

    if event_type == "PLAY":
        async with room.lock:
            room.state.isPlaying = True
            room.state.time = max(0.0, cur_time)
            room.state.lastUpdated = int(time.time() * 1000)
            room.last_explicit_event_at = time.time()
        event = {
            "type": "PLAY",
            "time": room.state.time,
            "senderId": account_id,
            "senderName": account["name"],
            "timestamp": room.state.lastUpdated,
        }
        await room.broadcast(event, exclude_account_id=exclude_ws_account_id)
        return event

    elif event_type == "PAUSE":
        async with room.lock:
            room.state.isPlaying = False
            room.state.time = max(0.0, cur_time)
            room.state.lastUpdated = int(time.time() * 1000)
            room.last_explicit_event_at = time.time()
        event = {
            "type": "PAUSE",
            "time": room.state.time,
            "senderId": account_id,
            "senderName": account["name"],
            "timestamp": room.state.lastUpdated,
        }
        await room.broadcast(event, exclude_account_id=exclude_ws_account_id)
        return event

    elif event_type == "SEEK":
        async with room.lock:
            room.state.time = max(0.0, cur_time)
            room.state.lastUpdated = int(time.time() * 1000)
            room.last_explicit_event_at = time.time()
        event = {
            "type": "SEEK",
            "time": room.state.time,
            "senderId": account_id,
            "senderName": account["name"],
            "timestamp": room.state.lastUpdated,
        }
        await room.broadcast(event, exclude_account_id=exclude_ws_account_id)
        return event

    elif event_type == "SYNC_TICK":
        if account_id == room.host_id:
            # Ignore stale host heartbeats right after an explicit SEEK / PLAY / PAUSE / CHANGE_MEDIA
            # so a guest's or host's backward seek is never overwritten by an in-flight tick.
            if (time.time() - room.last_explicit_event_at) < 4.5:
                return None
            async with room.lock:
                room.state.time = max(0.0, cur_time)
                room.state.isPlaying = bool(msg.get("isPlaying", room.state.isPlaying))
                room.state.lastUpdated = int(time.time() * 1000)
            event = {
                "type": "SYNC_TICK",
                "time": room.state.time,
                "isPlaying": room.state.isPlaying,
                "timestamp": room.state.lastUpdated,
            }
            await room.broadcast(event, exclude_account_id=exclude_ws_account_id)
            return event
        return None

    elif event_type in ("CHANGE_MEDIA", "MEDIA_CHANGED"):
        new_media_raw = msg.get("media")
        if new_media_raw:
            try:
                new_media = MediaPayload(**new_media_raw)
                time_val = max(0.0, float(msg.get("time", 0.0)))
                # If changing media (different slug, season, or episode), always reset time to 0.0
                is_different_media = (
                    room.media is None
                    or new_media.slug != room.media.slug
                    or new_media.season != room.media.season
                    or new_media.episode != room.media.episode
                )
                if is_different_media:
                    time_val = 0.0

                async with room.lock:
                    room.media = new_media
                    room.state.time = time_val
                    if is_different_media:
                        room.state.isPlaying = False
                    room.state.lastUpdated = int(time.time() * 1000)
                    room.last_explicit_event_at = time.time()
                event = {
                    "type": "CHANGE_MEDIA",
                    "media": new_media.model_dump(),
                    "time": time_val,
                    "senderId": account_id,
                    "senderName": account["name"],
                    "timestamp": room.state.lastUpdated,
                }
                await room.broadcast(event)
                return event
            except Exception as exc:
                log.warning("Invalid media payload: %s", exc)
        return None

    elif event_type == "CHAT":
        raw_text = CONTROL_CHARS_RE.sub("", str(msg.get("text", "")))
        text = raw_text.strip()[:500]
        if text:
            now_ms = int(time.time() * 1000)
            chat_msg = {
                "id": f"{now_ms}-{secrets.token_hex(4)}",
                "type": "CHAT",
                "text": text,
                "timestamp": now_ms,
                "sender": {
                    "id": account_id,
                    "name": account["name"],
                    "color": account.get("color", "#6366f1"),
                    "profilePicture": account.get("profile_picture") or account.get("profilePicture"),
                },
            }
            async with room.lock:
                room.chat_history.append(chat_msg)
                if len(room.chat_history) > 100:
                    room.chat_history.pop(0)
            # Broadcast to everyone including sender
            await room.broadcast(chat_msg)
            return chat_msg
        return None

    return None


# --------------------------------------------------------------------------- #
# REST Endpoints
# --------------------------------------------------------------------------- #

@router.get("/ws-ticket")
async def get_ws_ticket_endpoint(
    raw_account: Optional[Dict[str, Any]] = Depends(get_party_account_optional),
) -> Dict[str, Any]:
    """Issue a short-lived HMAC-signed WebSocket authentication ticket so the
    raw httpOnly session token never has to be exposed to browser JavaScript.
    """
    if not raw_account:
        return {"ticket": None}
    return {"ticket": create_ws_ticket(int(raw_account["id"]))}


@router.post(
    "/create",
    response_model=PartyRoomState,
    dependencies=[Depends(limit_requests("party_create", 15, 60.0))],
)
async def create_party_endpoint(
    body: CreatePartyRequest,
    raw_account: Optional[Dict[str, Any]] = Depends(get_party_account_optional),
):
    """Create a new Watch Together party room for the specified movie or episode."""
    account = resolve_party_participant(
        account=raw_account,
        guest_id=body.guestId,
        guest_name=body.guestName,
        guest_color=body.guestColor,
        guest_avatar=body.guestAvatar,
    )
    room = await party_manager.create_room(body.media, account, body.initialTime, body.isPlaying)
    return room.get_room_state_dict()


@router.get("/{code}", response_model=PartyRoomState)
async def get_party_endpoint(code: str):
    """Retrieve the current state of a Watch Together room."""
    room = await party_manager.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Watch party room not found")
    room.touch()
    return room.get_room_state_dict()


@router.post("/{code}/event", dependencies=[Depends(limit_requests("party_event", 60, 60.0))])
async def post_party_event_endpoint(
    code: str,
    body: Dict[str, Any],
    guest_id: Optional[str] = Query(default=None),
    guest_name: Optional[str] = Query(default=None),
    guest_color: Optional[str] = Query(default=None),
    guest_avatar: Optional[str] = Query(default=None),
    raw_account: Optional[Dict[str, Any]] = Depends(get_party_account_optional),
):
    """Submit an event (PLAY, PAUSE, SEEK, SYNC_TICK, CHANGE_MEDIA, CHAT) via HTTP fallback."""
    room = await party_manager.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Watch party room not found")

    g_id = guest_id or body.get("guestId")
    g_name = guest_name or body.get("guestName")
    g_color = guest_color or body.get("guestColor")
    g_avatar = guest_avatar or body.get("guestAvatar")

    account = resolve_party_participant(
        account=raw_account,
        guest_id=g_id,
        guest_name=g_name,
        guest_color=g_color,
        guest_avatar=g_avatar,
        room=room,
    )
    await room.ensure_member(account)
    event_payload = body.get("event") if isinstance(body.get("event"), dict) else body
    applied = await apply_room_event(room, account, event_payload, exclude_ws_account_id=None)
    return {
        "ok": True,
        "room": room.get_room_state_dict(),
        "event": applied,
        "yourAccountId": account["id"],
        "now": int(time.time() * 1000),
    }


@router.get("/{code}/poll", dependencies=[Depends(limit_requests("party_poll", 120, 60.0))])
async def poll_party_endpoint(
    code: str,
    since: float = Query(default=0.0),
    guest_id: Optional[str] = Query(default=None),
    guest_name: Optional[str] = Query(default=None),
    guest_color: Optional[str] = Query(default=None),
    guest_avatar: Optional[str] = Query(default=None),
    raw_account: Optional[Dict[str, Any]] = Depends(get_party_account_optional),
):
    """Poll for new events and updated room state for HTTP sync clients."""
    room = await party_manager.get_room(code)
    if not room:
        raise HTTPException(status_code=404, detail="Watch party room not found")
    account = resolve_party_participant(
        account=raw_account,
        guest_id=guest_id,
        guest_name=guest_name,
        guest_color=guest_color,
        guest_avatar=guest_avatar,
        room=room,
    )
    await room.ensure_member(account)
    since_int = int(since)
    new_events = [ev for ev in room.recent_events if ev.get("timestamp", 0) > since_int]
    return {
        "ok": True,
        "room": room.get_room_state_dict(),
        "events": new_events,
        "yourAccountId": account["id"],
        "now": int(time.time() * 1000),
    }


@router.post("/{code}/leave")
async def leave_party_endpoint(
    code: str,
    guest_id: Optional[str] = Query(default=None),
    raw_account: Optional[Dict[str, Any]] = Depends(get_party_account_optional),
):
    """Leave the watch party room."""
    room = await party_manager.get_room(code)
    if not room:
        return {"ok": True}
    account = resolve_party_participant(account=raw_account, guest_id=guest_id, room=room)
    account_id = account["id"]
    async with room.lock:
        room.members.pop(account_id, None)
        room.member_last_seen.pop(account_id, None)
        room.member_client_ids.pop(account_id, None)
        if account_id in room.connections:
            for ws in list(room.connections[account_id]):
                try:
                    await ws.close(code=status.WS_1000_NORMAL_CLOSURE)
                except Exception:
                    pass
            room.connections.pop(account_id, None)

        if account_id == room.host_id and room.members:
            next_host_id = next(iter(room.members.keys()))
            room.host_id = next_host_id
            room.members[next_host_id]["isHost"] = True
            await room.broadcast({
                "type": "HOST_CHANGED",
                "newHostId": next_host_id,
                "members": list(room.members.values()),
            })

    await room.broadcast({
        "type": "MEMBER_LEFT",
        "memberId": account_id,
        "members": list(room.members.values()),
    })
    return {"ok": True}


# --------------------------------------------------------------------------- #
# WebSocket Endpoint
# --------------------------------------------------------------------------- #

async def handle_party_websocket(
    websocket: WebSocket,
    code: str,
    token: Optional[str] = None,
    guest_id: Optional[str] = None,
    guest_name: Optional[str] = None,
    guest_color: Optional[str] = None,
    guest_avatar: Optional[str] = None,
):
    """Handles real-time synchronization between participants in a watch party."""
    ws_ip = _ws_client_ip(websocket)
    if ws_ip != "testclient" and _ws_connections_per_ip[ws_ip] >= MAX_WS_CONNECTIONS_PER_IP:
        await websocket.close(code=1008, reason="Too many WebSocket connections")
        return

    _ws_connections_per_ip[ws_ip] += 1
    await websocket.accept()

    try:
        # 1. Authenticate user from query param, cookies, or initial AUTH message
        account = None
        if token:
            account = get_account_from_token(token)

        if not account:
            cookie_token = websocket.cookies.get("streamapp_session")
            if cookie_token:
                account = get_account_from_token(cookie_token)

        if not account:
            try:
                raw = await asyncio.wait_for(websocket.receive_text(), timeout=0.8)
                msg = json.loads(raw)
                if msg.get("type") == "AUTH" and msg.get("token"):
                    account = get_account_from_token(msg["token"])
                elif msg.get("type") == "AUTH":
                    guest_id = guest_id or msg.get("guestId")
                    guest_name = guest_name or msg.get("guestName")
                    guest_color = guest_color or msg.get("guestColor")
                    guest_avatar = guest_avatar or msg.get("guestAvatar")
            except Exception:
                pass

        # 2. Join the room
        clean_code = code.upper().strip()
        try:
            room = await party_manager.get_room(clean_code)
        except HTTPException:
            room = None
        if not room:
            await websocket.send_text(json.dumps({"type": "ERROR", "message": "Room not found"}))
            await websocket.close(code=status.WS_1000_NORMAL_CLOSURE)
            return

        # Resolve participant with room context (handles both guests and multi-device same-account)
        account = resolve_party_participant(
            account=account if (account and not account.get("isGuest")) else None,
            guest_id=guest_id,
            guest_name=guest_name,
            guest_color=guest_color,
            guest_avatar=guest_avatar,
            room=room,
        )

        account_id = account["id"]
        await room.ensure_member(account)
        async with room.lock:
            if account_id not in room.connections:
                room.connections[account_id] = set()
            room.connections[account_id].add(websocket)

        log.info("User %s (%s) connected to party %s via WebSocket", account["name"], account_id, clean_code)

        # 3. Send initial room state (including chat history) to the newly joined client
        await websocket.send_text(json.dumps({
            "type": "ROOM_STATE",
            "data": room.get_room_state_dict(),
            "yourAccountId": account_id,
        }))

        # 4. Event loop with per-WebSocket sliding-window message rate limit
        ws_msg_times: collections.deque[float] = collections.deque()
        try:
            while True:
                data_text = await websocket.receive_text()
                now_mono = time.monotonic()
                while ws_msg_times and ws_msg_times[0] <= now_mono - 10.0:
                    ws_msg_times.popleft()
                if len(ws_msg_times) >= 100:
                    await websocket.close(code=1008, reason="WebSocket message flood")
                    break
                if len(ws_msg_times) >= 40:
                    ws_msg_times.append(now_mono)
                    continue
                ws_msg_times.append(now_mono)

                if len(data_text) > MAX_WS_MESSAGE_CHARS:
                    continue
                try:
                    msg = json.loads(data_text)
                    if not isinstance(msg, dict):
                        continue
                except Exception:
                    continue

                event_type = msg.get("type")
                exclude_ws = account_id if event_type in ("PLAY", "PAUSE", "SEEK", "SYNC_TICK") else None
                await apply_room_event(room, account, msg, exclude_ws_account_id=exclude_ws)

        except WebSocketDisconnect:
            pass
        except Exception as exc:
            log.warning("WebSocket exception for %s in room %s: %s", account["name"], clean_code, exc)
        finally:
            async with room.lock:
                if account_id in room.connections:
                    room.connections[account_id].discard(websocket)
                    if not room.connections[account_id]:
                        del room.connections[account_id]
                        # Only remove from members if not active via HTTP
                        has_recent_http = (time.time() - room.member_last_seen.get(account_id, 0)) < 30.0
                        if not has_recent_http and len(room.members) > 1:
                            room.members.pop(account_id, None)

                # If host disconnected and other active connections exist, elect new host
                if account_id == room.host_id and room.connections:
                    active_account_ids = list(room.connections.keys())
                    if active_account_ids:
                        next_host_id = active_account_ids[0]
                        room.host_id = next_host_id
                        if next_host_id in room.members:
                            room.members[next_host_id]["isHost"] = True
                            log.info("Elected new host %s for room %s", room.members[next_host_id]["name"], clean_code)
                            await room.broadcast({
                                "type": "HOST_CHANGED",
                                "newHostId": next_host_id,
                                "members": list(room.members.values()),
                            })

            log.info("User %s disconnected from party %s WebSocket", account["name"], clean_code)

            # Notify remaining members
            await room.broadcast({
                "type": "MEMBER_LEFT",
                "memberId": account_id,
                "members": list(room.members.values()),
            })

            # Remove room after grace period if completely empty
            if not room.connections:
                asyncio.create_task(party_manager.remove_room_if_empty(clean_code, delay_seconds=120.0))
    finally:
        if _ws_connections_per_ip[ws_ip] <= 1:
            _ws_connections_per_ip.pop(ws_ip, None)
        else:
            _ws_connections_per_ip[ws_ip] -= 1
