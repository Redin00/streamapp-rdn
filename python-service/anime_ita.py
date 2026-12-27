"""Italian Anime playback resolver powered by AnimeWorld.

Keeps `ani.pm` as the canonical metadata/catalogue source (`anilistId` / `malId`)
and resolves Italian SUB-ITA / DUB-ITA playback streams on demand:

- Searches `/search?keyword=...` (with lazy AniList Romaji fallback when needed).
- Verifies `anilist.co/anime/{id}` and `myanimelist.net/anime/{id}` on candidate
  `/play/{slug}` pages (skipping already-matched languages and caching episode
  lists in memory to avoid redundant page fetches).
- Resolves the episode via `/api/episode/info?id={token}` and returns the direct
  MP4 (or HLS) stream URL for playback inside `HlsPlayer`.

Security & reliability:
- Configured domain and every resolved external URL pass SSRF validation.
- No anti-bot or CAPTCHA bypasses are attempted: if upstream returns a `403` /
  `429` / challenge response, a short cooldown circuit-breaker engages and a
  clean error status is returned so the player can fall back to `ani.pm`.
"""

from __future__ import annotations

from difflib import SequenceMatcher
import html as html_lib
import logging
import os
import re
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

import requests

from db import get_db_cache, get_setting, set_db_cache, set_setting
from security import (
    is_safe_public_hostname,
    validate_safe_external_url,
    verify_hostname_not_private_ip,
)

log = logging.getLogger("streaming-dashboard")

DEFAULT_ANIMEWORLD_DOMAIN = "www.animeworld.ac"

VALID_ITA_PROVIDERS = ("animeworld",)

_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

_BROWSER_HEADERS = {
    "user-agent": _USER_AGENT,
    "accept-language": "it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7",
}

_session = requests.Session()
_session.headers.update(_BROWSER_HEADERS)

_cache_lock = threading.Lock()
_mem_cache: Dict[str, Tuple[float, Any]] = {}
_MAX_MEM_CACHE = 512

_cooldown_lock = threading.Lock()
_provider_cooldown_until: Dict[str, float] = {}
_COOLDOWN_SECONDS = 180.0

_redirect_lock = threading.Lock()
_last_aw_redirect_check: float = 0.0
_AW_REDIRECT_CHECK_COOLDOWN = 60.0

BLOCKED_HOST_PATTERNS = (
    "block.",
    "gov.it",
    "agcom.it",
    "poliziadistato.it",
    "gdf.gov.it",
    "guardiadifinanza",
    "stop-piracy",
    "localhost",
    "127.0.0.1",
    "0.0.0.0",
)

_MAP_TTL_SECONDS = 24 * 3600  # 24h for series -> provider page mapping
_NEGATIVE_MAP_TTL_SECONDS = 1800  # 30m when a series isn't matched yet
_EPISODE_LIST_TTL_SECONDS = 600  # 10m in-memory cache of parsed play-page episodes
_ALT_TITLES_TTL_SECONDS = 30 * 24 * 3600  # 30d for AniList Romaji/English titles
_META_TTL_SECONDS = 7 * 24 * 3600  # 7d for localized Italian synopsis & details
_NEGATIVE_META_TTL_SECONDS = 3600  # 1h when Italian metadata wasn't found
_STREAM_TTL_SECONDS = 600  # 10m for episode stream URLs
_ANILIST_GRAPHQL_URL = "https://graphql.anilist.co"
_TMDB_BASE_URL = "https://api.themoviedb.org/3"
_DEFAULT_TMDB_API_KEY = "8c247ea0b4b56ed2ff7d41c9a833aa77"

_CHALLENGE_MARKERS = (
    "cf-browser-verification",
    "challenge-platform",
    "just a moment...",
    "checking your browser",
    "security-check",
    "attention required! | cloudflare",
    "g-recaptcha",
    "hcaptcha",
)


class AnimeItaError(Exception):
    """Structured error raised by Italian anime provider resolvers."""

    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 502,
        available_langs: Optional[Dict[str, bool]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.available_langs = available_langs


# --------------------------------------------------------------------------- #
# Config & Cache Helpers
# --------------------------------------------------------------------------- #


def _clean_domain(raw: str, default_domain: str) -> str:
    cleaned = raw.strip().lower().removeprefix("https://").removeprefix("http://").rstrip("/")
    if not cleaned:
        return ""
    if not is_safe_public_hostname(cleaned):
        return default_domain
    return cleaned


def get_animeworld_domain() -> str:
    env_default = os.environ.get("SC_ANIMEWORLD_DOMAIN", DEFAULT_ANIMEWORLD_DOMAIN).strip()
    raw = get_setting("animeworld_domain", env_default)
    return _clean_domain(raw, DEFAULT_ANIMEWORLD_DOMAIN)


def get_ita_providers_config() -> List[Dict[str, Any]]:
    aw_domain = get_animeworld_domain()
    return [
        {
            "id": "animeworld",
            "label": "AnimeWorld",
            "domain": aw_domain,
            "enabled": bool(aw_domain),
            "languages": ["sub", "dub"],
            "region": "it",
        },
    ]


def clear_anime_ita_cache() -> None:
    global _last_aw_redirect_check
    with _cache_lock:
        _mem_cache.clear()
    with _cooldown_lock:
        _provider_cooldown_until.clear()
    with _redirect_lock:
        _last_aw_redirect_check = 0.0


def _is_valid_animeworld_redirect(target_host: str, page_content: str = "") -> bool:
    host = target_host.strip().lower()
    if not is_safe_public_hostname(host, extra_blocked=BLOCKED_HOST_PATTERNS):
        return False
    if "animeworld" in host:
        return True
    content_lower = page_content.lower()
    return "animeworld" in content_lower or (
        'class="film-list"' in content_lower and "/play/" in content_lower
    )


def _persist_animeworld_redirect(previous_domain: str, new_domain: str) -> None:
    log.info("AnimeWorld redirect detected: %s -> %s", previous_domain, new_domain)
    set_setting("animeworld_domain", new_domain)
    clear_anime_ita_cache()


def check_animeworld_redirect(
    target_domain: Optional[str] = None,
    force: bool = False,
    *,
    http_get: Optional[Callable[..., requests.Response]] = None,
) -> Dict[str, Any]:
    """Check if the configured AnimeWorld domain redirects to a new valid public domain."""
    global _last_aw_redirect_check
    current = (
        target_domain.strip().lower().removeprefix("https://").removeprefix("http://").rstrip("/")
        if target_domain is not None
        else get_animeworld_domain()
    )
    if not current:
        return {
            "checked": False,
            "redirected": False,
            "disabled": True,
            "previousDomain": "",
            "currentDomain": "",
        }

    now_t = time.time()
    with _redirect_lock:
        if not force and target_domain is None and (now_t - _last_aw_redirect_check < _AW_REDIRECT_CHECK_COOLDOWN):
            return {
                "checked": False,
                "redirected": False,
                "previousDomain": current,
                "currentDomain": current,
                "cooldown": True,
            }
        _last_aw_redirect_check = now_t

    if not is_safe_public_hostname(current, extra_blocked=BLOCKED_HOST_PATTERNS) or not verify_hostname_not_private_ip(current):
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": current,
            "error": "Current AnimeWorld domain is unsafe or resolves to a private IP",
        }

    getter = http_get or requests.get
    headers = dict(_BROWSER_HEADERS)
    res: Optional[requests.Response] = None
    last_err: Optional[Exception] = None
    max_hops = 5

    for scheme in ("https", "http"):
        url = f"{scheme}://{current}/"
        try:
            for _ in range(max_hops):
                res = getter(url, headers=headers, timeout=10, allow_redirects=False)
                if res.status_code in (301, 302, 303, 307, 308) and res.headers.get("location"):
                    next_url = urljoin(url, res.headers["location"])
                    parsed_next = urlparse(next_url)
                    hop_host = (parsed_next.hostname or "").strip().lower()
                    if (
                        parsed_next.scheme.lower() not in ("http", "https")
                        or not is_safe_public_hostname(hop_host, extra_blocked=BLOCKED_HOST_PATTERNS)
                        or not verify_hostname_not_private_ip(hop_host)
                    ):
                        return {
                            "checked": True,
                            "redirected": False,
                            "previousDomain": current,
                            "currentDomain": current,
                            "error": f"Redirected to untrusted or blocked host: {hop_host or next_url}",
                        }
                    url = next_url
                    continue
                break
            break
        except (requests.exceptions.SSLError, requests.exceptions.ConnectionError) as exc:
            last_err = exc
            res = None
            continue
        except requests.RequestException as exc:
            last_err = exc
            res = None
            break

    if res is None:
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": current,
            "error": str(last_err),
        }

    final_host = (urlparse(res.url).hostname or "").strip().lower()
    if final_host and final_host != current:
        content_sample = res.text[:2500] if hasattr(res, "text") else ""
        if _is_valid_animeworld_redirect(final_host, content_sample) and verify_hostname_not_private_ip(final_host):
            _persist_animeworld_redirect(current, final_host)
            return {
                "checked": True,
                "redirected": True,
                "previousDomain": current,
                "currentDomain": final_host,
            }
        return {
            "checked": True,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": current,
            "error": f"Redirected to untrusted or blocked host: {final_host}",
        }

    return {
        "checked": True,
        "redirected": False,
        "previousDomain": current,
        "currentDomain": current,
    }


def _mem_get(key: str) -> Tuple[bool, Any]:
    now_ts = time.monotonic()
    with _cache_lock:
        hit = _mem_cache.get(key)
        if hit and hit[0] > now_ts:
            return True, hit[1]
    return False, None


def _mem_set(key: str, value: Any, ttl: float) -> None:
    if ttl <= 0:
        return
    now_ts = time.monotonic()
    with _cache_lock:
        if len(_mem_cache) >= _MAX_MEM_CACHE:
            expired = [k for k, (exp, _) in _mem_cache.items() if exp <= now_ts]
            for k in expired:
                _mem_cache.pop(k, None)
            if len(_mem_cache) >= _MAX_MEM_CACHE:
                oldest_key = min(_mem_cache.items(), key=lambda item: item[1][0])[0]
                _mem_cache.pop(oldest_key, None)
        _mem_cache[key] = (now_ts + ttl, value)


def _cached_persistent(
    key: str,
    producer: Callable[[], Any],
    ttl: int,
    *,
    is_negative: Optional[Callable[[Any], bool]] = None,
    negative_ttl: int = _NEGATIVE_MAP_TTL_SECONDS,
) -> Any:
    hit, val = _mem_get(key)
    if hit:
        return val
    now_wall = time.time()
    db_hit = get_db_cache(key)
    if db_hit:
        eff_ttl = negative_ttl if (is_negative and is_negative(db_hit[1])) else ttl
        if now_wall - db_hit[0] < eff_ttl:
            remaining = max(1.0, eff_ttl - (now_wall - db_hit[0]))
            _mem_set(key, db_hit[1], remaining)
            return db_hit[1]
    value = producer()
    eff_ttl = negative_ttl if (is_negative and is_negative(value)) else ttl
    _mem_set(key, value, float(eff_ttl))
    try:
        set_db_cache(key, value)
    except Exception as exc:
        log.debug("anime_ita db cache write skipped for %s: %s", key, exc)
    return value


def _check_cooldown(provider: str) -> None:
    now_ts = time.monotonic()
    with _cooldown_lock:
        until = _provider_cooldown_until.get(provider, 0.0)
    if until > now_ts:
        remaining = int(max(1.0, until - now_ts))
        raise AnimeItaError(
            "blocked",
            f"{provider} temporarily unavailable (retry in {remaining}s)",
            status_code=503,
        )


def _trip_cooldown(provider: str, seconds: float = _COOLDOWN_SECONDS) -> None:
    with _cooldown_lock:
        _provider_cooldown_until[provider] = time.monotonic() + seconds


def _looks_like_challenge(status_code: int, body: str) -> bool:
    if status_code in (403, 429, 503):
        sample = body[:4096].lower()
        if any(marker in sample for marker in _CHALLENGE_MARKERS):
            return True
        if status_code in (403, 429):
            return True
    return False


def _http_get(
    provider: str,
    url: str,
    *,
    params: Optional[Dict[str, Any]] = None,
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 12.0,
) -> requests.Response:
    try:
        safe_url = validate_safe_external_url(
            url, extra_blocked=BLOCKED_HOST_PATTERNS, check_dns=False
        )
    except ValueError as exc:
        raise AnimeItaError("invalid_url", f"Unsafe upstream URL: {exc}", status_code=502)

    req_headers = dict(_BROWSER_HEADERS)
    if headers:
        req_headers.update(headers)

    initial_host = (urlparse(safe_url).hostname or "").strip().lower()
    configured_aw = get_animeworld_domain() if provider == "animeworld" else ""

    try:
        res = _session.get(safe_url, params=params, headers=req_headers, timeout=timeout)
    except requests.RequestException as exc:
        # If AnimeWorld failed on its configured host, check if the domain redirected and retry once
        if provider == "animeworld" and configured_aw and initial_host == configured_aw:
            check = check_animeworld_redirect(force=False)
            new_domain = str(check.get("currentDomain") or "").strip().lower()
            if check.get("redirected") and new_domain and new_domain != configured_aw:
                parsed_orig = urlparse(safe_url)
                retry_url = parsed_orig._replace(netloc=new_domain).geturl()
                retry_headers = dict(req_headers)
                if "Referer" in retry_headers:
                    retry_headers["Referer"] = retry_headers["Referer"].replace(
                        configured_aw, new_domain
                    )
                try:
                    safe_retry = validate_safe_external_url(
                        retry_url, extra_blocked=BLOCKED_HOST_PATTERNS, check_dns=False
                    )
                    res = _session.get(
                        safe_retry, params=params, headers=retry_headers, timeout=timeout
                    )
                    initial_host = new_domain
                    configured_aw = new_domain
                except (ValueError, requests.RequestException) as retry_exc:
                    log.warning("anime_ita[%s] retry after redirect failed: %s", provider, retry_exc)
                    raise AnimeItaError("unavailable", f"{provider} unreachable", status_code=503)
            else:
                log.warning("anime_ita[%s] request failed (%s): %s", provider, safe_url, exc)
                raise AnimeItaError("unavailable", f"{provider} unreachable", status_code=503)
        else:
            log.warning("anime_ita[%s] request failed (%s): %s", provider, safe_url, exc)
            raise AnimeItaError("unavailable", f"{provider} unreachable", status_code=503)

    if res.url and res.url != safe_url:
        try:
            validate_safe_external_url(
                res.url, extra_blocked=BLOCKED_HOST_PATTERNS, check_dns=False
            )
        except ValueError:
            raise AnimeItaError("invalid_url", "Upstream redirected to unsafe host", status_code=502)

        final_host = (urlparse(res.url).hostname or "").strip().lower()
        if (
            provider == "animeworld"
            and configured_aw
            and initial_host == configured_aw
            and final_host
            and final_host != configured_aw
            and _is_valid_animeworld_redirect(final_host, res.text[:2500] if hasattr(res, "text") else "")
            and verify_hostname_not_private_ip(final_host)
        ):
            _persist_animeworld_redirect(configured_aw, final_host)

    if _looks_like_challenge(res.status_code, res.text):
        log.warning(
            "anime_ita[%s] blocked/challenge response (%d) for %s; enabling cooldown",
            provider,
            res.status_code,
            safe_url,
        )
        _trip_cooldown(provider)
        raise AnimeItaError(
            "blocked",
            f"{provider} blocked server request (HTTP {res.status_code})",
            status_code=503,
        )

    return res


# --------------------------------------------------------------------------- #
# Title Normalization & Matching Helpers
# --------------------------------------------------------------------------- #


def _normalize_title(raw: str) -> str:
    text = html_lib.unescape(str(raw or "")).lower()
    text = re.sub(r"\((?:ita|sub\s*ita|dub|tv|uncensored|censored)\)", " ", text)
    text = re.sub(r"\b(?:sub\s*ita|ita)\s*$", " ", text)
    text = re.sub(r"[^a-z0-9\s]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _title_similarity(a: str, b: str) -> float:
    na = _normalize_title(a)
    nb = _normalize_title(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    ratio = SequenceMatcher(None, na, nb).ratio()
    if na in nb or nb in na:
        shorter = min(len(na), len(nb))
        longer = max(len(na), len(nb))
        if shorter >= 5:
            ratio = max(ratio, 0.72 + 0.25 * (shorter / longer))
    return ratio


def _best_title_similarity(candidate_titles: List[str], target_titles: List[str]) -> float:
    best = 0.0
    for ct in candidate_titles:
        if not ct:
            continue
        for tt in target_titles:
            if not tt:
                continue
            sim = _title_similarity(ct, tt)
            if sim > best:
                best = sim
    return best


def _build_search_queries(meta: Dict[str, Any], extra_titles: Optional[List[str]] = None) -> List[str]:
    candidates: List[str] = []
    raw_titles: List[str] = []
    if extra_titles:
        raw_titles.extend(extra_titles)
    else:
        primary = str(meta.get("title") or "").strip()
        if primary:
            raw_titles.append(primary)

    for title in raw_titles:
        cleaned = str(title or "").strip()
        if not cleaned:
            continue
        candidates.append(cleaned)
        for sep in (":", " - ", " – "):
            if sep in cleaned:
                head = cleaned.split(sep, 1)[0].strip()
                if len(head) >= 4:
                    candidates.append(head)
        stripped = re.sub(
            r"\s+(?:season|part|cour)\s+\d+.*$", "", cleaned, flags=re.IGNORECASE
        ).strip()
        if len(stripped) >= 4:
            candidates.append(stripped)

    seen: set[str] = set()
    unique: List[str] = []
    for q in candidates:
        key = q.lower()
        if key not in seen and len(q) >= 2:
            seen.add(key)
            unique.append(q)
    return unique[:4]


def _fetch_anilist_alt_titles(anilist_id: int) -> List[str]:
    """Fetch official Romaji/English titles from AniList GraphQL as a search fallback."""
    if anilist_id <= 0:
        return []
    cache_key = f"anime_ita:anilist_titles:{anilist_id}"

    def load() -> List[str]:
        try:
            res = _session.post(
                _ANILIST_GRAPHQL_URL,
                json={
                    "query": (
                        "query ($id: Int) { Media(id: $id, type: ANIME) "
                        "{ title { romaji english } } }"
                    ),
                    "variables": {"id": anilist_id},
                },
                headers={"Accept": "application/json", "Content-Type": "application/json"},
                timeout=6.0,
            )
            if res.status_code != 200:
                return []
            media = ((res.json() or {}).get("data") or {}).get("Media") or {}
            title_obj = media.get("title") if isinstance(media, dict) else {}
            if not isinstance(title_obj, dict):
                return []
            out: List[str] = []
            for key in ("romaji", "english"):
                val = str(title_obj.get(key) or "").strip()
                if val and val not in out:
                    out.append(val)
            return out
        except Exception as exc:
            log.debug("anime_ita AniList alt titles lookup failed for %d: %s", anilist_id, exc)
            return []

    return _cached_persistent(cache_key, load, ttl=_ALT_TITLES_TTL_SECONDS)


def _episode_matches_number(raw_number: Any, target_ep: int) -> bool:
    text = str(raw_number or "").strip()
    if not text:
        return False
    if text == str(target_ep):
        return True
    if re.fullmatch(r"\d+", text) and int(text) == target_ep:
        return True
    range_m = re.fullmatch(r"(\d+)\s*[-–]\s*(\d+)", text)
    if range_m:
        lo, hi = int(range_m.group(1)), int(range_m.group(2))
        if lo <= target_ep <= hi:
            return True
    return False


# --------------------------------------------------------------------------- #
# AnimeWorld Adapter
# --------------------------------------------------------------------------- #


def _parse_animeworld_search_items(page_html: str) -> List[Dict[str, Any]]:
    start_idx = page_html.find('<div class="film-list">')
    if start_idx < 0:
        return []
    end_idx = page_html.find('<div class="clearfix">', start_idx)
    block = (
        page_html[start_idx:end_idx]
        if end_idx > start_idx
        else page_html[start_idx : start_idx + 40000]
    )

    items: List[Dict[str, Any]] = []
    seen_paths: set[str] = set()
    for chunk in block.split('<div class="item">')[1:]:
        href_m = re.search(r'href="(/play/[^"]+)"', chunk)
        if not href_m:
            continue
        path = href_m.group(1).strip()
        if path in seen_paths:
            continue
        seen_paths.add(path)

        name_m = re.search(r'class="name"[^>]*>([^<]+)<', chunk)
        alt_m = re.search(r'<img[^>]*alt="([^"]+)"', chunk)
        raw_title = name_m.group(1) if name_m else (alt_m.group(1) if alt_m else "")
        title = html_lib.unescape(raw_title).strip()

        has_dub_badge = 'class="dub"' in chunk or "(ITA)" in title.upper()
        items.append(
            {
                "path": path,
                "title": title,
                "isDub": has_dub_badge,
            }
        )
    return items


def _clean_html_text(raw: str) -> str:
    text = re.sub(r"<br\s*/?>", "\n", raw, flags=re.IGNORECASE)
    text = re.sub(r"</p>\s*<p[^>]*>", "\n\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", " ", text)
    text = html_lib.unescape(text)
    lines = [re.sub(r"[ \t\r\f\v]+", " ", line).strip() for line in text.split("\n")]
    cleaned = "\n".join(lines)
    return re.sub(r"\n{3,}", "\n\n", cleaned).strip()


def _strip_ita_suffix(title: str) -> str:
    return re.sub(r"\s*\((?:ITA|SUB\s*ITA|DUB)\)\s*$", "", title.strip(), flags=re.IGNORECASE).strip()


def _parse_animeworld_play_page(page_html: str) -> Dict[str, Any]:
    al_m = re.search(r"anilist\.co/anime/(\d+)", page_html)
    mal_m = re.search(r"myanimelist\.net/anime/(\d+)", page_html)
    audio_m = re.search(
        r"<dt>\s*Audio:\s*</dt>\s*<dd>([\s\S]*?)</dd>", page_html, flags=re.IGNORECASE
    )
    release_m = re.search(
        r"<dt>\s*Data di Uscita:\s*</dt>\s*<dd>([\s\S]*?)</dd>", page_html, flags=re.IGNORECASE
    )
    desc_m = re.search(r'<div class="desc">([\s\S]*?)</div>', page_html, flags=re.IGNORECASE)
    title_m = re.search(r'<h2[^>]*class="title"[^>]*>([^<]+)<', page_html)

    audio_text = re.sub(r"<[^>]+>", " ", audio_m.group(1)).lower() if audio_m else ""
    is_dub: Optional[bool] = None
    if "italiano" in audio_text:
        is_dub = True
    elif "giapponese" in audio_text:
        is_dub = False

    synopsis = _clean_html_text(desc_m.group(1)) if desc_m else ""
    release_date = _clean_html_text(release_m.group(1)) if release_m else ""

    srv9_m = re.search(
        r'<div class="server[^"]*"[^>]*data-name="9"[^>]*>([\s\S]*?)</div>\s*(?:<div class="server|<div id="|<script|</div>)',
        page_html,
    )
    ep_scope = srv9_m.group(1) if srv9_m else page_html

    episodes: List[Dict[str, str]] = []
    seen_ids: set[str] = set()
    for tag in re.findall(r'<a\b[^>]*data-episode-num="[^"]+"[^>]*>', ep_scope):
        id_m = re.search(r'data-id="([^"]+)"', tag)
        num_m = re.search(r'data-episode-num="([^"]+)"', tag)
        if not id_m or not num_m:
            continue
        eid = id_m.group(1).strip()
        if eid in seen_ids:
            continue
        seen_ids.add(eid)
        episodes.append({"id": eid, "number": num_m.group(1).strip()})

    return {
        "anilistId": int(al_m.group(1)) if al_m else None,
        "malId": int(mal_m.group(1)) if mal_m else None,
        "isDub": is_dub,
        "title": html_lib.unescape(title_m.group(1)).strip() if title_m else "",
        "synopsis": synopsis,
        "releaseDate": release_date,
        "episodes": episodes,
    }


def _episode_list_cache_key(domain: str, page_url: str) -> str:
    return f"aw_eps:{domain}:{page_url}"


def _find_animeworld_series_variants(domain: str, meta: Dict[str, Any]) -> Dict[str, Any]:
    """Locate SUB-ITA and DUB-ITA AnimeWorld pages for an AniList/MAL ID with minimal requests."""
    anilist_id = int(meta.get("anilistId") or 0)
    mal_id = meta.get("malId")
    mal_id_int = int(mal_id) if isinstance(mal_id, (int, float)) and int(mal_id) > 0 else None

    cache_key = f"anime_ita:map:v2:animeworld:{domain}:{anilist_id}"

    def lookup() -> Dict[str, Any]:
        target_titles: List[str] = [str(meta.get("title") or "").strip()]
        seen_checked: set[str] = set()
        sub_match: Optional[Dict[str, Any]] = None
        dub_match: Optional[Dict[str, Any]] = None
        sub_fallback: Optional[Tuple[float, Dict[str, Any]]] = None
        dub_fallback: Optional[Tuple[float, Dict[str, Any]]] = None

        def run_pass(queries: List[str]) -> None:
            nonlocal sub_match, dub_match, sub_fallback, dub_fallback
            candidates_by_path: Dict[str, Dict[str, Any]] = {}
            for query in queries:
                res = _http_get(
                    "animeworld",
                    f"https://{domain}/search",
                    params={"keyword": query},
                    headers={"Referer": f"https://{domain}/"},
                )
                if res.status_code != 200:
                    continue
                for item in _parse_animeworld_search_items(res.text):
                    if item["path"] not in seen_checked and item["path"] not in candidates_by_path:
                        candidates_by_path[item["path"]] = item
                if candidates_by_path:
                    break

            if not candidates_by_path:
                return

            sub_cands = sorted(
                [c for c in candidates_by_path.values() if not c["isDub"]],
                key=lambda item: _best_title_similarity([item["title"]], target_titles),
                reverse=True,
            )[:4]
            dub_cands = sorted(
                [c for c in candidates_by_path.values() if c["isDub"]],
                key=lambda item: _best_title_similarity([item["title"]], target_titles),
                reverse=True,
            )[:4]

            # Interleave SUB and DUB candidates so we match both quickly and skip unneeded pages
            ranked: List[Dict[str, Any]] = []
            for idx in range(max(len(sub_cands), len(dub_cands))):
                if idx < len(sub_cands):
                    ranked.append(sub_cands[idx])
                if idx < len(dub_cands):
                    ranked.append(dub_cands[idx])

            for cand in ranked:
                if sub_match and dub_match:
                    break
                if cand["isDub"] and dub_match is not None:
                    continue
                if not cand["isDub"] and sub_match is not None:
                    continue

                path = cand["path"]
                seen_checked.add(path)
                page_url = f"https://{domain}{path}"
                res = _http_get("animeworld", page_url, headers={"Referer": f"https://{domain}/"})
                if res.status_code != 200:
                    continue
                parsed = _parse_animeworld_play_page(res.text)
                is_dub = parsed["isDub"] if parsed["isDub"] is not None else bool(cand["isDub"])

                entry = {
                    "path": path,
                    "pageUrl": page_url,
                    "title": parsed["title"] or cand["title"],
                    "synopsis": parsed.get("synopsis") or "",
                    "releaseDate": parsed.get("releaseDate") or "",
                }

                page_al = parsed["anilistId"]
                page_mal = parsed["malId"]
                exact_id = (
                    (anilist_id > 0 and page_al is not None and page_al == anilist_id)
                    or (mal_id_int is not None and page_mal is not None and page_mal == mal_id_int)
                )
                if exact_id:
                    # Cache parsed episodes in memory so immediate stream resolution avoids re-fetching
                    _mem_set(
                        _episode_list_cache_key(domain, page_url),
                        parsed["episodes"],
                        float(_EPISODE_LIST_TTL_SECONDS),
                    )
                    if is_dub and dub_match is None:
                        dub_match = entry
                    elif not is_dub and sub_match is None:
                        sub_match = entry
                    continue

                if anilist_id > 0 and page_al is not None and page_al != anilist_id:
                    continue
                if mal_id_int is not None and page_mal is not None and page_mal != mal_id_int:
                    continue

                sim = _best_title_similarity([entry["title"]], target_titles)
                if sim >= 0.85:
                    _mem_set(
                        _episode_list_cache_key(domain, page_url),
                        parsed["episodes"],
                        float(_EPISODE_LIST_TTL_SECONDS),
                    )
                    if is_dub and (dub_fallback is None or sim > dub_fallback[0]):
                        dub_fallback = (sim, entry)
                    elif not is_dub and (sub_fallback is None or sim > sub_fallback[0]):
                        sub_fallback = (sim, entry)

        primary_queries = _build_search_queries(meta)
        run_pass(primary_queries)

        # Only fetch AniList Romaji alt titles if the primary search didn't match at all
        if not sub_match and not dub_match:
            alt_titles = _fetch_anilist_alt_titles(anilist_id)
            new_titles = [
                t for t in alt_titles if t.lower() not in {x.lower() for x in target_titles}
            ]
            if new_titles:
                target_titles.extend(new_titles)
                extra_queries = [
                    q
                    for q in _build_search_queries(meta, extra_titles=new_titles)
                    if q.lower() not in {pq.lower() for pq in primary_queries}
                ]
                if extra_queries:
                    run_pass(extra_queries)

        return {
            "sub": sub_match or (sub_fallback[1] if sub_fallback else None),
            "dub": dub_match or (dub_fallback[1] if dub_fallback else None),
        }

    return _cached_persistent(
        cache_key,
        lookup,
        ttl=_MAP_TTL_SECONDS,
        is_negative=lambda v: not (isinstance(v, dict) and (v.get("sub") or v.get("dub"))),
    )


def _get_animeworld_episodes(domain: str, page_url: str) -> List[Dict[str, str]]:
    ep_cache_key = _episode_list_cache_key(domain, page_url)
    hit, cached_eps = _mem_get(ep_cache_key)
    if hit and isinstance(cached_eps, list):
        return cached_eps

    page_res = _http_get("animeworld", page_url, headers={"Referer": f"https://{domain}/"})
    if page_res.status_code != 200:
        raise AnimeItaError(
            "unavailable", "Could not load series page from AnimeWorld", status_code=502
        )
    parsed_page = _parse_animeworld_play_page(page_res.text)
    episodes = parsed_page["episodes"]
    _mem_set(ep_cache_key, episodes, float(_EPISODE_LIST_TTL_SECONDS))
    return episodes


def resolve_animeworld_stream(meta: Dict[str, Any], episode: int, lang: str) -> Dict[str, Any]:
    domain = get_animeworld_domain()
    if not domain:
        raise AnimeItaError("disabled", "AnimeWorld provider is disabled", status_code=503)
    _check_cooldown("animeworld")

    anilist_id = int(meta.get("anilistId") or 0)
    stream_cache_key = f"stream:animeworld:{domain}:{anilist_id}:{episode}:{lang}"
    hit, cached_stream = _mem_get(stream_cache_key)
    if hit:
        return cached_stream

    variants = _find_animeworld_series_variants(domain, meta)
    avail = {"sub": bool(variants.get("sub")), "dub": bool(variants.get("dub"))}
    if not avail["sub"] and not avail["dub"]:
        raise AnimeItaError(
            "not_found",
            "Anime not found on AnimeWorld",
            status_code=404,
            available_langs=avail,
        )

    chosen = variants.get("dub" if lang == "dub" else "sub")
    if not chosen:
        raise AnimeItaError(
            "lang_unavailable",
            f"Italian {'DUB' if lang == 'dub' else 'SUB'} not available on AnimeWorld for this anime",
            status_code=404,
            available_langs=avail,
        )

    page_url = str(chosen["pageUrl"])
    episodes = _get_animeworld_episodes(domain, page_url)
    ep_token: Optional[str] = None
    for ep_item in episodes:
        if _episode_matches_number(ep_item["number"], episode):
            ep_token = ep_item["id"]
            break

    if not ep_token:
        raise AnimeItaError(
            "not_found",
            f"Episode {episode} ({lang.upper()} ITA) not found on AnimeWorld",
            status_code=404,
            available_langs=avail,
        )

    info_res = _http_get(
        "animeworld",
        f"https://{domain}/api/episode/info",
        params={"id": ep_token},
        headers={
            "X-Requested-With": "XMLHttpRequest",
            "Referer": page_url,
            "Accept": "application/json",
        },
    )
    if info_res.status_code != 200:
        raise AnimeItaError("unavailable", "AnimeWorld episode info unavailable", status_code=502)

    try:
        info_payload = info_res.json()
    except ValueError:
        raise AnimeItaError("unavailable", "Invalid episode payload from AnimeWorld", status_code=502)

    grabber_raw = str(info_payload.get("grabber") or "").strip()
    direct_url: Optional[str] = None
    if grabber_raw:
        try:
            direct_url = validate_safe_external_url(grabber_raw, check_dns=False)
        except ValueError:
            direct_url = None

    if not direct_url:
        raise AnimeItaError(
            "unavailable", "No direct video stream returned by AnimeWorld", status_code=502
        )

    lower_path = urlparse(direct_url).path.lower()
    playback_type = "hls" if lower_path.endswith(".m3u8") else "mp4"
    result = {
        "provider": "animeworld",
        "lang": lang,
        "playbackType": playback_type,
        "url": direct_url,
        "embedUrl": None,
        "expiresAt": None,
        "fhd": True,
        "matchedTitle": str(chosen["title"]),
        "matchedUrl": page_url,
        "availableLangs": avail,
    }

    _mem_set(stream_cache_key, result, float(_STREAM_TTL_SECONDS))
    return result


# --------------------------------------------------------------------------- #
# Italian Metadata Localization (AnimeWorld primary + TMDB it-IT fallback)
# --------------------------------------------------------------------------- #


def _tmdb_api_key() -> str:
    return os.environ.get("TMDB_API_KEY", "").strip() or _DEFAULT_TMDB_API_KEY


def _fetch_tmdb_italian_metadata(meta: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Fallback lookup on TMDB (language=it-IT) for Italian synopsis & localized title."""
    key = _tmdb_api_key()
    if not key:
        return None
    title = str(meta.get("title") or "").strip()
    if not title:
        return None

    media_kind = "movie" if str(meta.get("format") or "").upper() == "MOVIE" else "tv"
    target_year = int(meta.get("year") or 0)
    native_title = str(meta.get("nativeTitle") or "").strip()
    queries = _build_search_queries(meta)[:2]
    if native_title and native_title not in queries:
        queries.append(native_title)

    headers = {"Accept": "application/json", "User-Agent": _USER_AGENT}
    auth_params: Dict[str, Any] = {"language": "it-IT", "include_adult": "false"}
    if key.startswith("eyJ") or len(key) > 40:
        headers["Authorization"] = f"Bearer {key}"
    else:
        auth_params["api_key"] = key

    best_score = 0.0
    best_payload: Optional[Dict[str, Any]] = None
    compare_targets = [t for t in [title, *queries] if t]

    for q in queries:
        try:
            res = _session.get(
                f"{_TMDB_BASE_URL}/search/{media_kind}",
                params={**auth_params, "query": q},
                headers=headers,
                timeout=6.0,
            )
            if res.status_code != 200:
                continue
            results = (res.json() or {}).get("results") or []
        except Exception as exc:
            log.debug("anime_ita TMDB fallback failed for %r: %s", q, exc)
            continue

        for item in results[:8]:
            if not isinstance(item, dict):
                continue
            overview = str(item.get("overview") or "").strip()
            if not overview:
                continue
            genre_ids = item.get("genre_ids") or []
            is_animation = 16 in genre_ids
            if genre_ids and not is_animation:
                continue

            orig_name = str(item.get("original_name") or item.get("original_title") or "").strip()
            it_title = str(item.get("name") or item.get("title") or "").strip()
            native_exact = bool(native_title and orig_name and native_title.lower() == orig_name.lower())

            if native_exact:
                sim = 1.0
            else:
                names = [it_title, orig_name]
                sim = _best_title_similarity(names, compare_targets)
            if sim < 0.55:
                continue
            score = sim * 100.0
            if is_animation:
                score += 15.0

            raw_date = str(item.get("first_air_date") or item.get("release_date") or "").strip()
            cand_year = int(raw_date[:4]) if len(raw_date) >= 4 and raw_date[:4].isdigit() else 0
            if target_year > 0 and cand_year > 0:
                diff = abs(target_year - cand_year)
                if diff == 0:
                    score += 18.0
                elif diff == 1:
                    score += 8.0
                elif diff > 3:
                    # Still allow multi-season anime whose TMDB series started earlier (e.g. Season 2/3)
                    if media_kind == "movie":
                        score -= 25.0
                    else:
                        score -= 5.0

            if score > best_score:
                best_score = score
                best_payload = {
                    "source": "tmdb",
                    "synopsis": overview,
                    "italianTitle": it_title,
                    "releaseDate": raw_date or None,
                    "itaAvailable": None,
                }
        if best_score >= 100.0:
            break

    return best_payload if best_score >= 70.0 else None


def get_italian_anime_metadata(
    meta: Dict[str, Any], *, cache_only: bool = False
) -> Optional[Dict[str, Any]]:
    """Fetch cached Italian synopsis & details (AnimeWorld first, then TMDB it-IT fallback)."""
    anilist_id = int(meta.get("anilistId") or 0)
    if anilist_id <= 0:
        return None
    cache_key = f"anime_ita:meta:v1:{anilist_id}"

    if cache_only:
        hit, val = _mem_get(cache_key)
        if hit:
            return val if isinstance(val, dict) and val.get("found") else None
        db_hit = get_db_cache(cache_key)
        if db_hit:
            payload = db_hit[1]
            eff_ttl = (
                _META_TTL_SECONDS
                if isinstance(payload, dict) and payload.get("found")
                else _NEGATIVE_META_TTL_SECONDS
            )
            if time.time() - db_hit[0] < eff_ttl:
                _mem_set(cache_key, payload, max(1.0, eff_ttl - (time.time() - db_hit[0])))
                return payload if isinstance(payload, dict) and payload.get("found") else None
        return None

    def load() -> Dict[str, Any]:
        ita_available: Optional[Dict[str, bool]] = None
        aw_domain = get_animeworld_domain()

        # 1. Primary: AnimeWorld (also warms the streaming map & episode list cache)
        if aw_domain:
            try:
                _check_cooldown("animeworld")
                variants = _find_animeworld_series_variants(aw_domain, meta)
                sub_entry = variants.get("sub")
                dub_entry = variants.get("dub")
                if sub_entry or dub_entry:
                    ita_available = {"sub": bool(sub_entry), "dub": bool(dub_entry)}
                    primary = sub_entry or dub_entry
                    synopsis = str(primary.get("synopsis") or "").strip()
                    if not synopsis and dub_entry and dub_entry is not primary:
                        synopsis = str(dub_entry.get("synopsis") or "").strip()
                    release_date = str(primary.get("releaseDate") or "").strip() or None
                    italian_title = _strip_ita_suffix(str(primary.get("title") or ""))
                    if synopsis:
                        return {
                            "found": True,
                            "source": "animeworld",
                            "synopsis": synopsis,
                            "italianTitle": italian_title or None,
                            "releaseDate": release_date,
                            "itaAvailable": ita_available,
                        }
            except AnimeItaError as exc:
                log.debug("anime_ita metadata AnimeWorld skipped for %d: %s", anilist_id, exc.code)
            except Exception as exc:
                log.debug("anime_ita metadata AnimeWorld error for %d: %s", anilist_id, exc)

        # 2. Fallback: TMDB (language=it-IT)
        tmdb_meta = _fetch_tmdb_italian_metadata(meta)
        if tmdb_meta and tmdb_meta.get("synopsis"):
            return {
                "found": True,
                "source": "tmdb",
                "synopsis": tmdb_meta["synopsis"],
                "italianTitle": tmdb_meta.get("italianTitle") or None,
                "releaseDate": tmdb_meta.get("releaseDate"),
                "itaAvailable": ita_available,
            }

        if ita_available is not None:
            return {
                "found": True,
                "source": "animeworld",
                "synopsis": "",
                "italianTitle": None,
                "releaseDate": None,
                "itaAvailable": ita_available,
            }

        return {"found": False}

    result = _cached_persistent(
        cache_key,
        load,
        ttl=_META_TTL_SECONDS,
        is_negative=lambda v: not (isinstance(v, dict) and v.get("found")),
        negative_ttl=_NEGATIVE_META_TTL_SECONDS,
    )
    return result if isinstance(result, dict) and result.get("found") else None


def localize_anime_payload(
    item: Dict[str, Any], lang: str, *, allow_fetch: bool = False
) -> Dict[str, Any]:
    """Return a copy of an anime summary/detail enriched with Italian synopsis & details when lang=='it'."""
    if lang != "it":
        return item
    it_meta = get_italian_anime_metadata(item, cache_only=not allow_fetch)
    if not it_meta:
        return item

    localized = dict(item)
    it_synopsis = str(it_meta.get("synopsis") or "").strip()
    if it_synopsis:
        localized["synopsis"] = it_synopsis

    it_title = str(it_meta.get("italianTitle") or "").strip()
    base_title = str(item.get("title") or "").strip()
    if it_title and _normalize_title(it_title) != _normalize_title(base_title):
        localized["italianTitle"] = it_title

    if it_meta.get("releaseDate"):
        localized["releaseDate"] = it_meta["releaseDate"]
    if it_meta.get("itaAvailable") is not None:
        localized["itaAvailable"] = it_meta["itaAvailable"]
    if it_meta.get("source"):
        localized["metadataSource"] = it_meta["source"]
    return localized


# --------------------------------------------------------------------------- #
# Public Entrypoint
# --------------------------------------------------------------------------- #


def resolve_ita_stream(provider: str, meta: Dict[str, Any], episode: int, lang: str) -> Dict[str, Any]:
    if provider == "animeworld":
        return resolve_animeworld_stream(meta, episode, lang)
    raise AnimeItaError("invalid_provider", f"Unsupported anime provider: {provider}", status_code=400)
