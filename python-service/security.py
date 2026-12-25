"""Centralized security utilities, validators, rate limiting, and middleware.

Protects the backend against:
- Path Traversal & Symlink following
- Server-Side Request Forgery (SSRF)
- Stored & Reflected XSS / HTML injection
- Brute-force & automated DoS attacks (Sliding-window IP rate limiting)
- Session token exposure (Scoped HMAC WebSocket tickets)
- Missing HTTP security headers & unsafe caching of auth endpoints
"""

from __future__ import annotations

import collections
import hashlib
import hmac
import ipaddress
import logging
import os
import re
import secrets
import socket
import threading
import time
from pathlib import Path
from typing import Any, Callable, Deque, Dict, Mapping, Optional, Tuple
from urllib.parse import unquote, unquote_plus, urlparse

from fastapi import HTTPException, Request, Response
from starlette.middleware.base import BaseHTTPMiddleware

log = logging.getLogger("streaming-dashboard")

# --------------------------------------------------------------------------- #
# Constants & Regexes
# --------------------------------------------------------------------------- #

SAFE_FILENAME_RE = re.compile(r"^[a-zA-Z0-9_-]+\.(jpg|jpeg|png)$")
SAFE_SLUG_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$")
SAFE_ROOM_CODE_RE = re.compile(r"^[A-Z0-9-]{3,20}$")
SAFE_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
SAFE_HOSTNAME_RE = re.compile(
    r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$"
)
CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")

FORBIDDEN_TLDS_AND_HOSTS = (
    "localhost",
    ".local",
    ".internal",
    ".lan",
    ".arpa",
    ".localdomain",
    ".home",
    ".corp",
    "metadata.google.internal",
    "169.254.169.254",
)

# Ephemeral per-process secret (or env-provided) for short-lived WebSocket tickets
_WS_TICKET_SECRET: bytes = (
    os.environ.get("SC_WS_SECRET") or secrets.token_hex(32)
).encode("utf-8")
WS_TICKET_TTL_MS = 5 * 60 * 1000  # 5 minutes


# --------------------------------------------------------------------------- #
# Scoped HMAC WebSocket Tickets
# --------------------------------------------------------------------------- #


def create_ws_ticket(account_id: int, now_ms: Optional[int] = None) -> str:
    """Create a short-lived HMAC-signed ticket scoped exclusively to WebSocket party auth."""
    ts = now_ms if now_ms is not None else int(time.time() * 1000)
    expires_at = ts + WS_TICKET_TTL_MS
    nonce = secrets.token_hex(8)
    payload = f"ws.{account_id}.{expires_at}.{nonce}"
    sig = hmac.new(_WS_TICKET_SECRET, payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def verify_ws_ticket(ticket: str, now_ms: Optional[int] = None) -> Optional[int]:
    """Verify a `ws.<account_id>.<expires_at>.<nonce>.<sig>` ticket and return account_id."""
    if not ticket or not ticket.startswith("ws."):
        return None
    parts = ticket.split(".")
    if len(parts) != 5:
        return None
    _, acc_str, exp_str, nonce, sig = parts
    try:
        account_id = int(acc_str)
        expires_at = int(exp_str)
    except ValueError:
        return None

    cur_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    if expires_at <= cur_ms:
        return None

    payload = f"ws.{account_id}.{expires_at}.{nonce}"
    expected_sig = hmac.new(
        _WS_TICKET_SECRET, payload.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        return None
    return account_id


# --------------------------------------------------------------------------- #
# SSRF & Domain / URL Validation
# --------------------------------------------------------------------------- #


def is_ip_literal_or_private(host: str) -> bool:
    """Return True if host is an IP literal (IPv4/IPv6/integer) or resolves to a special range."""
    cleaned = host.strip().strip("[]")
    if not cleaned:
        return True
    try:
        ip = ipaddress.ip_address(cleaned)
        return True  # Disallow raw IP literals as external domains
    except ValueError:
        pass
    # Also block purely numeric / hex / octal dotted quads like 0x7f.0.0.1 or 2130706433
    if all(part.isdigit() or part.lower().startswith("0x") for part in cleaned.split(".")):
        return True
    return False


def is_safe_public_hostname(
    host: str, extra_blocked: Tuple[str, ...] = ()
) -> bool:
    """Validate that a hostname is a syntactically valid public domain name and not SSRF-prone."""
    if not host or not isinstance(host, str):
        return False
    h = host.strip().lower()
    if len(h) > 253 or len(h) < 3:
        return False
    if any(ch in h for ch in ("/", "\\", "?", "#", "@", ":", " ", "\t", "\n", "\r")):
        return False
    if CONTROL_CHARS_RE.search(h):
        return False
    if is_ip_literal_or_private(h):
        return False
    for forbidden in FORBIDDEN_TLDS_AND_HOSTS:
        if h == forbidden or h.endswith(forbidden):
            return False
    for pattern in extra_blocked:
        if pattern in h:
            return False
    if not SAFE_HOSTNAME_RE.fullmatch(h):
        return False
    # TLD must not be all-numeric
    tld = h.rsplit(".", 1)[-1]
    if tld.isdigit():
        return False
    return True


def verify_hostname_not_private_ip(host: str, timeout_seconds: float = 0.5) -> bool:
    """Resolve `host` via DNS and verify no returned IP is private, loopback, or non-global.

    Uses a bounded daemon thread so offline environments or slow DNS servers never stall
    request handlers or unit tests. If DNS fails or times out, returns True so syntactic
    validation remains decisive.
    """
    cleaned = (host or "").strip().strip("[]")
    if not cleaned:
        return False

    result_holder: list[Any] = []
    error_holder: list[BaseException] = []

    def _resolve() -> None:
        try:
            result_holder.append(socket.getaddrinfo(cleaned, None))
        except BaseException as exc:
            error_holder.append(exc)

    t = threading.Thread(target=_resolve, daemon=True)
    t.start()
    t.join(timeout=timeout_seconds)

    if t.is_alive() or error_holder or not result_holder:
        return True

    infos = result_holder[0]
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        ip_str = str(sockaddr[0]).split("%", 1)[0]
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError:
            return False
        if (
            not ip.is_global
            or ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
        ):
            return False
    return True


def validate_safe_external_url(
    url: str,
    *,
    require_https: bool = False,
    max_length: int = 600,
    extra_blocked: Tuple[str, ...] = (),
    check_dns: bool = False,
) -> str:
    """Validate that a URL uses http(s) and targets a safe public hostname."""
    if not url or not isinstance(url, str):
        raise ValueError("URL must not be empty")
    u = url.strip()
    if len(u) > max_length or CONTROL_CHARS_RE.search(u):
        raise ValueError("Invalid URL")
    parsed = urlparse(u)
    allowed_schemes = ("https",) if require_https else ("https", "http")
    if parsed.scheme.lower() not in allowed_schemes:
        raise ValueError(f"URL must use {'https' if require_https else 'http or https'}")
    if parsed.username or parsed.password:
        raise ValueError("URL must not contain credentials")
    hostname = (parsed.hostname or "").strip().lower()
    if not is_safe_public_hostname(hostname, extra_blocked=extra_blocked):
        raise ValueError("URL hostname is not allowed")
    if check_dns and not verify_hostname_not_private_ip(hostname):
        raise ValueError("URL hostname resolves to a private or non-public IP")
    return u


# --------------------------------------------------------------------------- #
# Path Traversal Protection
# --------------------------------------------------------------------------- #


def resolve_safe_upload_path(base_dir: Path, filename: str) -> Path:
    """Validate `filename` and return a canonical path strictly inside `base_dir`."""
    if not filename or not isinstance(filename, str):
        raise HTTPException(status_code=400, detail="Invalid filename")
    # Reject any path separators, traversal sequences, or non-whitelisted characters
    if (
        "/" in filename
        or "\\" in filename
        or ".." in filename
        or "\x00" in filename
        or not SAFE_FILENAME_RE.fullmatch(filename)
    ):
        raise HTTPException(status_code=400, detail="Invalid filename")

    canonical_base = base_dir.resolve()
    candidate = canonical_base / filename

    # Check symlink before resolving so a symlink inside uploads/ pointing to /etc/passwd is rejected
    if candidate.is_symlink():
        raise HTTPException(status_code=403, detail="Forbidden file")

    resolved = candidate.resolve()
    if not resolved.is_relative_to(canonical_base):
        raise HTTPException(status_code=403, detail="Path traversal detected")

    return resolved


# --------------------------------------------------------------------------- #
# Input Sanitizers & Validators
# --------------------------------------------------------------------------- #


def sanitize_display_name(value: str, max_length: int = 40) -> str:
    """Strip control characters and HTML brackets from user/guest display names."""
    if not isinstance(value, str):
        raise ValueError("name must be a string")
    cleaned = CONTROL_CHARS_RE.sub("", value)
    # Remove HTML angle brackets to prevent stored XSS in names
    cleaned = cleaned.replace("<", "").replace(">", "").strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    if not cleaned:
        raise ValueError("name must not be blank")
    if len(cleaned) > max_length:
        cleaned = cleaned[:max_length].strip()
    return cleaned


def validate_slug(slug: str) -> str:
    """Ensure a media slug contains only safe characters and no path traversal."""
    if not isinstance(slug, str):
        raise HTTPException(status_code=400, detail="Invalid slug")
    s = slug.strip()
    if not s or ".." in s or "/" in s or "\\" in s or not SAFE_SLUG_RE.fullmatch(s):
        raise HTTPException(status_code=400, detail="Invalid slug format")
    return s


def validate_room_code(code: str) -> str:
    """Ensure a Watch Party room code is alphanumeric/hyphen and bounded."""
    if not isinstance(code, str):
        raise HTTPException(status_code=400, detail="Invalid room code")
    clean = code.strip().upper()
    if not SAFE_ROOM_CODE_RE.fullmatch(clean):
        raise HTTPException(status_code=400, detail="Invalid room code format")
    return clean


def sanitize_guest_color(color: Optional[str], default: str = "#f59e0b") -> str:
    """Return a validated #rrggbb hex color or the default."""
    if not color or not isinstance(color, str):
        return default
    c = color.strip().lower()
    return c if SAFE_HEX_COLOR_RE.fullmatch(c) else default


def sanitize_avatar_url(avatar: Optional[str]) -> Optional[str]:
    """Allow only safe `/profile-pictures/...` paths or public `https://` URLs."""
    if not avatar or not isinstance(avatar, str):
        return None
    a = avatar.strip()
    if not a or len(a) > 500 or CONTROL_CHARS_RE.search(a):
        return None
    if a.startswith("/profile-pictures/"):
        fname = a.removeprefix("/profile-pictures/")
        return a if SAFE_FILENAME_RE.fullmatch(fname) else None
    try:
        return validate_safe_external_url(a, require_https=False, max_length=500)
    except ValueError:
        return None


# --------------------------------------------------------------------------- #
# Sliding-Window IP Rate Limiter
# --------------------------------------------------------------------------- #


MAX_TRACKED_KEYS = 10_000


def _normalize_ip(raw: Optional[str]) -> Optional[str]:
    """Validate and canonicalize an IP string, stripping IPv4-mapped IPv6 prefixes."""
    if not raw or not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val or len(val) > 64 or CONTROL_CHARS_RE.search(val):
        return None
    if val.lower().startswith("::ffff:"):
        val = val[7:]
    try:
        ip = ipaddress.ip_address(val)
    except ValueError:
        return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return str(ip.ipv4_mapped)
    return str(ip)


def _pick_xff_ip(xff: str) -> Optional[str]:
    """Pick rightmost global IP from X-Forwarded-For, falling back to rightmost valid IP."""
    parsed: list[Tuple[str, ipaddress.IPv4Address | ipaddress.IPv6Address]] = []
    for part in xff.split(","):
        norm = _normalize_ip(part)
        if not norm:
            continue
        parsed.append((norm, ipaddress.ip_address(norm)))
    if not parsed:
        return None
    for norm, ip in reversed(parsed):
        if (
            ip.is_global
            and not ip.is_private
            and not ip.is_loopback
            and not ip.is_link_local
            and not ip.is_reserved
            and not ip.is_multicast
            and not ip.is_unspecified
        ):
            return norm
    return parsed[-1][0]


def extract_client_ip(client_host: str, headers: Mapping[str, str]) -> str:
    """Resolve client IP safely, trusting proxy headers only from trusted proxies."""
    raw_host = (client_host or "unknown").strip()
    norm_host = _normalize_ip(raw_host)
    canonical_host = norm_host if norm_host is not None else raw_host[:64]

    trust_proxy = os.environ.get("SC_TRUST_PROXY", "0") == "1" or canonical_host in (
        "127.0.0.1",
        "::1",
        "localhost",
    )
    if trust_proxy:
        # Case-insensitive lookup (Starlette Headers supports it; plain dicts are lowercased)
        def _hdr(name: str) -> Optional[str]:
            val = headers.get(name)
            if val is not None:
                return val
            return headers.get(name.lower())

        cf_ip = _normalize_ip(_hdr("cf-connecting-ip"))
        if cf_ip:
            return cf_ip
        xri = _normalize_ip(_hdr("x-real-ip"))
        if xri:
            return xri
        xff = _hdr("x-forwarded-for")
        if xff:
            picked = _pick_xff_ip(xff)
            if picked:
                return picked
    return canonical_host


class SlidingWindowRateLimiter:
    """Thread-safe in-memory sliding-window rate limiter keyed by (bucket, client_ip)."""

    def __init__(self) -> None:
        self._hits: Dict[Tuple[str, str], Deque[float]] = collections.defaultdict(
            collections.deque
        )
        self._lock = threading.Lock()
        self._last_cleanup = time.monotonic()
        self.enabled_in_tests = False

    def clear(self) -> None:
        with self._lock:
            self._hits.clear()

    def get_client_ip(self, request: Request) -> str:
        client_host = request.client.host if request.client else "unknown"
        return extract_client_ip(client_host, request.headers)

    def _evict_if_needed(self, now_mono: float) -> None:
        if len(self._hits) < MAX_TRACKED_KEYS:
            return
        stale_keys = [
            k for k, dq in self._hits.items() if not dq or dq[-1] < now_mono - 600.0
        ]
        for k in stale_keys:
            del self._hits[k]
        if len(self._hits) >= MAX_TRACKED_KEYS:
            drop_count = max(1, len(self._hits) // 5)
            oldest = sorted(
                self._hits.items(),
                key=lambda kv: kv[1][-1] if kv[1] else 0.0,
            )[:drop_count]
            for k, _ in oldest:
                del self._hits[k]

    def check(
        self,
        request: Request,
        bucket: str,
        max_requests: int,
        window_seconds: float,
    ) -> None:
        client_ip = self.get_client_ip(request)
        if client_ip == "testclient" and not self.enabled_in_tests:
            return

        now_mono = time.monotonic()
        cutoff = now_mono - window_seconds
        key = (bucket, client_ip)

        with self._lock:
            # Periodic cleanup of idle buckets every 120 seconds to bound memory
            if now_mono - self._last_cleanup > 120.0:
                self._last_cleanup = now_mono
                stale_keys = [
                    k for k, dq in self._hits.items() if not dq or dq[-1] < now_mono - 600.0
                ]
                for k in stale_keys:
                    del self._hits[k]
            if key not in self._hits:
                self._evict_if_needed(now_mono)

            dq = self._hits[key]
            while dq and dq[0] <= cutoff:
                dq.popleft()

            if len(dq) >= max_requests:
                retry_after = max(1, int(window_seconds - (now_mono - dq[0])))
                raise HTTPException(
                    status_code=429,
                    detail={
                        "message": "Too many requests. Please slow down.",
                        "retryAfter": retry_after,
                    },
                    headers={"Retry-After": str(retry_after)},
                )
            dq.append(now_mono)


rate_limiter = SlidingWindowRateLimiter()


def limit_requests(bucket: str, max_requests: int, window_seconds: float) -> Callable:
    """FastAPI dependency factory for route-specific rate limiting."""

    def _dependency(request: Request) -> None:
        rate_limiter.check(request, bucket, max_requests, window_seconds)

    return _dependency


# --------------------------------------------------------------------------- #
# Web Application Firewall (WAF) Engine & Pure ASGI Middleware
# --------------------------------------------------------------------------- #

ALLOWED_HTTP_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"})

RECON_PATH_RE = re.compile(
    r"(?:^|/)("
    r"\.(?:env(?:\.[a-z0-9_-]+)?|git(?:/.*)?|svn(?:/.*)?|hg(?:/.*)?|htaccess|htpasswd|ds_store|aws(?:/.*)?)"
    r"|wp-(?:admin|login(?:\.php)?|content|includes)(?:/.*)?"
    r"|xmlrpc\.php|phpmyadmin(?:/.*)?|pma(?:/.*)?|adminer(?:\.php)?"
    r"|cgi-bin(?:/.*)?|actuator(?:/.*)?|server-status|debug/pprof(?:/.*)?"
    r"|vendor/phpunit(?:/.*)?"
    r")$"
    r"|\.(?:php|asp|aspx|jsp|bak|sql|tar\.gz|zip)$",
    re.IGNORECASE,
)

BAD_BOT_UA_RE = re.compile(
    r"\b(?:sqlmap|nikto|acunetix|nessus|nmap|masscan|zgrab|dirbuster|gobuster|ffuf|wfuzz|nuclei|hydra|havij|metasploit|wpscan|burpsuite|commix)\b",
    re.IGNORECASE,
)

TRAVERSAL_RE = re.compile(
    r"(?:\.\.[/\\]|%2e%2e[/\\]|/etc/(?:passwd|shadow|hosts)|/proc/self|win\.ini|boot\.ini|\x00)",
    re.IGNORECASE,
)

SQLI_RE = re.compile(
    r"(?:"
    r"\bunion\s+(?:all\s+)?select\b"
    r"|['\"]\s*(?:or|and)\s+['\"]?\d+['\"]?\s*=\s*['\"]?\d+"
    r"|['\"]\s*(?:or|and)\s+true\b"
    r"|;\s*(?:drop|truncate|alter|delete|insert|update|exec|execute|create)\s+(?:table|database|into|from|user)\b"
    r"|\b(?:sleep|benchmark|pg_sleep)\s*\(\s*\d"
    r"|\bwaitfor\s+delay\b"
    r"|\bload_file\s*\("
    r"|\binto\s+(?:outfile|dumpfile)\b"
    r"|\binformation_schema\b"
    r"|\bsqlite_master\b"
    r")",
    re.IGNORECASE,
)

XSS_RE = re.compile(
    r"(?:"
    r"<\s*script\b"
    r"|</\s*script\s*>"
    r"|\bjavascript\s*:"
    r"|\bvbscript\s*:"
    r"|data\s*:\s*text/html"
    r"|\bon(?:abort|afterprint|animation(?:end|iteration|start)|auxclick|before(?:input|print|unload)|blur|canplay|change|click|contextmenu|copy|cut|dblclick|drag(?:end|enter|leave|over|start)?|drop|ended|error|focus(?:in|out)?|formdata|hashchange|input|invalid|key(?:down|press|up)|load(?:eddata|edmetadata|start)?|message|mouse(?:down|enter|leave|move|out|over|up)|page(?:hide|show)|paste|play|pointer(?:down|enter|leave|move|out|over|up)|popstate|progress|ratechange|reset|resize|scroll|search|select|submit|toggle|touch(?:cancel|end|move|start)|transitionend|unload|wheel)\s*="
    r"|<\s*(?:iframe|object|embed|svg|math|base|meta)\b[^>]*[=\s/]"
    r")",
    re.IGNORECASE,
)

CMDI_SSTI_RE = re.compile(
    r"(?:"
    r"\$\{jndi\s*:"
    r"|\{\{\s*[\d\s*+\-/]+\s*\}\}"
    r"|(?:;|\|\||&&)\s*(?:cat|ls|id|whoami|uname|wget|curl|nc|bash|sh|python|perl|php)\s+"
    r"|`[^`]{1,80}`"
    r"|\$\([^)]{1,80}\)"
    r"|\b(?:php|file|gopher|dict|expect)://"
    r")",
    re.IGNORECASE,
)


def _decode_multi(value: str, passes: int = 2, plus_as_space: bool = False) -> str:
    cur = value
    decoder = unquote_plus if plus_as_space else unquote
    for _ in range(passes):
        nxt = decoder(cur)
        if nxt == cur:
            break
        cur = nxt
    return cur


class WAFEngine:
    """Thread-safe, OWASP-inspired WAF engine with progressive strike tracking and IP auto-ban."""

    def __init__(self) -> None:
        self._strikes: Dict[str, Deque[float]] = collections.defaultdict(collections.deque)
        self._bans: Dict[str, float] = {}
        self._lock = threading.Lock()
        self._last_cleanup = time.monotonic()
        self.enabled_in_tests = False

    def is_enabled(self) -> bool:
        val = os.environ.get("SC_WAF_ENABLED", "1").strip().lower()
        return val not in ("0", "false", "no", "off")

    def ban_threshold(self) -> int:
        return max(1, int(os.environ.get("SC_WAF_BAN_THRESHOLD", "5")))

    def ban_seconds(self) -> int:
        return max(1, int(os.environ.get("SC_WAF_BAN_SECONDS", "900")))

    def max_body_bytes(self, path: str) -> int:
        if path.endswith("/picture/upload"):
            mb = max(1, int(os.environ.get("SC_MAX_PROFILE_PICTURE_MB", "2")))
            return (mb + 1) * 1024 * 1024
        return max(1024, int(os.environ.get("SC_WAF_MAX_BODY_BYTES", "262144")))

    def max_url_length(self) -> int:
        return max(256, int(os.environ.get("SC_WAF_MAX_URL_LENGTH", "2048")))

    def clear(self) -> None:
        with self._lock:
            self._strikes.clear()
            self._bans.clear()

    def _cleanup(self, now_mono: float, *, force: bool = False) -> None:
        if not force and now_mono - self._last_cleanup < 120.0:
            return
        self._last_cleanup = now_mono
        expired_bans = [ip for ip, until in self._bans.items() if until <= now_mono]
        for ip in expired_bans:
            del self._bans[ip]
        cutoff = now_mono - 300.0
        stale_ips = []
        for ip, dq in self._strikes.items():
            while dq and dq[0] <= cutoff:
                dq.popleft()
            if not dq:
                stale_ips.append(ip)
        for ip in stale_ips:
            del self._strikes[ip]

    def _evict_strikes_if_needed(self) -> None:
        if len(self._strikes) < MAX_TRACKED_KEYS:
            return
        drop_count = max(1, len(self._strikes) // 5)
        oldest = sorted(
            self._strikes.items(),
            key=lambda kv: kv[1][-1] if kv[1] else 0.0,
        )[:drop_count]
        for ip, _ in oldest:
            del self._strikes[ip]

    def _evict_bans_if_needed(self) -> None:
        if len(self._bans) < MAX_TRACKED_KEYS:
            return
        drop_count = max(1, len(self._bans) // 5)
        oldest = sorted(self._bans.items(), key=lambda kv: kv[1])[:drop_count]
        for ip, _ in oldest:
            del self._bans[ip]

    def get_ban_remaining(self, client_ip: str) -> Optional[int]:
        now_mono = time.monotonic()
        with self._lock:
            self._cleanup(now_mono)
            until = self._bans.get(client_ip)
            if until is None:
                return None
            if until <= now_mono:
                del self._bans[client_ip]
                return None
            return max(1, int(until - now_mono))

    def record_strike(self, client_ip: str, rule: str, path: str) -> bool:
        """Record a WAF violation strike; return True if IP is now banned."""
        now_mono = time.monotonic()
        cutoff = now_mono - 300.0
        threshold = self.ban_threshold()
        ban_secs = self.ban_seconds()
        banned_now = False
        with self._lock:
            force_clean = (
                len(self._strikes) >= MAX_TRACKED_KEYS or len(self._bans) >= MAX_TRACKED_KEYS
            )
            self._cleanup(now_mono, force=force_clean)
            if client_ip not in self._strikes:
                self._evict_strikes_if_needed()
            dq = self._strikes[client_ip]
            while dq and dq[0] <= cutoff:
                dq.popleft()
            dq.append(now_mono)
            strike_count = len(dq)
            if strike_count >= threshold:
                if client_ip not in self._bans:
                    self._evict_bans_if_needed()
                self._bans[client_ip] = now_mono + ban_secs
                dq.clear()
                banned_now = True
        if banned_now:
            log.warning("WAF auto-banned IP=%s for %ss after rule=%s path=%s", client_ip, ban_secs, rule, path)
        else:
            log.warning("WAF blocked request IP=%s rule=%s path=%s", client_ip, rule, path)
        return banned_now

    def inspect_text(self, text: str, *, plus_as_space: bool = False) -> Optional[str]:
        """Inspect decoded text against injection & traversal signatures; return rule name or None."""
        if not text:
            return None
        decoded = _decode_multi(text, passes=2, plus_as_space=plus_as_space)
        candidates = (text, decoded)
        if plus_as_space:
            candidates = (text, _decode_multi(text, passes=2, plus_as_space=False), decoded)
        for candidate in candidates:
            if TRAVERSAL_RE.search(candidate):
                return "path-traversal"
            if SQLI_RE.search(candidate):
                return "sqli"
            if XSS_RE.search(candidate):
                return "xss"
            if CMDI_SSTI_RE.search(candidate):
                return "cmdi-ssti"
        return None


waf_engine = WAFEngine()


def _extract_scope_headers(scope: Dict[str, Any]) -> Dict[str, str]:
    headers: Dict[str, str] = {}
    for raw_k, raw_v in scope.get("headers") or ():
        k = raw_k.decode("latin-1").lower()
        v = raw_v.decode("latin-1")
        if k in headers:
            headers[k] = f"{headers[k]}, {v}"
        else:
            headers[k] = v
    return headers


def _extract_scope_client_ip(scope: Dict[str, Any], headers: Dict[str, str]) -> str:
    client = scope.get("client")
    client_host = str(client[0]) if client and client[0] else "unknown"
    return extract_client_ip(client_host, headers)


def _allowed_ws_origins() -> Optional[set[str]]:
    raw = os.environ.get("SC_CORS_ORIGINS", "*").strip()
    if not raw or raw == "*":
        return None
    parts = {item.strip().rstrip("/").lower() for item in raw.split(",") if item.strip()}
    if not parts or "*" in parts:
        return None
    return parts


async def _send_json_block(
    send: Callable,
    status_code: int,
    detail: str,
    rule: str,
    extra_headers: Optional[Dict[str, str]] = None,
) -> None:
    import json

    body = json.dumps({"detail": detail}).encode("utf-8")
    resp_headers = [
        (b"content-type", b"application/json"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"x-waf-block", rule.encode("ascii", errors="ignore")),
        (b"x-content-type-options", b"nosniff"),
        (b"cache-control", b"no-store"),
    ]
    if extra_headers:
        for k, v in extra_headers.items():
            resp_headers.append((k.lower().encode("ascii"), v.encode("ascii", errors="ignore")))
    await send({"type": "http.response.start", "status": status_code, "headers": resp_headers})
    await send({"type": "http.response.body", "body": body, "more_body": False})


class WAFMiddleware:
    """Pure ASGI Web Application Firewall middleware for HTTP and WebSocket traffic."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Dict[str, Any], receive: Callable, send: Callable) -> None:
        scope_type = scope.get("type")
        if scope_type not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        if not waf_engine.is_enabled():
            await self.app(scope, receive, send)
            return

        headers = _extract_scope_headers(scope)
        client_ip = _extract_scope_client_ip(scope, headers)
        if client_ip == "testclient" and not waf_engine.enabled_in_tests:
            await self.app(scope, receive, send)
            return

        path = scope.get("path") or "/"
        ua = headers.get("user-agent", "")

        if scope_type == "websocket":
            ban_rem = waf_engine.get_ban_remaining(client_ip)
            if ban_rem is not None or (ua and BAD_BOT_UA_RE.search(ua)):
                await send({"type": "websocket.close", "code": 1008, "reason": "Blocked by WAF"})
                return
            allowed_origins = _allowed_ws_origins()
            origin = headers.get("origin", "").strip().rstrip("/").lower()
            if allowed_origins is not None and origin and origin not in allowed_origins:
                log.warning("WAF blocked WebSocket CSWSH origin=%s IP=%s path=%s", origin, client_ip, path)
                await send({"type": "websocket.close", "code": 1008, "reason": "Origin not allowed"})
                return
            await self.app(scope, receive, send)
            return

        # --- HTTP Inspection ---
        ban_rem = waf_engine.get_ban_remaining(client_ip)
        if ban_rem is not None:
            await _send_json_block(
                send,
                403,
                "Access temporarily blocked by WAF",
                "ip-banned",
                {"Retry-After": str(ban_rem)},
            )
            return

        method = (scope.get("method") or "GET").upper()
        if method not in ALLOWED_HTTP_METHODS:
            waf_engine.record_strike(client_ip, "invalid-method", path)
            await _send_json_block(send, 405, "Method not allowed", "invalid-method")
            return

        if "content-length" in headers and "transfer-encoding" in headers:
            waf_engine.record_strike(client_ip, "request-smuggling", path)
            await _send_json_block(send, 400, "Malformed request headers", "request-smuggling")
            return

        raw_qs = (scope.get("query_string") or b"").decode("latin-1", errors="ignore")
        full_url_len = len(path) + (1 + len(raw_qs) if raw_qs else 0)
        if full_url_len > waf_engine.max_url_length():
            waf_engine.record_strike(client_ip, "uri-too-long", path)
            await _send_json_block(send, 414, "Request URI too long", "uri-too-long")
            return

        if ua and BAD_BOT_UA_RE.search(ua):
            waf_engine.record_strike(client_ip, "bad-user-agent", path)
            await _send_json_block(send, 403, "Request blocked by WAF", "bad-user-agent")
            return

        decoded_path = _decode_multi(path, passes=2)
        if RECON_PATH_RE.search(decoded_path):
            waf_engine.record_strike(client_ip, "recon-path", path)
            await _send_json_block(send, 403, "Request blocked by WAF", "recon-path")
            return

        if method != "OPTIONS":
            for target_text, plus_space in (
                (path, False),
                (raw_qs, True),
                (ua, False),
                (headers.get("referer", ""), False),
            ):
                rule = waf_engine.inspect_text(target_text, plus_as_space=plus_space)
                if rule:
                    waf_engine.record_strike(client_ip, rule, path)
                    await _send_json_block(send, 403, "Request blocked by WAF", rule)
                    return

        if method not in ("POST", "PUT", "PATCH"):
            if method == "DELETE":
                cl_header = headers.get("content-length")
                if cl_header is not None:
                    try:
                        cl_val = int(cl_header.strip())
                    except ValueError:
                        waf_engine.record_strike(client_ip, "invalid-content-length", path)
                        await _send_json_block(
                            send, 400, "Invalid Content-Length", "invalid-content-length"
                        )
                        return
                    if cl_val < 0:
                        await _send_json_block(
                            send, 400, "Invalid Content-Length", "invalid-content-length"
                        )
                        return
                    if cl_val > waf_engine.max_body_bytes(path):
                        await _send_json_block(
                            send, 413, "Request payload too large", "payload-too-large"
                        )
                        return
            await self.app(scope, receive, send)
            return

        # Body size enforcement & inspection for mutating requests
        max_bytes = waf_engine.max_body_bytes(path)
        cl_header = headers.get("content-length")
        if cl_header is not None:
            try:
                cl_val = int(cl_header.strip())
            except ValueError:
                waf_engine.record_strike(client_ip, "invalid-content-length", path)
                await _send_json_block(send, 400, "Invalid Content-Length", "invalid-content-length")
                return
            if cl_val < 0:
                await _send_json_block(send, 400, "Invalid Content-Length", "invalid-content-length")
                return
            if cl_val > max_bytes:
                await _send_json_block(send, 413, "Request payload too large", "payload-too-large")
                return

        chunks: list[bytes] = []
        total_len = 0
        more_body = True
        disconnected = False

        while more_body:
            message = await receive()
            msg_type = message.get("type")
            if msg_type == "http.disconnect":
                disconnected = True
                break
            if msg_type != "http.request":
                continue
            chunk = message.get("body", b"")
            if chunk:
                total_len += len(chunk)
                if total_len > max_bytes:
                    await _send_json_block(send, 413, "Request payload too large", "payload-too-large")
                    return
                chunks.append(chunk)
            more_body = bool(message.get("more_body", False))

        full_body = b"".join(chunks)
        content_type = headers.get("content-type", "").lower()
        if (
            full_body
            and "multipart/form-data" not in content_type
            and (
                not content_type
                or "json" in content_type
                or "text/" in content_type
                or "x-www-form-urlencoded" in content_type
            )
        ):
            body_text = full_body.decode("utf-8", errors="ignore")
            rule = waf_engine.inspect_text(
                body_text, plus_as_space=("x-www-form-urlencoded" in content_type)
            )
            if rule:
                waf_engine.record_strike(client_ip, rule, path)
                await _send_json_block(send, 403, "Request blocked by WAF", rule)
                return

        body_sent = False

        async def replay_receive() -> Dict[str, Any]:
            nonlocal body_sent
            if not body_sent:
                body_sent = True
                return {"type": "http.request", "body": full_body, "more_body": False}
            if disconnected:
                return {"type": "http.disconnect"}
            return await receive()

        await self.app(scope, replay_receive, send)


# --------------------------------------------------------------------------- #
# HTTP Security Headers Middleware
# --------------------------------------------------------------------------- #

SENSITIVE_PATH_PREFIXES = (
    "/auth/",
    "/accounts",
    "/settings/",
    "/library",
    "/history",
    "/party",
    "/watched",
    "/lists",
    "/profile/",
    "/upcoming",
)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Attach defensive HTTP security headers and global IP rate limit to every response."""

    async def dispatch(self, request: Request, call_next) -> Response:
        path = request.url.path
        # Global per-IP flood protection (dedicated higher ceiling for real-time Watch Party sync)
        try:
            if path.startswith("/party/"):
                rate_limiter.check(request, "party_global", 240, 60.0)
            else:
                rate_limiter.check(request, "global", 600, 60.0)
        except HTTPException as exc:
            return Response(
                content='{"detail":"Too many requests"}',
                status_code=exc.status_code,
                media_type="application/json",
                headers=exc.headers or {},
            )

        response: Response = await call_next(request)

        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault("X-XSS-Protection", "0")
        response.headers.setdefault("X-Permitted-Cross-Domain-Policies", "none")
        response.headers.setdefault("X-DNS-Prefetch-Control", "off")
        response.headers.setdefault(
            "Permissions-Policy",
            "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        )
        response.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")

        if path.startswith("/profile-pictures/"):
            # Harden uploaded image serving against MIME sniffing or SVG/HTML execution
            response.headers["Content-Security-Policy"] = (
                "default-src 'none'; style-src 'unsafe-inline'; sandbox"
            )
            response.headers["X-Content-Type-Options"] = "nosniff"
            response.headers["Cross-Origin-Resource-Policy"] = "cross-origin"
        elif any(path.startswith(prefix) for prefix in SENSITIVE_PATH_PREFIXES):
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private"
            response.headers["Pragma"] = "no-cache"

        is_https = (
            request.url.scheme == "https"
            or request.headers.get("x-forwarded-proto", "").lower() == "https"
            or os.environ.get("SC_FORCE_HSTS") == "1"
        )
        if is_https:
            response.headers.setdefault(
                "Strict-Transport-Security", "max-age=31536000; includeSubDomains"
            )

        return response
