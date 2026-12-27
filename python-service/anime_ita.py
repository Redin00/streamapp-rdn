"""Modular Italian Anime playback resolvers (AnimeUnity & AnimeWorld).

Keeps `ani.pm` as the canonical metadata/catalogue source (`anilistId` / `malId`)
and resolves Italian SUB-ITA / DUB-ITA playback streams on demand:

- **AnimeUnity**: searches `/api/search`, verifies `anilist_id` / `mal_id` via
  Inertia page props, locates the episode/language (`jpn` for SUB-ITA, `ita` for
  DUB-ITA) via `/api/anime/{id}/episodes`, fetches the VixCloud embed URL and
  resolves an adaptive HLS playlist (falling back to iframe embed if ASN-locked
  or unparseable).
- **AnimeWorld**: searches `/search?keyword=...`, verifies `anilist.co/anime/{id}`
  and `myanimelist.net/anime/{id}` on candidate `/play/{slug}` pages, resolves
  the episode via `/api/episode/info?id={token}`, and returns a direct MP4 URL
  (with embed fallback).

Security & reliability:
- All configured domains and resolved external URLs pass SSRF validation.
- No anti-bot or CAPTCHA bypasses are attempted: if an upstream responds with an
  anti-bot/challenge page or repeated errors, a short per-provider cooldown
  circuit-breaker engages and a clean error status is returned so the player can
  fall back to another provider or `ani.pm`.
"""

from __future__ import annotations

from difflib import SequenceMatcher
import html as html_lib
import json
import logging
import os
import re
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

import requests

from db import get_db_cache, get_setting, set_db_cache
from security import is_safe_public_hostname, validate_safe_external_url

log = logging.getLogger("streaming-dashboard")

DEFAULT_ANIMEUNITY_DOMAIN = "animeunity.cv"
DEFAULT_ANIMEWORLD_DOMAIN = "www.animeworld.ac"

VALID_ITA_PROVIDERS = ("animeunity", "animeworld")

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

_MAP_TTL_SECONDS = 24 * 3600  # 24h for series -> provider page mapping
_NEGATIVE_MAP_TTL_SECONDS = 1800  # 30m when a series isn't matched yet
_ALT_TITLES_TTL_SECONDS = 30 * 24 * 3600  # 30d for AniList Romaji/English titles
_STREAM_TTL_SECONDS = 600  # 10m for episode stream URLs
_ANILIST_GRAPHQL_URL = "https://graphql.anilist.co"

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

_FORMAT_EQUIVALENTS: Dict[str, Tuple[str, ...]] = {
    "TV": ("tv", "tv_short", "anime"),
    "MOVIE": ("movie", "film"),
    "OVA": ("ova",),
    "ONA": ("ona",),
    "SPECIAL": ("special",),
}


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


def get_animeunity_domain() -> str:
    env_default = os.environ.get("SC_ANIMEUNITY_DOMAIN", DEFAULT_ANIMEUNITY_DOMAIN).strip()
    raw = get_setting("animeunity_domain", env_default)
    return _clean_domain(raw, DEFAULT_ANIMEUNITY_DOMAIN)


def get_animeworld_domain() -> str:
    env_default = os.environ.get("SC_ANIMEWORLD_DOMAIN", DEFAULT_ANIMEWORLD_DOMAIN).strip()
    raw = get_setting("animeworld_domain", env_default)
    return _clean_domain(raw, DEFAULT_ANIMEWORLD_DOMAIN)


def get_ita_provider_domain(provider: str) -> str:
    if provider == "animeunity":
        return get_animeunity_domain()
    if provider == "animeworld":
        return get_animeworld_domain()
    return ""


def get_ita_providers_config() -> List[Dict[str, Any]]:
    au_domain = get_animeunity_domain()
    aw_domain = get_animeworld_domain()
    return [
        {
            "id": "animeunity",
            "label": "AnimeUnity",
            "domain": au_domain,
            "enabled": bool(au_domain),
            "languages": ["sub", "dub"],
            "region": "it",
        },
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
    with _cache_lock:
        _mem_cache.clear()
    with _cooldown_lock:
        _provider_cooldown_until.clear()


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
        safe_url = validate_safe_external_url(url, check_dns=False)
    except ValueError as exc:
        raise AnimeItaError("invalid_url", f"Unsafe upstream URL: {exc}", status_code=502)

    req_headers = dict(_BROWSER_HEADERS)
    if headers:
        req_headers.update(headers)

    try:
        res = _session.get(safe_url, params=params, headers=req_headers, timeout=timeout)
    except requests.RequestException as exc:
        log.warning("anime_ita[%s] request failed (%s): %s", provider, safe_url, exc)
        raise AnimeItaError("unavailable", f"{provider} unreachable", status_code=503)

    # Validate final redirect destination too
    if res.url and res.url != safe_url:
        try:
            validate_safe_external_url(res.url, check_dns=False)
        except ValueError:
            raise AnimeItaError("invalid_url", "Upstream redirected to unsafe host", status_code=502)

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
    # Slight boost when one is a clean prefix (e.g. "Frieren" vs "Frieren: Beyond Journey's End")
    if na in nb or nb in na:
        shorter = min(len(na), len(nb))
        longer = max(len(na), len(nb))
        if shorter >= 5:
            ratio = max(ratio, 0.72 + 0.25 * (shorter / longer))
    return ratio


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
        # Strip subtitle after ":" or " - " if the prefix is substantial
        for sep in (":", " - ", " – "):
            if sep in cleaned:
                head = cleaned.split(sep, 1)[0].strip()
                if len(head) >= 4:
                    candidates.append(head)
        # Strip "Season N" / "Part N" / "Cour N" suffix as fallback query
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


def _formats_compatible(expected_fmt: str, candidate_fmt: str) -> bool:
    exp = str(expected_fmt or "").strip().upper()
    cand = str(candidate_fmt or "").strip().lower()
    if not exp or not cand:
        return True
    allowed = _FORMAT_EQUIVALENTS.get(exp)
    if not allowed:
        return True
    return cand in allowed


def _episode_matches_number(raw_number: Any, target_ep: int, *, seq_start: Any = None, seq_end: Any = None) -> bool:
    text = str(raw_number or "").strip()
    if text:
        if text == str(target_ep):
            return True
        # Handle "01", "1.0", or ranges like "1-2"
        if re.fullmatch(r"\d+", text) and int(text) == target_ep:
            return True
        range_m = re.fullmatch(r"(\d+)\s*[-–]\s*(\d+)", text)
        if range_m:
            lo, hi = int(range_m.group(1)), int(range_m.group(2))
            if lo <= target_ep <= hi:
                return True
    if seq_start is not None and seq_end is not None:
        try:
            if int(seq_start) <= target_ep <= int(seq_end):
                return True
        except (TypeError, ValueError):
            pass
    return False


# --------------------------------------------------------------------------- #
# AnimeUnity Adapter
# --------------------------------------------------------------------------- #


def _extract_inertia_page(page_html: str) -> Optional[Dict[str, Any]]:
    m = re.search(r'data-page="([^"]+)"', page_html)
    if not m:
        return None
    try:
        data = json.loads(html_lib.unescape(m.group(1)))
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _score_animeunity_candidate(
    item: Dict[str, Any], meta: Dict[str, Any], target_titles: Optional[List[str]] = None
) -> float:
    titles = [
        str(item.get("title") or ""),
        str(item.get("title_ja") or ""),
        str(item.get("title_it") or ""),
    ]
    targets = target_titles or [str(meta.get("title") or "")]
    best_sim = _best_title_similarity(titles, targets)

    score = best_sim * 100.0

    target_year = int(meta.get("year") or 0)
    cand_year = int(item.get("year") or 0)
    if target_year > 0 and cand_year > 0:
        diff = abs(target_year - cand_year)
        if diff == 0:
            score += 18.0
        elif diff == 1:
            score += 8.0
        else:
            score -= min(30.0, diff * 8.0)

    target_fmt = str(meta.get("format") or "")
    cand_fmt = str(item.get("type") or "")
    if target_fmt and cand_fmt:
        if _formats_compatible(target_fmt, cand_fmt):
            score += 10.0
        else:
            score -= 20.0

    return score


def _extract_vixcloud_hls(embed_url: str, referer: str) -> Optional[Dict[str, Any]]:
    res = _http_get("animeunity", embed_url, headers={"Referer": referer}, timeout=12.0)
    if res.status_code != 200:
        return None
    page = res.text

    params_m = re.search(r"window\.masterPlaylist[^:]+params:[^{]+(\{[^<]+?\})", page)
    url_m = re.search(r"window\.masterPlaylist\s*=\s*\{[\s\S]*?url:\s*'([^']+)'", page)
    if not params_m or not url_m:
        return None

    raw_params = params_m.group(1)
    try:
        params = json.loads(re.sub(r',[^"]+\}', "}", raw_params.replace("'", '"')))
    except ValueError:
        return None

    token = str(params.get("token") or "").strip()
    expires_raw = params.get("expires")
    asn = str(params.get("asn") or "").strip()
    if not token or not expires_raw:
        return None

    # If VixCloud signs an ASN-locked playlist, prefer the iframe embed so the
    # client's own IP/ASN negotiates playback directly.
    if asn:
        log.info("anime_ita[animeunity] VixCloud playlist has asn=%r; using embed fallback", asn)
        return None

    try:
        expires_at = int(expires_raw)
    except (TypeError, ValueError):
        return None

    fhd_m = re.search(r"window\.canPlayFHD\s*=\s*(\w+)", page)
    fhd = bool(fhd_m and fhd_m.group(1).lower() == "true")

    playlist_base = url_m.group(1).strip()
    sep = "&" if "?" in playlist_base else "?"
    playlist_url = f"{playlist_base}{sep}token={token}&expires={expires_at}" + ("&h=1" if fhd else "")

    try:
        safe_playlist = validate_safe_external_url(playlist_url, check_dns=False)
    except ValueError:
        return None

    return {
        "playlistUrl": safe_playlist,
        "expiresAt": expires_at,
        "fhd": fhd,
    }


def _find_animeunity_series(domain: str, meta: Dict[str, Any]) -> Dict[str, Any]:
    anilist_id = int(meta.get("anilistId") or 0)
    mal_id = meta.get("malId")
    mal_id_int = int(mal_id) if isinstance(mal_id, (int, float)) and int(mal_id) > 0 else None

    cache_key = f"anime_ita:map:animeunity:{domain}:{anilist_id}"

    def lookup() -> Dict[str, Any]:
        target_titles: List[str] = [str(meta.get("title") or "").strip()]
        seen_checked: set[int] = set()
        fallback_match: Optional[Tuple[float, Dict[str, Any]]] = None

        def run_pass(queries: List[str]) -> Optional[Dict[str, Any]]:
            nonlocal fallback_match
            candidates_by_id: Dict[int, Dict[str, Any]] = {}
            for query in queries:
                res = _http_get(
                    "animeunity",
                    f"https://{domain}/api/search",
                    params={"q": query},
                    headers={"Accept": "application/json", "Referer": f"https://{domain}/"},
                )
                if res.status_code != 200:
                    continue
                try:
                    payload = res.json()
                except ValueError:
                    continue
                for item in payload.get("data") or []:
                    if not isinstance(item, dict):
                        continue
                    cid = int(item.get("id") or 0)
                    if cid > 0 and cid not in seen_checked and cid not in candidates_by_id:
                        candidates_by_id[cid] = item
                if candidates_by_id:
                    top_score = max(
                        _score_animeunity_candidate(c, meta, target_titles)
                        for c in candidates_by_id.values()
                    )
                    if top_score >= 95.0:
                        break

            if not candidates_by_id:
                return None

            ranked = sorted(
                candidates_by_id.values(),
                key=lambda item: _score_animeunity_candidate(item, meta, target_titles),
                reverse=True,
            )[:5]

            for cand in ranked:
                cid = int(cand["id"])
                seen_checked.add(cid)
                slug = str(cand.get("slug") or "").strip()
                if not slug:
                    continue
                page_url = f"https://{domain}/anime/{cid}-{slug}"
                page_res = _http_get("animeunity", page_url, headers={"Referer": f"https://{domain}/"})
                if page_res.status_code != 200:
                    continue
                inertia = _extract_inertia_page(page_res.text)
                props = (inertia or {}).get("props") if isinstance(inertia, dict) else None
                anime_obj = props.get("anime") if isinstance(props, dict) else None
                if not isinstance(anime_obj, dict):
                    continue

                au_anilist = anime_obj.get("anilist_id")
                au_mal = anime_obj.get("mal_id")
                variants = anime_obj.get("variants") if isinstance(anime_obj.get("variants"), list) else []
                has_sub = any(
                    isinstance(v, dict) and v.get("language") == "jpn" and int(v.get("episodes_count") or 0) > 0
                    for v in variants
                )
                has_dub = any(
                    isinstance(v, dict) and v.get("language") == "ita" and int(v.get("episodes_count") or 0) > 0
                    for v in variants
                )

                entry = {
                    "found": True,
                    "id": cid,
                    "slug": str(anime_obj.get("slug") or slug),
                    "title": str(anime_obj.get("title") or cand.get("title") or ""),
                    "pageUrl": page_url,
                    "availableLangs": {"sub": has_sub, "dub": has_dub},
                }

                if anilist_id > 0 and au_anilist is not None and int(au_anilist) == anilist_id:
                    return entry
                if mal_id_int and au_mal is not None and int(au_mal) == mal_id_int:
                    return entry

                # If candidate explicitly declares a DIFFERENT anilist_id or mal_id, never use it as fallback
                if anilist_id > 0 and au_anilist is not None and int(au_anilist) != anilist_id:
                    continue
                if mal_id_int and au_mal is not None and int(au_mal) != mal_id_int:
                    continue

                cand_score = _score_animeunity_candidate(cand, meta, target_titles)
                if cand_score >= 92.0 and (fallback_match is None or cand_score > fallback_match[0]):
                    fallback_match = (cand_score, entry)
            return None

        primary_queries = _build_search_queries(meta)
        matched = run_pass(primary_queries)
        if matched is not None:
            return matched

        # Fallback: query AniList for Romaji/alt title if primary English title didn't yield an exact ID match
        alt_titles = _fetch_anilist_alt_titles(anilist_id)
        new_titles = [t for t in alt_titles if t.lower() not in {x.lower() for x in target_titles}]
        if new_titles:
            target_titles.extend(new_titles)
            extra_queries = [
                q
                for q in _build_search_queries(meta, extra_titles=new_titles)
                if q.lower() not in {pq.lower() for pq in primary_queries}
            ]
            if extra_queries:
                matched = run_pass(extra_queries)
                if matched is not None:
                    return matched

        if fallback_match is not None:
            return fallback_match[1]
        return {"found": False}

    return _cached_persistent(
        cache_key,
        lookup,
        ttl=_MAP_TTL_SECONDS,
        is_negative=lambda v: not (isinstance(v, dict) and v.get("found")),
    )


def _find_animeunity_episode_video(
    domain: str, au_id: int, episode: int, target_video_lang: str
) -> Optional[Dict[str, Any]]:
    starts_to_try = [max(1, episode - 5)]
    if starts_to_try[0] > 1:
        starts_to_try.append(1)

    for start in starts_to_try:
        res = _http_get(
            "animeunity",
            f"https://{domain}/api/anime/{au_id}/episodes",
            params={"start": start},
            headers={"Accept": "application/json", "Referer": f"https://{domain}/"},
        )
        if res.status_code != 200:
            continue
        try:
            payload = res.json()
        except ValueError:
            continue
        episodes = payload.get("episodes") or []
        for ep in episodes:
            if not isinstance(ep, dict):
                continue
            if not _episode_matches_number(
                ep.get("number"),
                episode,
                seq_start=ep.get("seq_number_start"),
                seq_end=ep.get("seq_number_end"),
            ):
                continue
            videos = [v for v in (ep.get("videos") or []) if isinstance(v, dict)]
            matching = [v for v in videos if str(v.get("language") or "").lower() == target_video_lang]
            visible = [v for v in matching if not v.get("is_hidden")]
            chosen = visible[0] if visible else (matching[0] if matching else None)
            if chosen and int(chosen.get("id") or 0) > 0:
                return chosen
    return None


def resolve_animeunity_stream(meta: Dict[str, Any], episode: int, lang: str) -> Dict[str, Any]:
    domain = get_animeunity_domain()
    if not domain:
        raise AnimeItaError("disabled", "AnimeUnity provider is disabled", status_code=503)
    _check_cooldown("animeunity")

    anilist_id = int(meta.get("anilistId") or 0)
    stream_cache_key = f"stream:animeunity:{domain}:{anilist_id}:{episode}:{lang}"
    hit, cached_stream = _mem_get(stream_cache_key)
    if hit:
        return cached_stream

    matched = _find_animeunity_series(domain, meta)
    if not matched.get("found"):
        raise AnimeItaError(
            "not_found",
            "Anime not found on AnimeUnity",
            status_code=404,
            available_langs={"sub": False, "dub": False},
        )

    avail = matched.get("availableLangs") or {"sub": False, "dub": False}
    if lang == "dub" and not avail.get("dub"):
        raise AnimeItaError(
            "lang_unavailable",
            "Italian DUB not available on AnimeUnity for this anime",
            status_code=404,
            available_langs=avail,
        )
    if lang == "sub" and not avail.get("sub"):
        raise AnimeItaError(
            "lang_unavailable",
            "Italian SUB not available on AnimeUnity for this anime",
            status_code=404,
            available_langs=avail,
        )

    target_video_lang = "ita" if lang == "dub" else "jpn"
    au_id = int(matched["id"])
    slug = str(matched["slug"])

    video = _find_animeunity_episode_video(domain, au_id, episode, target_video_lang)
    if not video:
        raise AnimeItaError(
            "not_found",
            f"Episode {episode} ({lang.upper()} ITA) not found on AnimeUnity",
            status_code=404,
            available_langs=avail,
        )

    video_id = int(video["id"])
    ep_page_url = f"https://{domain}/anime/{au_id}-{slug}/{video_id}"
    ep_res = _http_get("animeunity", ep_page_url, headers={"Referer": f"https://{domain}/anime/{au_id}-{slug}"})
    if ep_res.status_code != 200:
        raise AnimeItaError("unavailable", "Could not load episode page from AnimeUnity", status_code=502)

    inertia = _extract_inertia_page(ep_res.text)
    props = (inertia or {}).get("props") if isinstance(inertia, dict) else None
    raw_embed = props.get("embedUrl") if isinstance(props, dict) else None
    if not isinstance(raw_embed, str) or not raw_embed.strip():
        raise AnimeItaError("unavailable", "No embed URL returned by AnimeUnity", status_code=502)

    try:
        embed_url = validate_safe_external_url(raw_embed.strip(), check_dns=False)
    except ValueError as exc:
        raise AnimeItaError("invalid_url", f"Unsafe embed URL: {exc}", status_code=502)

    hls_info = _extract_vixcloud_hls(embed_url, referer=f"https://{domain}/")
    if hls_info:
        result = {
            "provider": "animeunity",
            "lang": lang,
            "playbackType": "hls",
            "url": hls_info["playlistUrl"],
            "embedUrl": embed_url,
            "expiresAt": hls_info["expiresAt"],
            "fhd": bool(hls_info.get("fhd")),
            "matchedTitle": matched["title"],
            "matchedUrl": matched["pageUrl"],
            "availableLangs": avail,
        }
        ttl = min(float(_STREAM_TTL_SECONDS), max(30.0, float(hls_info["expiresAt"] - time.time() - 60)))
    else:
        result = {
            "provider": "animeunity",
            "lang": lang,
            "playbackType": "embed",
            "url": embed_url,
            "embedUrl": embed_url,
            "expiresAt": None,
            "fhd": False,
            "matchedTitle": matched["title"],
            "matchedUrl": matched["pageUrl"],
            "availableLangs": avail,
        }
        ttl = float(_STREAM_TTL_SECONDS)

    _mem_set(stream_cache_key, result, ttl)
    return result


# --------------------------------------------------------------------------- #
# AnimeWorld Adapter
# --------------------------------------------------------------------------- #


def _parse_animeworld_search_items(page_html: str) -> List[Dict[str, Any]]:
    start_idx = page_html.find('<div class="film-list">')
    if start_idx < 0:
        return []
    end_idx = page_html.find('<div class="clearfix">', start_idx)
    block = page_html[start_idx:end_idx] if end_idx > start_idx else page_html[start_idx : start_idx + 40000]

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


def _parse_animeworld_play_page(page_html: str) -> Dict[str, Any]:
    al_m = re.search(r"anilist\.co/anime/(\d+)", page_html)
    mal_m = re.search(r"myanimelist\.net/anime/(\d+)", page_html)
    audio_m = re.search(r"<dt>\s*Audio:\s*</dt>\s*<dd>([\s\S]*?)</dd>", page_html, flags=re.IGNORECASE)
    title_m = re.search(r'<h2[^>]*class="title"[^>]*>([^<]+)<', page_html)

    audio_text = re.sub(r"<[^>]+>", " ", audio_m.group(1)).lower() if audio_m else ""
    is_dub: Optional[bool] = None
    if "italiano" in audio_text:
        is_dub = True
    elif "giapponese" in audio_text:
        is_dub = False

    # Prefer server data-name="9" (AnimeWorld native server), else scan full page
    srv9_m = re.search(
        r'<div class="server[^"]*"[^>]*data-name="9"[^>]*>([\s\S]*?)</div>\s*(?:<div class="server|<div id="|<script|</div>)',
        page_html,
    )
    ep_scope = srv9_m.group(1) if srv9_m else page_html

    episodes: List[Dict[str, str]] = []
    seen_ids: set[str] = set()
    for tag in re.findall(r"<a\b[^>]*data-episode-num=\"[^\"]+\"[^>]*>", ep_scope):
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
        "episodes": episodes,
    }


def _find_animeworld_series_variants(domain: str, meta: Dict[str, Any]) -> Dict[str, Any]:
    """Locate both SUB-ITA and DUB-ITA AnimeWorld pages for an AniList/MAL ID."""
    anilist_id = int(meta.get("anilistId") or 0)
    mal_id = meta.get("malId")
    mal_id_int = int(mal_id) if isinstance(mal_id, (int, float)) and int(mal_id) > 0 else None

    cache_key = f"anime_ita:map:animeworld:{domain}:{anilist_id}"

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

            # Balance SUB and DUB candidates so a multi-season SUB franchise never crowds out the DUB page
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
            ranked = [*sub_cands, *dub_cands]

            for cand in ranked:
                if sub_match and dub_match:
                    break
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
                }

                page_al = parsed["anilistId"]
                page_mal = parsed["malId"]
                exact_id = (
                    (anilist_id > 0 and page_al is not None and page_al == anilist_id)
                    or (mal_id_int is not None and page_mal is not None and page_mal == mal_id_int)
                )
                if exact_id:
                    if is_dub and dub_match is None:
                        dub_match = entry
                    elif not is_dub and sub_match is None:
                        sub_match = entry
                    continue

                # Reject pages that explicitly belong to a different AniList / MAL entry
                if anilist_id > 0 and page_al is not None and page_al != anilist_id:
                    continue
                if mal_id_int is not None and page_mal is not None and page_mal != mal_id_int:
                    continue

                sim = _best_title_similarity([entry["title"]], target_titles)
                if sim >= 0.85:
                    if is_dub and (dub_fallback is None or sim > dub_fallback[0]):
                        dub_fallback = (sim, entry)
                    elif not is_dub and (sub_fallback is None or sim > sub_fallback[0]):
                        sub_fallback = (sim, entry)

        primary_queries = _build_search_queries(meta)
        run_pass(primary_queries)

        if not (sub_match and dub_match):
            alt_titles = _fetch_anilist_alt_titles(anilist_id)
            new_titles = [t for t in alt_titles if t.lower() not in {x.lower() for x in target_titles}]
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
    page_res = _http_get("animeworld", page_url, headers={"Referer": f"https://{domain}/"})
    if page_res.status_code != 200:
        raise AnimeItaError("unavailable", "Could not load series page from AnimeWorld", status_code=502)

    parsed_page = _parse_animeworld_play_page(page_res.text)
    ep_token: Optional[str] = None
    for ep_item in parsed_page["episodes"]:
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
        headers={"X-Requested-With": "XMLHttpRequest", "Referer": page_url, "Accept": "application/json"},
    )
    if info_res.status_code != 200:
        raise AnimeItaError("unavailable", "AnimeWorld episode info unavailable", status_code=502)

    try:
        info_payload = info_res.json()
    except ValueError:
        raise AnimeItaError("unavailable", "Invalid episode payload from AnimeWorld", status_code=502)

    grabber_raw = str(info_payload.get("grabber") or "").strip()
    target_raw = str(info_payload.get("target") or "").strip()

    embed_url: Optional[str] = None
    if target_raw:
        candidate_embed = target_raw if target_raw.startswith("http") else urljoin(f"https://{domain}/", target_raw)
        try:
            embed_url = validate_safe_external_url(candidate_embed, check_dns=False)
        except ValueError:
            embed_url = None

    direct_url: Optional[str] = None
    if grabber_raw:
        try:
            direct_url = validate_safe_external_url(grabber_raw, check_dns=False)
        except ValueError:
            direct_url = None

    if direct_url:
        lower_path = urlparse(direct_url).path.lower()
        playback_type = "hls" if lower_path.endswith(".m3u8") else "mp4"
        result = {
            "provider": "animeworld",
            "lang": lang,
            "playbackType": playback_type,
            "url": direct_url,
            "embedUrl": embed_url,
            "expiresAt": None,
            "fhd": True,
            "matchedTitle": str(chosen["title"]),
            "matchedUrl": page_url,
            "availableLangs": avail,
        }
    elif embed_url:
        result = {
            "provider": "animeworld",
            "lang": lang,
            "playbackType": "embed",
            "url": embed_url,
            "embedUrl": embed_url,
            "expiresAt": None,
            "fhd": False,
            "matchedTitle": str(chosen["title"]),
            "matchedUrl": page_url,
            "availableLangs": avail,
        }
    else:
        raise AnimeItaError("unavailable", "No playable source returned by AnimeWorld", status_code=502)

    _mem_set(stream_cache_key, result, float(_STREAM_TTL_SECONDS))
    return result


# --------------------------------------------------------------------------- #
# Public Entrypoint
# --------------------------------------------------------------------------- #


def resolve_ita_stream(provider: str, meta: Dict[str, Any], episode: int, lang: str) -> Dict[str, Any]:
    if provider == "animeunity":
        return resolve_animeunity_stream(meta, episode, lang)
    if provider == "animeworld":
        return resolve_animeworld_stream(meta, episode, lang)
    raise AnimeItaError("invalid_provider", f"Unsupported anime provider: {provider}", status_code=400)
