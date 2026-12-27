"""Dedicated Anime catalogue & metadata router powered by the ani.pm Partner API.

Exposes cached, normalized endpoints under `/anime/*`:

    GET /anime/config                 -> { domain, enabled }
    GET /anime/top                    -> { items, range, total, genres, formats }
    GET /anime/recent                 -> { items, page, total, hasMore }
    GET /anime/schedule               -> AnimeScheduleItem[]
    GET /anime/search?q=...           -> { items, page, total, hasMore }
    GET /anime/series/{anilist_id}    -> AnimeDetail (with episodeList & recommendations)
"""

from __future__ import annotations

import logging
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse

import requests
from fastapi import APIRouter, Depends, HTTPException, Path as FastAPIPath, Query

from anime_ita import (
    BLOCKED_HOST_PATTERNS,
    AnimeItaError,
    clear_anime_ita_cache,
    get_ita_providers_config,
    localize_anime_payload,
    resolve_ita_stream,
)
from db import get_setting, set_setting
from security import (
    is_safe_public_hostname,
    limit_requests,
    validate_safe_external_url,
    verify_hostname_not_private_ip,
)

log = logging.getLogger("streaming-dashboard")

router = APIRouter(prefix="/anime", tags=["anime"])

DEFAULT_ANIPM_DOMAIN = "ani.pm"

ANIME_GENRES: List[str] = [
    "Action",
    "Adventure",
    "Comedy",
    "Drama",
    "Fantasy",
    "Horror",
    "Mecha",
    "Mystery",
    "Psychological",
    "Romance",
    "Sci-Fi",
    "Shounen",
    "Seinen",
    "Slice of Life",
    "Sports",
    "Supernatural",
    "Thriller",
]

ANIME_FORMATS: List[str] = ["TV", "MOVIE", "OVA", "ONA", "SPECIAL"]

_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

_session = requests.Session()
_session.headers.update(
    {
        "user-agent": _USER_AGENT,
        "accept": "application/json",
    }
)

_cache_lock = threading.Lock()
_cache: Dict[str, Tuple[float, Any]] = {}
_MAX_CACHE_ENTRIES = 512

_anipm_redirect_lock = threading.Lock()
_last_anipm_redirect_check: float = 0.0
_ANIPM_REDIRECT_COOLDOWN = 60.0

_on_connect_check_hook: Optional[Callable[[], None]] = None


def set_on_connect_check_hook(hook: Optional[Callable[[], None]]) -> None:
    global _on_connect_check_hook
    _on_connect_check_hook = hook


def _notify_connect() -> None:
    hook = _on_connect_check_hook
    if hook is not None:
        try:
            hook()
        except Exception:
            pass


def clear_anime_cache() -> None:
    global _last_anipm_redirect_check
    with _cache_lock:
        _cache.clear()
    with _anipm_redirect_lock:
        _last_anipm_redirect_check = 0.0
    clear_anime_ita_cache()


def _cached(key: str, producer: Callable[[], Any], ttl: int = 600) -> Any:
    now_ts = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[0] > now_ts:
            return hit[1]
    value = producer()
    with _cache_lock:
        if len(_cache) >= _MAX_CACHE_ENTRIES:
            expired = [k for k, (exp, _) in _cache.items() if exp <= now_ts]
            for k in expired:
                _cache.pop(k, None)
            if len(_cache) >= _MAX_CACHE_ENTRIES:
                oldest_key = min(_cache.items(), key=lambda item: item[1][0])[0]
                _cache.pop(oldest_key, None)
        _cache[key] = (now_ts + ttl, value)
    return value


def get_anipm_domain() -> str:
    env_default = os.environ.get("SC_ANIPM_DOMAIN", DEFAULT_ANIPM_DOMAIN).strip()
    raw = get_setting("anipm_domain", env_default).strip().lower()
    cleaned = raw.removeprefix("https://").removeprefix("http://").rstrip("/")
    if not cleaned:
        return ""
    if not is_safe_public_hostname(cleaned):
        return DEFAULT_ANIPM_DOMAIN
    return cleaned


def _safe_https_url(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip()
    if not cleaned:
        return ""
    try:
        parsed = urlparse(cleaned)
        if parsed.scheme in ("https", "http") and parsed.netloc:
            return cleaned
    except ValueError:
        return ""
    return ""


def _is_valid_anipm_redirect(target_host: str, res: requests.Response) -> bool:
    host = target_host.strip().lower()
    if not is_safe_public_hostname(host, extra_blocked=BLOCKED_HOST_PATTERNS):
        return False
    if res.status_code != 200:
        return False
    try:
        payload = res.json()
    except ValueError:
        return False
    return isinstance(payload, dict) and isinstance(payload.get("data"), list)


def check_anipm_redirect(
    target_domain: Optional[str] = None,
    force: bool = False,
    *,
    http_get: Optional[Callable[..., requests.Response]] = None,
) -> Dict[str, Any]:
    """Check if the configured ani.pm Partner API domain redirects to a new valid public domain."""
    global _last_anipm_redirect_check
    current = (
        target_domain.strip().lower().removeprefix("https://").removeprefix("http://").rstrip("/")
        if target_domain is not None
        else get_anipm_domain()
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
    with _anipm_redirect_lock:
        if not force and target_domain is None and (now_t - _last_anipm_redirect_check < _ANIPM_REDIRECT_COOLDOWN):
            return {
                "checked": False,
                "redirected": False,
                "previousDomain": current,
                "currentDomain": current,
                "cooldown": True,
            }
        _last_anipm_redirect_check = now_t

    if not is_safe_public_hostname(current, extra_blocked=BLOCKED_HOST_PATTERNS) or not verify_hostname_not_private_ip(current):
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": current,
            "error": "Current ani.pm domain is unsafe or resolves to a private IP",
        }

    getter = http_get or requests.get
    headers = {"user-agent": _USER_AGENT, "accept": "application/json"}
    res: Optional[requests.Response] = None
    last_err: Optional[Exception] = None
    max_hops = 5

    for scheme in ("https", "http"):
        url = f"{scheme}://{current}/api/partner/v1/top?limit=1"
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
        if _is_valid_anipm_redirect(final_host, res) and verify_hostname_not_private_ip(final_host):
            log.info("ani.pm redirect detected: %s -> %s", current, final_host)
            set_setting("anipm_domain", final_host)
            clear_anime_cache()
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
            "error": f"Redirected to untrusted or invalid ani.pm host: {final_host}",
        }

    return {
        "checked": True,
        "redirected": False,
        "previousDomain": current,
        "currentDomain": current,
    }


def _anipm_get(path: str, params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    domain = get_anipm_domain()
    if not domain:
        raise HTTPException(status_code=503, detail="Anime provider is disabled")
    url = f"https://{domain}/api/partner/v1{path}"
    try:
        res = _session.get(url, params=params, timeout=10)
    except requests.RequestException as exc:
        check = check_anipm_redirect(force=False)
        new_domain = str(check.get("currentDomain") or "").strip().lower()
        if check.get("redirected") and new_domain and new_domain != domain:
            retry_url = f"https://{new_domain}/api/partner/v1{path}"
            try:
                res = _session.get(retry_url, params=params, timeout=10)
                domain = new_domain
            except requests.RequestException as retry_exc:
                log.warning("ani.pm upstream retry failed (%s): %s", path, retry_exc)
                raise HTTPException(status_code=502, detail="Anime API unavailable")
        else:
            log.warning("ani.pm upstream request failed (%s): %s", path, exc)
            raise HTTPException(status_code=502, detail="Anime API unavailable")

    if res.url:
        try:
            validate_safe_external_url(res.url, extra_blocked=BLOCKED_HOST_PATTERNS, check_dns=False)
        except ValueError:
            raise HTTPException(status_code=502, detail="Anime API redirected to unsafe host")

    if res.status_code == 404:
        raise HTTPException(status_code=404, detail="Anime not found")
    if res.status_code >= 400:
        log.warning("ani.pm upstream returned %d for %s", res.status_code, path)
        raise HTTPException(status_code=502, detail=f"Anime API returned {res.status_code}")
    try:
        data = res.json()
    except ValueError:
        raise HTTPException(status_code=502, detail="Invalid JSON from Anime API")
    if not isinstance(data, dict):
        raise HTTPException(status_code=502, detail="Unexpected payload from Anime API")

    final_host = (urlparse(res.url).hostname or "").strip().lower() if res.url else ""
    if (
        final_host
        and final_host != domain
        and is_safe_public_hostname(final_host, extra_blocked=BLOCKED_HOST_PATTERNS)
        and verify_hostname_not_private_ip(final_host)
        and "data" in data
    ):
        log.info("ani.pm inline redirect detected: %s -> %s", domain, final_host)
        set_setting("anipm_domain", final_host)
        clear_anime_cache()

    return data


def _normalize_summary(raw: Dict[str, Any]) -> Dict[str, Any]:
    anilist_id = int(raw.get("anilistId") or 0)
    mal_raw = raw.get("malId")
    mal_id = int(mal_raw) if isinstance(mal_raw, (int, float)) and int(mal_raw) > 0 else None
    ep_obj = raw.get("episodes") if isinstance(raw.get("episodes"), dict) else {}
    total_ep = int(ep_obj.get("total") or 0)
    sub_ep = int(ep_obj.get("sub") or 0)
    dub_ep = int(ep_obj.get("dub") or 0)
    score_raw = raw.get("score")
    score = round(float(score_raw), 2) if isinstance(score_raw, (int, float)) else 0.0
    year_raw = raw.get("year")
    year = int(year_raw) if isinstance(year_raw, (int, float)) and int(year_raw) > 0 else 0
    dur_raw = raw.get("durationMinutes")
    duration = int(dur_raw) if isinstance(dur_raw, (int, float)) and int(dur_raw) > 0 else 24
    views_raw = raw.get("views")
    views = int(views_raw) if isinstance(views_raw, (int, float)) and int(views_raw) >= 0 else None
    poster = _safe_https_url(raw.get("poster"))
    banner = _safe_https_url(raw.get("banner")) or None
    genres = [str(g).strip() for g in (raw.get("genres") or []) if str(g).strip()][:8]
    studios = [str(s).strip() for s in (raw.get("studios") or []) if str(s).strip()][:5]

    return {
        "anilistId": anilist_id,
        "malId": mal_id,
        "slug": f"anime-{anilist_id}",
        "title": str(raw.get("title") or "").strip() or f"Anime #{anilist_id}",
        "nativeTitle": str(raw.get("nativeTitle") or "").strip() or None,
        "format": str(raw.get("format") or "TV").strip().upper(),
        "status": str(raw.get("status") or "").strip(),
        "year": year,
        "season": str(raw.get("season") or "").strip() or None,
        "score": score,
        "rating": str(raw.get("rating") or "").strip() or None,
        "durationMinutes": duration,
        "episodes": {
            "total": total_ep,
            "sub": sub_ep,
            "dub": dub_ep,
        },
        "genres": genres,
        "studios": studios,
        "adult": bool(raw.get("adult")),
        "synopsis": str(raw.get("synopsis") or "").strip(),
        "poster": poster,
        "banner": banner,
        "embed": _safe_https_url(raw.get("embed")) or None,
        "views": views,
    }


def _normalize_recent(raw: Dict[str, Any]) -> Dict[str, Any]:
    anilist_id = int(raw.get("anilistId") or 0)
    episode = max(1, int(raw.get("episode") or 1))
    runtime_raw = raw.get("runtimeSeconds")
    runtime_sec = (
        int(runtime_raw)
        if isinstance(runtime_raw, (int, float)) and int(runtime_raw) > 0
        else None
    )
    return {
        "anilistId": anilist_id,
        "slug": f"anime-{anilist_id}",
        "title": str(raw.get("title") or "").strip() or f"Anime #{anilist_id}",
        "poster": _safe_https_url(raw.get("poster")),
        "episode": episode,
        "episodeTitle": str(raw.get("episodeTitle") or "").strip() or None,
        "sub": bool(raw.get("sub")),
        "dub": bool(raw.get("dub")),
        "addedAt": str(raw.get("addedAt") or ""),
        "runtimeSeconds": runtime_sec,
        "adult": bool(raw.get("adult")),
        "embed": _safe_https_url(raw.get("embed")) or None,
    }


def _normalize_schedule(raw: Dict[str, Any]) -> Dict[str, Any]:
    anilist_id = int(raw.get("anilistId") or 0)
    episode = max(1, int(raw.get("episode") or 1))
    kind = str(raw.get("kind") or "sub").strip().lower()
    if kind not in ("sub", "dub"):
        kind = "sub"
    return {
        "anilistId": anilist_id,
        "slug": f"anime-{anilist_id}",
        "title": str(raw.get("title") or "").strip() or f"Anime #{anilist_id}",
        "nativeTitle": str(raw.get("nativeTitle") or "").strip() or None,
        "poster": _safe_https_url(raw.get("poster")),
        "episode": episode,
        "kind": kind,
        "airingAt": str(raw.get("airingAt") or ""),
        "final": bool(raw.get("final")),
        "delayed": bool(raw.get("delayed")),
        "onAniPm": bool(raw.get("onAniPm")),
        "adult": bool(raw.get("adult")),
        "embed": _safe_https_url(raw.get("embed")) or None,
    }


def _normalize_episode(raw: Dict[str, Any]) -> Dict[str, Any]:
    number = max(1, int(raw.get("number") or 1))
    runtime_raw = raw.get("runtimeSeconds")
    runtime_sec = (
        int(runtime_raw)
        if isinstance(runtime_raw, (int, float)) and int(runtime_raw) > 0
        else None
    )
    avail = raw.get("available") if isinstance(raw.get("available"), dict) else {}
    embeds = raw.get("embed") if isinstance(raw.get("embed"), dict) else {}
    return {
        "number": number,
        "title": str(raw.get("title") or "").strip() or None,
        "runtimeSeconds": runtime_sec,
        "aired": str(raw.get("aired") or "").strip() or None,
        "thumbnail": _safe_https_url(raw.get("thumbnail")) or None,
        "available": {
            "sub": bool(avail.get("sub", True)),
            "dub": bool(avail.get("dub", False)),
            "subHard": bool(avail.get("subHard", False)),
            "dubHard": bool(avail.get("dubHard", False)),
        },
        "embed": {
            "sub": _safe_https_url(embeds.get("sub")) or None,
            "dub": _safe_https_url(embeds.get("dub")) or None,
        },
    }


@router.get("/config")
def anime_config() -> Dict[str, Any]:
    _notify_connect()
    domain = get_anipm_domain()
    providers: List[Dict[str, Any]] = [
        {
            "id": "anipm",
            "label": "ani.pm",
            "domain": domain,
            "enabled": bool(domain),
            "languages": ["sub", "dub"],
            "region": "global",
        },
        *get_ita_providers_config(),
    ]
    return {
        "domain": domain,
        "enabled": bool(domain),
        "providers": providers,
    }


@router.get("/top", dependencies=[Depends(limit_requests("anime_browse", 90, 60.0))])
def anime_top(
    range: str = Query("week", pattern="^(today|week|month|all)$"),
    genre: Optional[str] = Query(None, max_length=60),
    format: Optional[str] = Query(None, pattern="^(|ALL|TV|MOVIE|OVA|ONA|SPECIAL)$"),
    limit: int = Query(30, ge=1, le=100),
    lang: str = Query("en", pattern="^(it|en)$"),
) -> Dict[str, Any]:
    _notify_connect()
    domain = get_anipm_domain()
    genre_clean = (genre or "").strip()
    if genre_clean.lower() == "all":
        genre_clean = ""
    fmt_clean = (format or "").strip().upper()
    if fmt_clean == "ALL":
        fmt_clean = ""

    cache_key = f"top:{domain}:{range}:{genre_clean.lower()}:{fmt_clean}:{limit}"

    def fetch() -> Dict[str, Any]:
        params: Dict[str, Any] = {"range": range, "limit": limit}
        if genre_clean:
            params["genre"] = genre_clean
        if fmt_clean:
            params["format"] = fmt_clean
        payload = _anipm_get("/top", params)
        raw_items = payload.get("data") or []
        items = [
            _normalize_summary(item)
            for item in raw_items
            if isinstance(item, dict) and int(item.get("anilistId") or 0) > 0 and not item.get("adult")
        ]
        return {
            "items": items,
            "range": str(payload.get("range") or range),
            "total": len(items),
            "genres": ANIME_GENRES,
            "formats": ANIME_FORMATS,
        }

    result = _cached(cache_key, fetch, ttl=600)
    if lang != "it" or not result.get("items"):
        return result

    # Enrich Hero item (index 0) live so Spotlight synopsis is Italian; use cache-only for the rest
    localized_items = [
        localize_anime_payload(item, "it", allow_fetch=(idx == 0))
        for idx, item in enumerate(result["items"])
    ]
    return {**result, "items": localized_items}


@router.get("/recent", dependencies=[Depends(limit_requests("anime_browse", 90, 60.0))])
def anime_recent(
    page: int = Query(1, ge=1, le=25),
    limit: int = Query(24, ge=1, le=100),
) -> Dict[str, Any]:
    domain = get_anipm_domain()
    cache_key = f"recent:{domain}:{page}:{limit}"

    def fetch() -> Dict[str, Any]:
        payload = _anipm_get("/recent", {"page": page, "limit": limit})
        raw_items = payload.get("data") or []
        items = [
            _normalize_recent(item)
            for item in raw_items
            if isinstance(item, dict) and int(item.get("anilistId") or 0) > 0 and not item.get("adult")
        ]
        return {
            "items": items,
            "page": int(payload.get("page") or page),
            "total": int(payload.get("total") or len(items)),
            "hasMore": bool(payload.get("hasMore")),
        }

    return _cached(cache_key, fetch, ttl=180)


@router.get("/schedule", dependencies=[Depends(limit_requests("anime_browse", 90, 60.0))])
def anime_schedule() -> List[Dict[str, Any]]:
    domain = get_anipm_domain()
    cache_key = f"schedule:{domain}"

    def fetch() -> List[Dict[str, Any]]:
        payload = _anipm_get("/schedule")
        raw_items = payload.get("data") or []
        return [
            _normalize_schedule(item)
            for item in raw_items
            if isinstance(item, dict) and int(item.get("anilistId") or 0) > 0 and not item.get("adult")
        ]

    return _cached(cache_key, fetch, ttl=600)


@router.get("/search", dependencies=[Depends(limit_requests("anime_search", 45, 60.0))])
def anime_search(
    q: str = Query(..., min_length=2, max_length=120),
    page: int = Query(1, ge=1, le=20),
    limit: int = Query(24, ge=1, le=50),
    lang: str = Query("en", pattern="^(it|en)$"),
) -> Dict[str, Any]:
    cleaned = q.strip()
    if len(cleaned) < 2:
        return {"items": [], "page": page, "total": 0, "hasMore": False}
    domain = get_anipm_domain()
    cache_key = f"search:{domain}:{cleaned.lower()}:{page}:{limit}"

    def fetch() -> Dict[str, Any]:
        payload = _anipm_get("/titles", {"q": cleaned, "page": page, "limit": limit})
        raw_items = payload.get("data") or []
        items = [
            _normalize_summary(item)
            for item in raw_items
            if isinstance(item, dict) and int(item.get("anilistId") or 0) > 0 and not item.get("adult")
        ]
        return {
            "items": items,
            "page": int(payload.get("page") or page),
            "total": int(payload.get("total") or len(items)),
            "hasMore": bool(payload.get("hasMore")),
        }

    result = _cached(cache_key, fetch, ttl=300)
    if lang != "it" or not result.get("items"):
        return result
    return {
        **result,
        "items": [localize_anime_payload(item, "it", allow_fetch=False) for item in result["items"]],
    }


@router.get("/series/{anilist_id}", dependencies=[Depends(limit_requests("anime_browse", 90, 60.0))])
def anime_series(
    anilist_id: int = FastAPIPath(..., ge=1, le=2_000_000_000),
    lang: str = Query("en", pattern="^(it|en)$"),
) -> Dict[str, Any]:
    domain = get_anipm_domain()
    cache_key = f"series:{domain}:{anilist_id}"

    def fetch() -> Dict[str, Any]:
        payload = _anipm_get(f"/series/{anilist_id}")
        raw = payload.get("data")
        if not isinstance(raw, dict) or int(raw.get("anilistId") or 0) <= 0:
            raise HTTPException(status_code=404, detail="Anime not found")

        detail = _normalize_summary(raw)
        raw_eps = raw.get("episodeList") or []
        episode_list = [
            _normalize_episode(ep)
            for ep in raw_eps
            if isinstance(ep, dict) and int(ep.get("number") or 0) > 0
        ]
        episode_list.sort(key=lambda ep: ep["number"])
        detail["episodeList"] = episode_list

        recommendations: List[Dict[str, Any]] = []
        primary_genre = detail["genres"][0] if detail["genres"] else ""
        if primary_genre:
            try:
                rec_payload = _cached(
                    f"top:{domain}:month:{primary_genre.lower()}::16",
                    lambda: _anipm_get(
                        "/top",
                        {"range": "month", "genre": primary_genre, "limit": 16},
                    ),
                    ttl=900,
                )
                for candidate in rec_payload.get("data") or []:
                    if not isinstance(candidate, dict):
                        continue
                    cid = int(candidate.get("anilistId") or 0)
                    if cid <= 0 or cid == anilist_id or candidate.get("adult"):
                        continue
                    recommendations.append(_normalize_summary(candidate))
                    if len(recommendations) >= 12:
                        break
            except Exception as exc:
                log.debug("anime recommendations lookup skipped for %d: %s", anilist_id, exc)

        detail["recommendations"] = recommendations
        return detail

    detail = _cached(cache_key, fetch, ttl=900)
    if lang != "it":
        return detail

    localized = localize_anime_payload(detail, "it", allow_fetch=True)
    recs = localized.get("recommendations") or []
    localized["recommendations"] = [
        localize_anime_payload(rec, "it", allow_fetch=False) for rec in recs
    ]
    return localized


@router.get(
    "/stream/{anilist_id}/{episode}",
    dependencies=[Depends(limit_requests("anime_stream", 45, 60.0))],
)
def anime_ita_stream(
    anilist_id: int = FastAPIPath(..., ge=1, le=2_000_000_000),
    episode: int = FastAPIPath(..., ge=1, le=10000),
    provider: str = Query("animeworld", pattern="^(animeworld)$"),
    lang: str = Query("sub", pattern="^(sub|dub)$"),
) -> Dict[str, Any]:
    detail = anime_series(anilist_id, lang="en")
    try:
        return resolve_ita_stream(provider, detail, episode, lang)
    except AnimeItaError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={
                "code": exc.code,
                "message": exc.message,
                "availableLangs": exc.available_langs,
            },
        )
