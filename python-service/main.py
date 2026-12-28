"""Streaming dashboard backend service.

Powered by Vixsrc (catalogue availability & streaming playback) and TMDB (metadata:
titles, descriptions, HD posters, backdrops, cast, genres, seasons, episodes, search):

    GET /health          -> { "ok": true, "domain": "...", "tmdb_configured": bool }
    GET /search?q=...    -> TitleSummary[]
    GET /trending        -> TitleSummary[]
    GET /latest          -> TitleSummary[]
    GET /title/{id}      -> TitleDetail        (id = "<id>-<slug>" or numeric TMDB id)
    GET /stats           -> LibraryStats
    GET /player          -> { "provider", "domain", "enabled" }
    GET /stream          -> { "provider", "playlistUrl", "expiresAt", "fhd" }

Accounts and per-account state (see auth.py and library.py):

    GET    /auth/profiles           -> picker list, public
    POST   /auth/login              -> { "token", "account" }
    POST   /auth/logout             -> 204
    GET    /auth/me                 -> the signed-in account
    POST   /auth/me/picture         -> upload a profile picture (multipart)
    GET    /accounts                -> admin only
    POST   /accounts                -> admin only
    PATCH  /accounts/{id}           -> admin only
    POST   /accounts/{id}/password  -> admin only
    DELETE /accounts/{id}           -> admin only
    GET    /library                 -> saved titles
    POST   /library                 -> save a title
    DELETE /library/{slug}          -> remove a title
    GET    /history?limit=24        -> recently watched
    POST   /history                 -> record a play

Static profile picture storage:

    GET    /profile-pictures/{filename}  -> the uploaded image

Run:

    pip install -r requirements.txt
    uvicorn main:app --reload --port 8000
"""

import asyncio
import concurrent.futures
from contextlib import asynccontextmanager
from datetime import date, datetime, timezone
import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import urljoin, urlparse

import requests
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Path as FastAPIPath, Query, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, field_validator

from anime import (
    DEFAULT_ANIPM_DOMAIN,
    check_anipm_redirect,
    clear_anime_cache,
    get_anipm_domain,
    router as anime_router,
    set_on_connect_check_hook,
)
from anime_ita import (
    DEFAULT_ANIMEWORLD_DOMAIN,
    check_animeworld_redirect,
    get_animeworld_domain,
)
from auth import bootstrap_admin, current_account, require_admin
from auth import router as auth_router
from db import (
    clear_db_cache,
    connect,
    get_db_cache,
    get_setting,
    init_db,
    parse_snapshot,
    set_db_cache,
    set_setting,
)
from library import router as library_router
from security import (
    SecurityHeadersMiddleware,
    WAFMiddleware,
    is_safe_public_hostname,
    limit_requests,
    resolve_safe_upload_path,
    validate_safe_external_url,
    verify_hostname_not_private_ip,
)
from watch_party import router as party_router, handle_party_websocket

# --------------------------------------------------------------------------- #
# Environment & Logging
# --------------------------------------------------------------------------- #

# Load .env from current directory or parent directory
load_dotenv(Path(__file__).parent / ".env")
load_dotenv(Path(__file__).parent.parent / ".env")

logging.basicConfig(
    level=os.environ.get("SC_LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("streaming-dashboard")

# --------------------------------------------------------------------------- #
# Config
# --------------------------------------------------------------------------- #

DEFAULT_VIXSRC_DOMAIN = "vixsrc.to"
DEFAULT_BINGEAPI_DOMAIN = "bingeapi.st"
DEFAULT_TMDB_API_KEY = "8c247ea0b4b56ed2ff7d41c9a833aa77"

TMDB_API_KEY = os.environ.get("TMDB_API_KEY", "").strip() or DEFAULT_TMDB_API_KEY
TMDB_BASE_URL = "https://api.themoviedb.org/3"

VIXSRC_DOMAIN = ""
BINGEAPI_DOMAIN = ""
CACHE_TTL = int(os.environ.get("SC_CACHE_TTL", "1800"))
CORS_ORIGINS = [
    origin.strip()
    for origin in os.environ.get("SC_CORS_ORIGINS", "*").split(",")
    if origin.strip()
] or ["*"]

MODERN_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

DEFAULT_BROWSER_HEADERS = {
    "user-agent": MODERN_USER_AGENT,
    "accept-language": "it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7",
}

vixsrc_session = requests.Session()
vixsrc_session.headers.update(DEFAULT_BROWSER_HEADERS)

_last_vixsrc_redirect_check: float = 0.0
_last_bingeapi_redirect_check: float = 0.0
_REDIRECT_CHECK_COOLDOWN: float = 60.0  # seconds

_on_connect_check_lock = threading.Lock()
_last_connect_domain_check: float = 0.0
_connect_domain_check_running: bool = False
_ON_CONNECT_DOMAIN_CHECK_INTERVAL: float = float(
    os.environ.get("SC_ON_CONNECT_DOMAIN_CHECK_SEC", "900")
)  # 15 minutes
_PERIODIC_DOMAIN_CHECK_INTERVAL: float = float(
    os.environ.get("SC_DOMAIN_CHECK_INTERVAL_SEC", "7200")
)  # 2 hours

# Where uploaded profile pictures are stored
_PROFILE_PICTURES_DIR = Path(
    os.environ.get(
        "SC_PROFILE_PICTURES_DIR",
        os.environ.get("SC_UPLOAD_DIR", str(Path(__file__).parent / "uploads")),
    )
)
_PROFILE_PICTURES_DIR.mkdir(parents=True, exist_ok=True)

SC_BASE_URL = os.environ.get("SC_BASE_URL")

# Database initialization and admin bootstrap
init_db()
VIXSRC_DOMAIN = get_setting(
    "vixsrc_domain", os.environ.get("SC_VIXSRC_DOMAIN", DEFAULT_VIXSRC_DOMAIN)
).strip()
BINGEAPI_DOMAIN = get_setting(
    "bingeapi_domain", os.environ.get("SC_BINGEAPI_DOMAIN", DEFAULT_BINGEAPI_DOMAIN)
).strip()
bootstrap_admin()

if not TMDB_API_KEY:
    log.warning(
        "TMDB_API_KEY is not configured in .env. Metadata and search require a TMDB API key. "
        "Get one for free at https://www.themoviedb.org/settings/api"
    )

# --------------------------------------------------------------------------- #
# Vixsrc Catalogue Sync (Cached in Memory)
# --------------------------------------------------------------------------- #

_vixsrc_movies: Set[int] = set()
_vixsrc_tv: Set[int] = set()
_vixsrc_episodes: Set[Tuple[int, int, int]] = set()
_vixsrc_loaded: bool = False
_vixsrc_lock = threading.Lock()


def sync_vixsrc_catalogue() -> None:
    """Fetch available titles and episodes in Italian from Vixsrc."""
    global _vixsrc_movies, _vixsrc_tv, _vixsrc_episodes, _vixsrc_loaded
    base = f"https://{VIXSRC_DOMAIN}"
    log.info("Syncing Vixsrc catalogue from %s...", base)
    try:
        # Movies
        res_m = vixsrc_session.get(f"{base}/api/list/movie?lang=it", timeout=20)
        if res_m.status_code == 200:
            movies_data = res_m.json() or []
            m_ids = {int(x["tmdb_id"]) for x in movies_data if x.get("tmdb_id")}
            with _vixsrc_lock:
                _vixsrc_movies = m_ids
            log.info("Vixsrc loaded %d Italian movies", len(m_ids))

        # TV Shows
        res_t = vixsrc_session.get(f"{base}/api/list/tv?lang=it", timeout=20)
        if res_t.status_code == 200:
            tv_data = res_t.json() or []
            t_ids = {int(x["tmdb_id"]) for x in tv_data if x.get("tmdb_id")}
            with _vixsrc_lock:
                _vixsrc_tv = t_ids
            log.info("Vixsrc loaded %d Italian TV series", len(t_ids))

        _vixsrc_loaded = True
        log.info("Vixsrc catalogue movies/tv sync complete.")

        # Episodes
        res_e = vixsrc_session.get(f"{base}/api/list/episode?lang=it", timeout=30)
        if res_e.status_code == 200:
            ep_data = res_e.json() or []
            e_set = {
                (int(x["tmdb_id"]), int(x["s"]), int(x["e"]))
                for x in ep_data
                if x.get("tmdb_id") and x.get("s") is not None and x.get("e") is not None
            }
            with _vixsrc_lock:
                _vixsrc_episodes = e_set
            log.info("Vixsrc loaded %d Italian episodes", len(e_set))
    except Exception as exc:
        log.warning("Failed to sync Vixsrc catalogue: %s", exc)


# --------------------------------------------------------------------------- #
# TMDB Genres Map
# --------------------------------------------------------------------------- #

TMDB_GENRES: Dict[int, str] = {
    28: "Azione",
    12: "Avventura",
    16: "Animazione",
    35: "Commedia",
    80: "Crime",
    99: "Documentario",
    18: "Dramma",
    10751: "Famiglia",
    14: "Fantasy",
    36: "Storia",
    27: "Horror",
    10402: "Musica",
    9648: "Mistero",
    10749: "Romance",
    878: "Fantascienza",
    10770: "Televisione Film",
    53: "Thriller",
    10752: "Guerra",
    37: "Western",
    10759: "Action & Adventure",
    10762: "Kids",
    10763: "News",
    10764: "Reality",
    10765: "Sci-Fi & Fantasy",
    10766: "Soap",
    10767: "Talk",
    10768: "War & Politics",
}

TMDB_GENRES_EN: Dict[int, str] = {
    28: "Action",
    12: "Adventure",
    16: "Animation",
    35: "Comedy",
    80: "Crime",
    99: "Documentary",
    18: "Drama",
    10751: "Family",
    14: "Fantasy",
    36: "History",
    27: "Horror",
    10402: "Music",
    9648: "Mystery",
    10749: "Romance",
    878: "Science Fiction",
    10770: "TV Movie",
    53: "Thriller",
    10752: "War",
    37: "Western",
    10759: "Action & Adventure",
    10762: "Kids",
    10763: "News",
    10764: "Reality",
    10765: "Sci-Fi & Fantasy",
    10766: "Soap",
    10767: "Talk",
    10768: "War & Politics",
}


def _tmdb_language(lang: str) -> str:
    return "en-US" if lang == "en" else "it-IT"


def _genres_map(lang: str) -> Dict[int, str]:
    return TMDB_GENRES_EN if lang == "en" else TMDB_GENRES

MOVIE_GENRE_IDS: Dict[str, int] = {
    "Azione": 28,
    "Avventura": 12,
    "Animazione": 16,
    "Commedia": 35,
    "Crime": 80,
    "Documentario": 99,
    "Dramma": 18,
    "Famiglia": 10751,
    "Fantasy": 14,
    "Storia": 36,
    "Horror": 27,
    "Musica": 10402,
    "Mistero": 9648,
    "Romance": 10749,
    "Fantascienza": 878,
    "Televisione Film": 10770,
    "Thriller": 53,
    "Guerra": 10752,
    "Western": 37,
}

TV_GENRE_IDS: Dict[str, int] = {
    "Action & Adventure": 10759,
    "Animazione": 16,
    "Commedia": 35,
    "Crime": 80,
    "Documentario": 99,
    "Dramma": 18,
    "Famiglia": 10751,
    "Kids": 10762,
    "Mistero": 9648,
    "News": 10763,
    "Reality": 10764,
    "Sci-Fi & Fantasy": 10765,
    "Soap": 10766,
    "Talk": 10767,
    "War & Politics": 10768,
    "Western": 37,
}

# Cross-mapping so shared Italian genre names work smoothly when browsing type="all"
ALL_GENRE_MOVIE_MAP: Dict[str, int] = {**MOVIE_GENRE_IDS}
ALL_GENRE_TV_MAP: Dict[str, int] = {
    **TV_GENRE_IDS,
    "Azione": 10759,
    "Avventura": 10759,
    "Fantasy": 10765,
    "Fantascienza": 10765,
    "Guerra": 10768,
}

ALL_GENRE_NAMES: List[str] = list(
    dict.fromkeys([*MOVIE_GENRE_IDS.keys(), *TV_GENRE_IDS.keys()])
)
MOVIE_GENRE_NAMES: List[str] = list(MOVIE_GENRE_IDS.keys())
TV_GENRE_NAMES: List[str] = list(TV_GENRE_IDS.keys())
MAX_CATALOGUE_PAGES = 500


# --------------------------------------------------------------------------- #
# In-process & persistent SQLite cache
# --------------------------------------------------------------------------- #

_cache: Dict[str, Tuple[float, Any]] = {}


def configure_domains(
    vixsrc_domain: str,
    sc_domain: Optional[str] = None,
    bingeapi_domain: Optional[str] = None,
) -> None:
    global VIXSRC_DOMAIN, BINGEAPI_DOMAIN, _last_vixsrc_redirect_check, _last_bingeapi_redirect_check
    domain_changed = vixsrc_domain != VIXSRC_DOMAIN
    VIXSRC_DOMAIN = vixsrc_domain
    if bingeapi_domain is not None:
        BINGEAPI_DOMAIN = bingeapi_domain
        _last_bingeapi_redirect_check = 0.0
    _last_vixsrc_redirect_check = 0.0
    if domain_changed:
        _cache.clear()
        try:
            clear_db_cache()
        except Exception:
            pass
        threading.Thread(target=sync_vixsrc_catalogue, daemon=True).start()


def current_domains() -> Tuple[str, str]:
    return "", get_setting("vixsrc_domain", VIXSRC_DOMAIN)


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


def _is_valid_vixsrc_redirect(target_host: str, page_content: str = "") -> bool:
    host = target_host.strip().lower()
    if not is_safe_public_hostname(host, extra_blocked=BLOCKED_HOST_PATTERNS):
        return False
    if "vix" in host:
        return True
    content_lower = page_content.lower()
    return "vixsrc" in content_lower or "vixcloud" in content_lower or "_next" in content_lower


def check_vixsrc_redirect(target_domain: Optional[str] = None, force: bool = False) -> Dict[str, Any]:
    """Check if the Vixsrc playback domain redirects to a new domain."""
    global _last_vixsrc_redirect_check
    current = (target_domain or VIXSRC_DOMAIN).strip().lower()
    if not current:
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": "",
            "currentDomain": "",
            "error": "no playback domain configured",
        }

    now_t = time.time()
    if not force and target_domain is None and (now_t - _last_vixsrc_redirect_check < _REDIRECT_CHECK_COOLDOWN):
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": VIXSRC_DOMAIN,
            "cooldown": True,
        }
    _last_vixsrc_redirect_check = now_t

    if not is_safe_public_hostname(current, extra_blocked=BLOCKED_HOST_PATTERNS) or not verify_hostname_not_private_ip(current):
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": VIXSRC_DOMAIN,
            "error": "Current domain is unsafe or resolves to a private IP",
        }

    headers = {**DEFAULT_BROWSER_HEADERS}
    res = None
    last_err: Optional[Exception] = None
    max_hops = 5

    for scheme in ("https", "http"):
        url = f"{scheme}://{current}"
        try:
            for _ in range(max_hops):
                res = requests.get(url, headers=headers, timeout=10, allow_redirects=False)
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
            "currentDomain": VIXSRC_DOMAIN,
            "error": str(last_err),
        }

    final_host = urlparse(res.url).netloc.split(":")[0].strip().lower()
    if final_host and final_host != current:
        content_sample = res.text[:2000] if hasattr(res, "text") else ""
        if _is_valid_vixsrc_redirect(final_host, content_sample) and verify_hostname_not_private_ip(final_host):
            log.info("Vixsrc redirect detected: %s -> %s", current, final_host)
            set_setting("vixsrc_domain", final_host)
            configure_domains(final_host)
            return {
                "checked": True,
                "redirected": True,
                "previousDomain": current,
                "currentDomain": final_host,
            }
        else:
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
        "currentDomain": VIXSRC_DOMAIN,
    }


def _is_valid_bingeapi_redirect(target_host: str, status_code: int, page_content: str = "") -> bool:
    host = target_host.strip().lower()
    if status_code != 200:
        return False
    if not is_safe_public_hostname(host, extra_blocked=BLOCKED_HOST_PATTERNS):
        return False
    content_lower = page_content.lower()
    if "bingeapi" in content_lower or "bingeapi_player" in content_lower:
        return True
    return "binge" in host and ("<video" in content_lower or "hls" in content_lower or "player" in content_lower)


def _discover_bingeapi_embed_host_from_landing(
    getter: Any, headers: Dict[str, str], current: str
) -> Optional[str]:
    """If the current BingeAPI embed domain fails, inspect https://bingeapi.com/ for the active embed host."""
    try:
        res = getter("https://bingeapi.com/", headers=headers, timeout=8, allow_redirects=True)
        if res.status_code != 200:
            return None
        candidates = list(
            dict.fromkeys(
                re.findall(r"https://([a-z0-9.-]+)/embed/(?:movie|tv)", res.text, flags=re.IGNORECASE)
            )
        )
    except Exception:
        return None

    for cand in candidates[:3]:
        host = cand.strip().lower()
        if not host or host == current:
            continue
        if not is_safe_public_hostname(host, extra_blocked=BLOCKED_HOST_PATTERNS):
            continue
        if not verify_hostname_not_private_ip(host):
            continue
        try:
            probe = getter(
                f"https://{host}/embed/movie/550",
                headers=headers,
                timeout=8,
                allow_redirects=False,
            )
            if _is_valid_bingeapi_redirect(host, probe.status_code, probe.text[:4000]):
                return host
        except Exception:
            continue
    return None


def check_bingeapi_redirect(target_domain: Optional[str] = None, force: bool = False) -> Dict[str, Any]:
    """Check if the configured BingeAPI embed host redirects to (or moved to) a new valid embed domain."""
    global _last_bingeapi_redirect_check
    raw_current = (
        target_domain
        if target_domain is not None
        else get_setting("bingeapi_domain", BINGEAPI_DOMAIN)
    )
    current = raw_current.strip().lower().removeprefix("https://").removeprefix("http://").rstrip("/")
    if not current:
        return {
            "checked": False,
            "redirected": False,
            "disabled": True,
            "previousDomain": "",
            "currentDomain": "",
        }

    now_t = time.time()
    if not force and target_domain is None and (now_t - _last_bingeapi_redirect_check < _REDIRECT_CHECK_COOLDOWN):
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": current,
            "cooldown": True,
        }
    _last_bingeapi_redirect_check = now_t

    if not is_safe_public_hostname(current, extra_blocked=BLOCKED_HOST_PATTERNS) or not verify_hostname_not_private_ip(current):
        return {
            "checked": False,
            "redirected": False,
            "previousDomain": current,
            "currentDomain": current,
            "error": "Current BingeAPI domain is unsafe or resolves to a private IP",
        }

    headers = {**DEFAULT_BROWSER_HEADERS}
    res = None
    last_err: Optional[Exception] = None
    max_hops = 5

    # Probe the actual embed endpoint (NOT `/`, which redirects to the marketing site bingeapi.com)
    for scheme in ("https", "http"):
        url = f"{scheme}://{current}/embed/movie/550"
        try:
            for _ in range(max_hops):
                res = requests.get(url, headers=headers, timeout=10, allow_redirects=False)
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

    if res is not None:
        final_host = (urlparse(res.url).hostname or "").strip().lower()
        content_sample = res.text[:4000] if hasattr(res, "text") else ""
        if final_host and final_host != current:
            if _is_valid_bingeapi_redirect(final_host, res.status_code, content_sample) and verify_hostname_not_private_ip(final_host):
                log.info("BingeAPI redirect detected: %s -> %s", current, final_host)
                set_setting("bingeapi_domain", final_host)
                configure_domains(VIXSRC_DOMAIN, bingeapi_domain=final_host)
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
                "error": f"Redirected to untrusted or non-embed host: {final_host}",
            }
        if res.status_code == 200:
            return {
                "checked": True,
                "redirected": False,
                "previousDomain": current,
                "currentDomain": current,
            }

    discovered = _discover_bingeapi_embed_host_from_landing(requests.get, headers, current)
    if discovered:
        log.info("BingeAPI new embed host discovered via bingeapi.com: %s -> %s", current, discovered)
        set_setting("bingeapi_domain", discovered)
        configure_domains(VIXSRC_DOMAIN, bingeapi_domain=discovered)
        return {
            "checked": True,
            "redirected": True,
            "previousDomain": current,
            "currentDomain": discovered,
        }

    return {
        "checked": res is not None,
        "redirected": False,
        "previousDomain": current,
        "currentDomain": current,
        **({"error": str(last_err)} if last_err else {}),
    }


def check_all_domains_redirect(force: bool = False) -> Dict[str, Any]:
    vix_res = check_vixsrc_redirect(force=force)
    binge_res = check_bingeapi_redirect(force=force)
    anipm_res = check_anipm_redirect(force=force, http_get=requests.get)
    aw_res = check_animeworld_redirect(force=force, http_get=requests.get)

    entries = [
        ("vixsrc", "Vixsrc", vix_res),
        ("bingeapi", "BingeAPI", binge_res),
        ("anipm", "ani.pm", anipm_res),
        ("animeworld", "AnimeWorld", aw_res),
    ]
    checked = any(bool(r.get("checked")) for _, _, r in entries)
    updated_domains = [
        {
            "id": pid,
            "label": label,
            "previousDomain": str(r.get("previousDomain") or ""),
            "currentDomain": str(r.get("currentDomain") or ""),
        }
        for pid, label, r in entries
        if r.get("redirected") and r.get("currentDomain")
    ]
    redirected = len(updated_domains) > 0
    err = None
    if not checked:
        for _, _, r in entries:
            if not r.get("disabled") and r.get("error"):
                err = r.get("error")
                break

    return {
        "checked": checked,
        "redirected": redirected,
        "updatedDomains": updated_domains,
        "vixsrc": vix_res,
        "bingeapi": binge_res,
        "anipm": anipm_res,
        "animeworld": aw_res,
        "error": err,
        "currentDomain": vix_res.get("currentDomain", VIXSRC_DOMAIN),
        "previousDomain": vix_res.get("previousDomain", VIXSRC_DOMAIN),
        "currentVixsrcDomain": vix_res.get("currentDomain", VIXSRC_DOMAIN),
        "previousVixsrcDomain": vix_res.get("previousDomain", VIXSRC_DOMAIN),
        "currentBingeapiDomain": binge_res.get("currentDomain", BINGEAPI_DOMAIN),
        "previousBingeapiDomain": binge_res.get("previousDomain", BINGEAPI_DOMAIN),
        "currentAnipmDomain": anipm_res.get("currentDomain", get_anipm_domain()),
        "previousAnipmDomain": anipm_res.get("previousDomain", get_anipm_domain()),
        "currentAnimeworldDomain": aw_res.get("currentDomain", get_animeworld_domain()),
        "previousAnimeworldDomain": aw_res.get("previousDomain", get_animeworld_domain()),
    }


def trigger_background_domain_check_if_stale(*, force_enable: bool = False) -> bool:
    """Kick off a non-blocking check of all playback domains when a user connects (throttled)."""
    global _last_connect_domain_check, _connect_domain_check_running
    if not force_enable and os.environ.get("PYTEST_CURRENT_TEST"):
        return False
    now_t = time.monotonic()
    with _on_connect_check_lock:
        if _connect_domain_check_running:
            return False
        if (
            _last_connect_domain_check > 0.0
            and (now_t - _last_connect_domain_check) < _ON_CONNECT_DOMAIN_CHECK_INTERVAL
        ):
            return False
        _connect_domain_check_running = True
        _last_connect_domain_check = now_t

    def _run() -> None:
        global _connect_domain_check_running
        try:
            res = check_all_domains_redirect(force=False)
            if res.get("redirected"):
                log.info(
                    "On-connect domain check updated: %s",
                    ", ".join(
                        f"{d['label']} -> {d['currentDomain']}"
                        for d in res.get("updatedDomains", [])
                    ),
                )
        except Exception as exc:
            log.debug("On-connect domain check failed: %s", exc)
        finally:
            with _on_connect_check_lock:
                _connect_domain_check_running = False

    threading.Thread(target=_run, daemon=True, name="on-connect-domain-check").start()
    return True


set_on_connect_check_hook(trigger_background_domain_check_if_stale)


async def periodic_domain_check() -> None:
    await asyncio.sleep(30)
    while True:
        try:
            await asyncio.to_thread(check_all_domains_redirect, force=True)
            await asyncio.to_thread(sync_vixsrc_catalogue)
        except Exception as exc:
            log.warning("Periodic check error: %s", exc)
        await asyncio.sleep(max(300.0, _PERIODIC_DOMAIN_CHECK_INTERVAL))


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Initial catalogue sync in background
    asyncio.create_task(asyncio.to_thread(sync_vixsrc_catalogue))
    task = asyncio.create_task(periodic_domain_check())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass


_DOCS_ENABLED = os.environ.get("SC_ENABLE_DOCS", "0").strip() == "1"

app = FastAPI(
    title="StreamApp - Rdn API",
    version="2.0.0",
    lifespan=lifespan,
    docs_url="/docs" if _DOCS_ENABLED else None,
    redoc_url="/redoc" if _DOCS_ENABLED else None,
    openapi_url="/openapi.json" if _DOCS_ENABLED else None,
)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(WAFMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Accept"],
    expose_headers=["Retry-After", "X-WAF-Block"],
)
app.include_router(auth_router)
app.include_router(library_router)
app.include_router(party_router)
app.include_router(anime_router)


@app.websocket("/ws/party/{code}")
async def party_ws_route(
    websocket: WebSocket,
    code: str,
    token: Optional[str] = Query(None),
    guest_id: Optional[str] = Query(None),
    guest_name: Optional[str] = Query(None),
    guest_color: Optional[str] = Query(None),
    guest_avatar: Optional[str] = Query(None),
):
    await handle_party_websocket(
        websocket,
        code,
        token,
        guest_id=guest_id,
        guest_name=guest_name,
        guest_color=guest_color,
        guest_avatar=guest_avatar,
    )


@app.get("/profile-pictures/{filename}")
def get_profile_picture(filename: str):
    """Serve uploaded profile pictures safely without following symlinks or path traversal."""
    safe_path = resolve_safe_upload_path(_PROFILE_PICTURES_DIR, filename)
    if not safe_path.is_file():
        raise HTTPException(status_code=404, detail="Profile picture not found")
    ext = safe_path.suffix.lower()
    media_type = "image/png" if ext == ".png" else "image/jpeg"
    return FileResponse(
        safe_path,
        media_type=media_type,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": "inline",
            "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'none'; script-src 'none'; sandbox",
        },
    )


def cached(key: str, producer, ttl: Optional[int] = None):
    effective_ttl = ttl if ttl is not None else CACHE_TTL
    now_ts = time.time()

    hit = _cache.get(key)
    if hit and (now_ts - hit[0] < effective_ttl):
        return hit[1]

    db_hit = get_db_cache(key)
    if db_hit and (now_ts - db_hit[0] < effective_ttl):
        _cache[key] = db_hit
        return db_hit[1]

    stale = hit if hit is not None else db_hit

    try:
        value = producer()
    except Exception as exc:
        if stale is not None:
            log.warning(
                "cache producer failed for key=%r: %s; serving stale cache (age=%.1fs)",
                key,
                exc,
                now_ts - stale[0],
            )
            return stale[1]
        raise

    _cache[key] = (now_ts, value)
    try:
        set_db_cache(key, value)
    except Exception as e:
        log.warning("failed to persist cache in db for key=%r: %s", key, e)
    return value


# --------------------------------------------------------------------------- #
# TMDB API Client
# --------------------------------------------------------------------------- #


def tmdb_get(path: str, params: Optional[Dict[str, Any]] = None) -> Any:
    """Execute an authenticated request to the TMDB API."""
    key = TMDB_API_KEY or os.environ.get("TMDB_API_KEY", "").strip()
    if not key:
        raise HTTPException(
            status_code=503,
            detail=(
                "TMDB_API_KEY is not configured in .env. "
                "Please configure your free TMDB API key in .env "
                "(get one at https://www.themoviedb.org/settings/api)."
            ),
        )

    url = f"{TMDB_BASE_URL}{path}"
    req_params = dict(params or {})
    req_params.setdefault("language", "it-IT")
    headers = {"Accept": "application/json", "User-Agent": MODERN_USER_AGENT}

    if key.startswith("eyJ") or len(key) > 40:
        headers["Authorization"] = f"Bearer {key}"
    else:
        req_params["api_key"] = key

    res = requests.get(url, params=req_params, headers=headers, timeout=15)
    if res.status_code == 401:
        raise HTTPException(
            status_code=401,
            detail="Invalid TMDB_API_KEY. Verify your key at https://www.themoviedb.org/settings/api",
        )
    if res.status_code == 404:
        raise HTTPException(status_code=404, detail="Resource not found on TMDB")
    res.raise_for_status()
    return res.json()


# --------------------------------------------------------------------------- #
# Helpers & Transformers
# --------------------------------------------------------------------------- #


def _slugify(text: str) -> str:
    text = re.sub(r"[^\w\s-]", "", text.lower()).strip()
    return re.sub(r"[-\s]+", "-", text)


def _year(raw: Any) -> int:
    if not raw:
        return 0
    digits = "".join(ch for ch in str(raw) if ch.isdigit())
    return int(digits[:4]) if digits else 0


def summary_from_tmdb(
    item: Dict[str, Any], default_type: Optional[str] = None, lang: str = "it"
) -> Dict[str, Any]:
    """Map a TMDB item to TitleSummary."""
    media_type = default_type or item.get("media_type")
    if not media_type:
        media_type = "tv" if ("first_air_date" in item or ("name" in item and "title" not in item)) else "movie"

    title = item.get("title") or item.get("name") or "Untitled"
    tmdb_id = int(item.get("id") or 0)
    raw_date = item.get("release_date") or item.get("first_air_date") or ""
    year = _year(raw_date)
    score = round(float(item.get("vote_average") or 0.0), 1)

    poster_path = item.get("poster_path")
    backdrop_path = item.get("backdrop_path")
    poster_url = f"https://image.tmdb.org/t/p/w500{poster_path}" if poster_path else ""
    backdrop_url = f"https://image.tmdb.org/t/p/original{backdrop_path}" if backdrop_path else poster_url

    genres: List[str] = []
    if item.get("genres"):
        genres = [g.get("name") for g in item["genres"] if isinstance(g, dict) and g.get("name")]
    elif item.get("genre_ids"):
        gmap = _genres_map(lang)
        genres = [gmap[gid] for gid in item["genre_ids"] if gid in gmap]

    slug = f"{tmdb_id}-{media_type}-{_slugify(title)}" if title else f"{tmdb_id}-{media_type}"
    ita_available = bool(
        tmdb_id in (_vixsrc_tv if media_type == "tv" else _vixsrc_movies)
    )

    return {
        "id": tmdb_id,
        "slug": slug,
        "name": title,
        "type": media_type,
        "year": year,
        "score": score,
        "posterUrl": poster_url,
        "backdropUrl": backdrop_url,
        "genres": genres,
        "seasonsCount": item.get("number_of_seasons"),
        "plot": str(item.get("overview") or "").strip(),
        "itaAvailable": ita_available,
    }


def _fetch_season_episodes(tmdb_id: int, s_num: int, lang: str = "it") -> List[Dict[str, Any]]:
    try:
        s_data = tmdb_get(f"/tv/{tmdb_id}/season/{s_num}", {"language": _tmdb_language(lang)})
        ep_label = "Episode" if lang == "en" else "Episodio"
        episodes = []
        for ep in s_data.get("episodes") or []:
            e_num = int(ep.get("episode_number") or 1)
            still_path = ep.get("still_path")
            episodes.append(
                {
                    "id": ep.get("id") or 0,
                    "number": e_num,
                    "name": ep.get("name") or f"{ep_label} {e_num}",
                    "plot": ep.get("overview") or "",
                    "duration": ep.get("runtime") or 0,
                    "stillUrl": f"https://image.tmdb.org/t/p/w500{still_path}" if still_path else "",
                    "airDate": str(ep.get("air_date") or "").strip() or None,
                    "score": round(float(ep.get("vote_average") or 0.0), 1),
                }
            )
        return episodes
    except Exception as exc:
        log.warning("Could not fetch episodes for tv %d season %d: %s", tmdb_id, s_num, exc)
        return []


def _fetch_collection(collection_id: int, lang: str = "it") -> Optional[Dict[str, Any]]:
    """Fetch a movie collection/saga from TMDB with parts sorted chronologically."""
    tmdb_lang = _tmdb_language(lang)

    def load_collection() -> Optional[Dict[str, Any]]:
        coll = tmdb_get(f"/collection/{collection_id}", {"language": tmdb_lang})
        raw_parts = coll.get("parts") or []
        parts = [
            (r.get("release_date") or "", summary_from_tmdb(r, default_type="movie", lang=lang))
            for r in raw_parts
            if isinstance(r, dict) and r.get("id")
        ]
        parts.sort(key=lambda item: (item[0] == "", item[0], item[1]["year"]))
        return {
            "id": int(coll.get("id") or collection_id),
            "name": coll.get("name") or "",
            "parts": [p for _, p in parts],
        }

    try:
        return cached(f"collection:{lang}:{collection_id}", load_collection, ttl=86400)
    except Exception as exc:
        log.warning("Could not fetch collection %d: %s", collection_id, exc)
        return None


def _build_recommendations(
    data: Dict[str, Any], media_type: str, self_id: int, lang: str = "it", limit: int = 12
) -> List[Dict[str, Any]]:
    """Merge TMDB recommendations and similar titles, deduplicated and excluding self."""
    raw_recs = (data.get("recommendations") or {}).get("results") or []
    raw_sim = (data.get("similar") or {}).get("results") or []
    items: List[Dict[str, Any]] = []
    seen: Set[int] = {self_id}
    for r in [*raw_recs, *raw_sim]:
        if not isinstance(r, dict):
            continue
        rid = int(r.get("id") or 0)
        if not rid or rid in seen:
            continue
        if not r.get("poster_path"):
            continue
        r_type = r.get("media_type") if r.get("media_type") in ("movie", "tv") else media_type
        seen.add(rid)
        items.append(summary_from_tmdb(r, default_type=r_type, lang=lang))
        if len(items) >= limit:
            break
    return items


def _extract_certification(data: Dict[str, Any], media_type: str) -> Optional[str]:
    """Extract age rating (prefers IT, then US, then first available) from TMDB detail payload."""
    if media_type == "movie":
        entries = (data.get("release_dates") or {}).get("results") or []
        by_country: Dict[str, str] = {}
        first_any: Optional[str] = None
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            cc = str(entry.get("iso_3166_1") or "").upper()
            for rel in entry.get("release_dates") or []:
                cert = str((rel or {}).get("certification") or "").strip()
                if cert:
                    if first_any is None:
                        first_any = cert
                    if cc and cc not in by_country:
                        by_country[cc] = cert
                    break
        return by_country.get("IT") or by_country.get("US") or first_any

    entries = (data.get("content_ratings") or {}).get("results") or []
    by_country_tv: Dict[str, str] = {}
    first_any_tv: Optional[str] = None
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        cc = str(entry.get("iso_3166_1") or "").upper()
        rating = str(entry.get("rating") or "").strip()
        if rating:
            if first_any_tv is None:
                first_any_tv = rating
            if cc and cc not in by_country_tv:
                by_country_tv[cc] = rating
    return by_country_tv.get("IT") or by_country_tv.get("US") or first_any_tv


def _extract_next_episode(data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    nxt = data.get("next_episode_to_air")
    if not isinstance(nxt, dict):
        return None
    air_str = str(nxt.get("air_date") or "").strip()
    if not air_str:
        return None
    try:
        air_date = date.fromisoformat(air_str[:10])
    except ValueError:
        return None
    today = datetime.now(timezone.utc).date()
    if air_date < today:
        return None
    return {
        "season": int(nxt.get("season_number") or 0),
        "episode": int(nxt.get("episode_number") or 0),
        "name": str(nxt.get("name") or "").strip(),
        "airDate": air_date.isoformat(),
        "daysUntil": (air_date - today).days,
    }


def _extract_trailers(data: Dict[str, Any]) -> List[Dict[str, Any]]:
    priority = {"Trailer": 0, "Teaser": 1, "Clip": 2, "Featurette": 3}
    candidates: List[Tuple[int, int, Dict[str, Any]]] = []
    seen_keys: Set[str] = set()
    for v in (data.get("videos") or {}).get("results") or []:
        if not isinstance(v, dict):
            continue
        if v.get("site") != "YouTube":
            continue
        v_type = str(v.get("type") or "")
        if v_type not in priority:
            continue
        key = str(v.get("key") or "").strip()
        if not key or key in seen_keys:
            continue
        seen_keys.add(key)
        official_rank = 0 if v.get("official") else 1
        candidates.append(
            (
                priority[v_type],
                official_rank,
                {
                    "name": str(v.get("name") or v_type).strip(),
                    "type": v_type,
                    "key": key,
                    "url": f"https://www.youtube.com/watch?v={key}",
                },
            )
        )
    candidates.sort(key=lambda item: (item[0], item[1]))
    return [c[2] for c in candidates[:4]]


def detail_from_tmdb(
    data: Dict[str, Any], media_type: str, lang: str = "it"
) -> Dict[str, Any]:
    """Map TMDB detail payload to TitleDetail."""
    tmdb_id = int(data.get("id") or 0)
    title = data.get("title") or data.get("name") or "Untitled"
    raw_date = data.get("release_date") or data.get("first_air_date") or ""
    year = _year(raw_date)
    score = round(float(data.get("vote_average") or 0.0), 1)

    poster_path = data.get("poster_path")
    backdrop_path = data.get("backdrop_path")
    poster_url = f"https://image.tmdb.org/t/p/w500{poster_path}" if poster_path else ""
    backdrop_url = f"https://image.tmdb.org/t/p/original{backdrop_path}" if backdrop_path else poster_url

    genres = [g.get("name") for g in data.get("genres") or [] if g.get("name")]

    raw_cast = (data.get("credits") or {}).get("cast") or []
    cast = [c.get("name") for c in raw_cast[:15] if c.get("name")]
    cast_people: List[Dict[str, Any]] = []
    for c in raw_cast[:15]:
        if not isinstance(c, dict) or not c.get("id") or not c.get("name"):
            continue
        p_path = c.get("profile_path")
        cast_people.append(
            {
                "id": int(c["id"]),
                "name": str(c["name"]),
                "character": str(c.get("character") or ""),
                "profileUrl": f"https://image.tmdb.org/t/p/w185{p_path}" if p_path else "",
            }
        )

    directors: List[Dict[str, Any]] = []
    seen_directors: Set[int] = set()
    raw_crew = (data.get("credits") or {}).get("crew") or []
    if media_type == "movie":
        for c in raw_crew:
            if not isinstance(c, dict) or c.get("job") != "Director":
                continue
            cid = int(c.get("id") or 0)
            if not cid or cid in seen_directors or not c.get("name"):
                continue
            seen_directors.add(cid)
            p_path = c.get("profile_path")
            directors.append(
                {
                    "id": cid,
                    "name": str(c["name"]),
                    "job": "Director",
                    "profileUrl": f"https://image.tmdb.org/t/p/w185{p_path}" if p_path else "",
                }
            )
            if len(directors) >= 5:
                break
    else:
        for c in data.get("created_by") or []:
            if not isinstance(c, dict):
                continue
            cid = int(c.get("id") or 0)
            if not cid or cid in seen_directors or not c.get("name"):
                continue
            seen_directors.add(cid)
            p_path = c.get("profile_path")
            directors.append(
                {
                    "id": cid,
                    "name": str(c["name"]),
                    "job": "Creator",
                    "profileUrl": f"https://image.tmdb.org/t/p/w185{p_path}" if p_path else "",
                }
            )
            if len(directors) >= 5:
                break
        if not directors:
            for target_job in ("Director", "Series Director", "Executive Producer"):
                for c in raw_crew:
                    if not isinstance(c, dict) or c.get("job") != target_job:
                        continue
                    cid = int(c.get("id") or 0)
                    if not cid or cid in seen_directors or not c.get("name"):
                        continue
                    seen_directors.add(cid)
                    p_path = c.get("profile_path")
                    directors.append(
                        {
                            "id": cid,
                            "name": str(c["name"]),
                            "job": target_job,
                            "profileUrl": f"https://image.tmdb.org/t/p/w185{p_path}" if p_path else "",
                        }
                    )
                    if len(directors) >= 5:
                        break
                if directors:
                    break

    trailers = _extract_trailers(data)
    trailer_url = trailers[0]["url"] if trailers else None

    imdb_id = data.get("imdb_id") or data.get("external_ids", {}).get("imdb_id")

    seasons: List[Dict[str, Any]] = []
    runtime = data.get("runtime") or 0

    if media_type == "tv":
        raw_seasons = [s for s in data.get("seasons") or [] if (s.get("season_number") or 0) > 0]
        season_label = "Season" if lang == "en" else "Stagione"
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
            futures = {
                executor.submit(_fetch_season_episodes, tmdb_id, s["season_number"], lang): s
                for s in raw_seasons
            }
            for future in concurrent.futures.as_completed(futures):
                s_info = futures[future]
                s_num = int(s_info["season_number"])
                eps = future.result()
                # If Vixsrc episode list has records for this show, filter to available episodes
                if _vixsrc_episodes:
                    vix_filtered = [ep for ep in eps if (tmdb_id, s_num, ep["number"]) in _vixsrc_episodes]
                    if vix_filtered:
                        eps = vix_filtered
                seasons.append(
                    {
                        "number": s_num,
                        "name": s_info.get("name") or f"{season_label} {s_num}",
                        "episodes": eps,
                    }
                )
        seasons.sort(key=lambda s: s["number"])
        if not runtime and seasons and seasons[0]["episodes"]:
            runtime = seasons[0]["episodes"][0]["duration"]
        if not runtime and data.get("episode_run_time"):
            runtime = data["episode_run_time"][0]

    collection: Optional[Dict[str, Any]] = None
    if media_type == "movie":
        coll_meta = data.get("belongs_to_collection")
        if isinstance(coll_meta, dict) and coll_meta.get("id"):
            collection = _fetch_collection(int(coll_meta["id"]), lang=lang)

    recommendations = _build_recommendations(data, media_type, tmdb_id, lang=lang, limit=12)

    slug = f"{tmdb_id}-{media_type}-{_slugify(title)}" if title else f"{tmdb_id}-{media_type}"
    tagline = str(data.get("tagline") or "").strip()
    release_date = raw_date.strip() or None
    certification = _extract_certification(data, media_type)
    original_language = str(data.get("original_language") or "").strip().lower()
    original_title = str(data.get("original_title") or data.get("original_name") or "").strip()

    origin_countries: List[str] = []
    if isinstance(data.get("origin_country"), list) and data.get("origin_country"):
        origin_countries = [str(c).strip() for c in data["origin_country"] if str(c).strip()][:4]
    elif isinstance(data.get("production_countries"), list):
        origin_countries = [
            str(c.get("name") or c.get("iso_3166_1") or "").strip()
            for c in data["production_countries"]
            if isinstance(c, dict) and (c.get("name") or c.get("iso_3166_1"))
        ][:4]

    raw_studios = (
        (data.get("networks") or []) + (data.get("production_companies") or [])
        if media_type == "tv"
        else (data.get("production_companies") or [])
    )
    studios: List[str] = []
    seen_studios: Set[str] = set()
    for st in raw_studios:
        if not isinstance(st, dict):
            continue
        st_name = str(st.get("name") or "").strip()
        if st_name and st_name.lower() not in seen_studios:
            seen_studios.add(st_name.lower())
            studios.append(st_name)
            if len(studios) >= 4:
                break

    budget = int(data.get("budget") or 0) if media_type == "movie" else 0
    revenue = int(data.get("revenue") or 0) if media_type == "movie" else 0
    episodes_count = (
        int(data.get("number_of_episodes") or sum(len(s["episodes"]) for s in seasons))
        if media_type == "tv"
        else None
    )
    next_episode_to_air = _extract_next_episode(data) if media_type == "tv" else None
    ita_available = bool(
        tmdb_id in (_vixsrc_tv if media_type == "tv" else _vixsrc_movies)
    )
    tv_status = str(data.get("status") or "").strip()

    return {
        "id": tmdb_id,
        "slug": slug,
        "name": title,
        "originalTitle": original_title,
        "type": media_type,
        "year": year,
        "score": score,
        "posterUrl": poster_url,
        "backdropUrl": backdrop_url,
        "genres": genres,
        "seasonsCount": data.get("number_of_seasons") or (len(seasons) if seasons else None),
        "episodesCount": episodes_count,
        "plot": data.get("overview") or "",
        "tagline": tagline,
        "releaseDate": release_date,
        "certification": certification,
        "originalLanguage": original_language,
        "originCountries": origin_countries,
        "studios": studios,
        "budget": budget,
        "revenue": revenue,
        "nextEpisodeToAir": next_episode_to_air,
        "itaAvailable": ita_available,
        "quality": "HD",
        "runtime": runtime or 0,
        "status": "Series" if media_type == "tv" else (data.get("status") or "Released"),
        "tvStatus": tv_status,
        "cast": cast,
        "castPeople": cast_people,
        "directors": directors,
        "trailerUrl": trailer_url,
        "trailers": trailers,
        "tmdbId": tmdb_id,
        "imdbId": imdb_id,
        "seasons": seasons,
        "collection": collection,
        "recommendations": recommendations,
    }


# --------------------------------------------------------------------------- #
# Playback resolver (Vixsrc)
# --------------------------------------------------------------------------- #


def _scrape(pattern: str, page: str, what: str) -> str:
    match = re.search(pattern, page)
    if not match:
        log.warning("playback host scrape miss: %s (page %d bytes)", what, len(page))
        raise LookupError(what)
    return match.group(1)


def resolve_playlist(
    tmdb_id: int,
    media_type: str,
    season: Optional[int] = None,
    episode: Optional[int] = None,
    lang: str = "it",
) -> Optional[Dict[str, Any]]:
    """Resolve a playable HLS master playlist from Vixsrc."""
    base = f"https://{VIXSRC_DOMAIN}"
    kind = "tv" if media_type == "tv" else "movie"
    suffix = f"/{season}/{episode}" if season and episode else ""
    referer = f"{base}/{kind}/{tmdb_id}{suffix}?lang={lang}"

    api_path = f"/api/{kind}/{tmdb_id}{suffix}?lang={lang}"
    log.debug("resolve GET %s%s", base, api_path)
    try:
        res = vixsrc_session.get(base + api_path, headers={"referer": referer}, timeout=20)
    except requests.RequestException:
        log.warning("resolve request to %s failed, checking vixsrc redirect", base + api_path)
        check = check_vixsrc_redirect()
        if check.get("redirected"):
            base = f"https://{VIXSRC_DOMAIN}"
            referer = f"{base}/{kind}/{tmdb_id}{suffix}"
            log.info("retrying resolve with new vixsrc domain %s", VIXSRC_DOMAIN)
            res = vixsrc_session.get(base + api_path, headers={"referer": referer}, timeout=20)
        else:
            raise

    final_host = urlparse(res.url).netloc.split(":")[0].strip().lower()
    if (
        final_host
        and final_host != VIXSRC_DOMAIN.lower()
        and _is_valid_vixsrc_redirect(final_host, res.text[:2000] if hasattr(res, "text") else "")
    ):
        log.info("resolve_playlist followed redirect: %s -> %s", VIXSRC_DOMAIN, final_host)
        set_setting("vixsrc_domain", final_host)
        configure_domains(final_host)
        base = f"https://{VIXSRC_DOMAIN}"

    if res.status_code == 404:
        log.warning("playback host has no %s", api_path)
        return None
    if res.status_code != 200:
        log.warning("playback host %s returned %s", api_path, res.status_code)
        raise RuntimeError(f"playback host returned {res.status_code}")

    src = (res.json() or {}).get("src")
    if not src:
        raise RuntimeError("playback host returned no embed source")

    embed_url = src if src.startswith("http") else base + src
    embed_url = validate_safe_external_url(embed_url, extra_blocked=BLOCKED_HOST_PATTERNS, check_dns=True)
    try:
        page_res = vixsrc_session.get(embed_url, headers={"referer": referer}, timeout=20)
        page = page_res.text
        embed_final_host = urlparse(page_res.url).netloc.split(":")[0].strip().lower()
        if (
            embed_final_host
            and embed_final_host != VIXSRC_DOMAIN.lower()
            and _is_valid_vixsrc_redirect(embed_final_host, page[:2000])
        ):
            log.info("embed followed redirect: %s -> %s", VIXSRC_DOMAIN, embed_final_host)
            set_setting("vixsrc_domain", embed_final_host)
            configure_domains(embed_final_host)
    except requests.RequestException:
        log.warning("embed fetch failed, checking vixsrc redirect")
        check = check_vixsrc_redirect()
        if check.get("redirected"):
            base = f"https://{VIXSRC_DOMAIN}"
            referer = f"{base}/{kind}/{tmdb_id}{suffix}"
            embed_url = src if src.startswith("http") else base + src
            embed_url = validate_safe_external_url(embed_url, extra_blocked=BLOCKED_HOST_PATTERNS, check_dns=True)
            page_res = vixsrc_session.get(embed_url, headers={"referer": referer}, timeout=20)
            page = page_res.text
        else:
            raise

    raw_params = _scrape(
        r"window\.masterPlaylist[^:]+params:[^{]+({[^<]+?})", page, "playlist params"
    )
    params = json.loads(re.sub(r',[^"]+}', "}", raw_params.replace("'", '"')))
    playlist_url = _scrape(
        r"window\.masterPlaylist\s*=\s*\{[\s\S]*?url:\s*'([^']+)'", page, "playlist url"
    )
    fhd_flag = re.search(r"window\.canPlayFHD\s+?=\s+?(\w+)", page)
    fhd = bool(fhd_flag and fhd_flag.group(1) == "true")

    if params.get("asn"):
        log.warning("playback host signed asn=%r", params["asn"])

    playlist = (
        playlist_url
        + ("&" if "?" in playlist_url else "?")
        + f"expires={params['expires']}&token={params['token']}"
        + ("&h=1" if fhd else "")
    )
    log.debug("resolved playlist for %s %s (fhd=%s)", kind, tmdb_id, fhd)
    return {"playlistUrl": playlist, "expiresAt": int(params["expires"]), "fhd": fhd}


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #


@app.get("/health")
def health():
    key = TMDB_API_KEY or os.environ.get("TMDB_API_KEY", "").strip()
    return {
        "ok": True,
        "domain": VIXSRC_DOMAIN,
        "vixsrc_domain": VIXSRC_DOMAIN,
        "bingeapi_domain": BINGEAPI_DOMAIN,
        "tmdb_configured": bool(key),
        "vixsrc_movies_count": len(_vixsrc_movies),
        "vixsrc_tv_count": len(_vixsrc_tv),
    }


def _validate_public_domain(value: str, *, allow_empty: bool = False) -> str:
    cleaned = value.strip().removeprefix("https://").removeprefix("http://").rstrip("/").lower()
    if allow_empty and not cleaned:
        return ""
    if not cleaned or "/" in cleaned or " " in cleaned:
        raise ValueError("domain must be a hostname without a scheme or path")
    if not is_safe_public_hostname(cleaned, extra_blocked=BLOCKED_HOST_PATTERNS):
        raise ValueError("domain must be a valid public hostname (private IPs and internal hosts are forbidden)")
    if not verify_hostname_not_private_ip(cleaned):
        raise ValueError("domain resolves to a private or non-public IP address")
    return cleaned


class DomainSettings(BaseModel):
    vixsrcDomain: str = Field(min_length=1, max_length=253)
    bingeapiDomain: Optional[str] = Field(default=None, max_length=253)
    anipmDomain: Optional[str] = Field(default=None, max_length=253)
    animeworldDomain: Optional[str] = Field(default=None, max_length=253)
    scDomain: Optional[str] = Field(default=None, max_length=253)

    @field_validator("vixsrcDomain")
    @classmethod
    def validate_domain(cls, value: str) -> str:
        return _validate_public_domain(value, allow_empty=False)

    @field_validator("bingeapiDomain", "anipmDomain", "animeworldDomain")
    @classmethod
    def validate_optional_domain(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        return _validate_public_domain(value, allow_empty=True)


@app.get("/settings/domains")
def get_domain_settings(_: Dict[str, Any] = Depends(require_admin)):
    return {
        "vixsrcDomain": get_setting("vixsrc_domain", VIXSRC_DOMAIN),
        "bingeapiDomain": get_setting("bingeapi_domain", BINGEAPI_DOMAIN),
        "anipmDomain": get_setting(
            "anipm_domain", os.environ.get("SC_ANIPM_DOMAIN", DEFAULT_ANIPM_DOMAIN)
        ),
        "animeworldDomain": get_setting(
            "animeworld_domain",
            os.environ.get("SC_ANIMEWORLD_DOMAIN", DEFAULT_ANIMEWORLD_DOMAIN),
        ),
    }


@app.put("/settings/domains")
def update_domain_settings(
    body: DomainSettings, _: Dict[str, Any] = Depends(require_admin)
):
    set_setting("vixsrc_domain", body.vixsrcDomain)
    if body.bingeapiDomain is not None:
        set_setting("bingeapi_domain", body.bingeapiDomain)
    anime_changed = False
    if body.anipmDomain is not None:
        set_setting("anipm_domain", body.anipmDomain)
        anime_changed = True
    if body.animeworldDomain is not None:
        set_setting("animeworld_domain", body.animeworldDomain)
        anime_changed = True
    if anime_changed:
        clear_anime_cache()
    configure_domains(
        body.vixsrcDomain,
        bingeapi_domain=body.bingeapiDomain,
    )
    return {
        "vixsrcDomain": VIXSRC_DOMAIN,
        "bingeapiDomain": BINGEAPI_DOMAIN,
        "anipmDomain": get_anipm_domain(),
        "animeworldDomain": get_animeworld_domain(),
    }


@app.post("/settings/domains/check-redirect")
def check_domain_redirect_endpoint(_: Dict[str, Any] = Depends(require_admin)):
    return check_all_domains_redirect(force=True)


@app.get("/player")
def player():
    """Playback embed hosts, so the dashboard can build iframe URLs client-side."""
    trigger_background_domain_check_if_stale()
    _, vixsrc_domain = current_domains()
    bingeapi_domain = get_setting("bingeapi_domain", BINGEAPI_DOMAIN).strip()
    return {
        "provider": "vixsrc",
        "domain": vixsrc_domain,
        "enabled": bool(vixsrc_domain),
        "providers": [
            {
                "id": "bingeapi",
                "label": "BingeAPI",
                "domain": bingeapi_domain,
                "enabled": bool(bingeapi_domain),
            },
            {
                "id": "vixsrc",
                "label": "Vixsrc",
                "domain": vixsrc_domain,
                "enabled": bool(vixsrc_domain),
            },
        ],
    }


@app.get("/stream", dependencies=[Depends(limit_requests("stream", 30, 60.0))])
def stream(
    tmdb: int = Query(..., gt=0, le=100_000_000),
    type: str = Query("movie", pattern="^(movie|tv)$"),
    s: Optional[int] = Query(None, gt=0, le=1000),
    e: Optional[int] = Query(None, gt=0, le=10000),
    lang: str = Query("it", min_length=2, max_length=10, pattern=r"^[a-zA-Z-]+$"),
):
    """Direct HLS master playlist resolved from Vixsrc."""
    if not VIXSRC_DOMAIN:
        raise HTTPException(status_code=503, detail="no playback host configured")
    if type == "tv" and not (s and e):
        raise HTTPException(status_code=422, detail="series need both s and e")

    try:
        resolved = cached(
            f"stream:{type}:{tmdb}:{s}:{e}:{lang.lower()}",
            lambda: resolve_playlist(tmdb, type, s, e, lang=lang.lower()),
        )
    except HTTPException:
        raise
    except Exception:
        log.exception("stream %s %s failed", type, tmdb)
        raise HTTPException(status_code=502, detail="could not resolve stream from upstream provider")

    if resolved is None:
        raise HTTPException(status_code=404, detail="title not available on the playback host")
    return {"provider": "vixsrc", **resolved}


@app.get("/search", dependencies=[Depends(limit_requests("search", 40, 60.0))])
def search(
    q: str = Query(..., max_length=120),
    lang: str = Query("it", pattern="^(it|en)$"),
):
    """Search titles via TMDB in the requested locale (it-IT or en-US)."""
    tmdb_lang = "en-US" if lang == "en" else "it-IT"
    try:
        payload = tmdb_get("/search/multi", {"query": q, "language": tmdb_lang})
        results = payload.get("results") or []
        items = []
        for r in results:
            if r.get("media_type") not in ("movie", "tv"):
                continue
            items.append(summary_from_tmdb(r, lang=lang))
        return items
    except HTTPException:
        raise
    except Exception:
        log.exception("search q=%r lang=%r failed", q, lang)
        raise HTTPException(status_code=502, detail="TMDB search failed")


@app.get("/search/people", dependencies=[Depends(limit_requests("search", 40, 60.0))])
def search_people(
    q: str = Query(..., max_length=120),
    lang: str = Query("it", pattern="^(it|en)$"),
):
    """Search actors, directors, and creators via TMDB."""
    trimmed = q.strip()
    if len(trimmed) < 2:
        return []
    tmdb_lang = _tmdb_language(lang)

    def _load() -> List[Dict[str, Any]]:
        payload = tmdb_get("/search/person", {"query": trimmed, "language": tmdb_lang})
        results = payload.get("results") or []
        people: List[Dict[str, Any]] = []
        for r in results:
            if not isinstance(r, dict):
                continue
            pid = int(r.get("id") or 0)
            name = str(r.get("name") or "").strip()
            if not pid or not name:
                continue
            p_path = r.get("profile_path")
            known_for = [
                str(k.get("title") or k.get("name") or "").strip()
                for k in (r.get("known_for") or [])
                if isinstance(k, dict) and (k.get("title") or k.get("name"))
            ][:3]
            people.append(
                {
                    "id": pid,
                    "name": name,
                    "department": str(r.get("known_for_department") or "").strip(),
                    "profileUrl": f"https://image.tmdb.org/t/p/w185{p_path}" if p_path else "",
                    "knownFor": known_for,
                }
            )
            if len(people) >= 12:
                break
        return people

    try:
        return cached(f"search_people:v1:{lang}:{trimmed.lower()}", _load, ttl=1800)
    except HTTPException:
        raise
    except Exception:
        log.exception("search_people q=%r lang=%r failed", q, lang)
        raise HTTPException(status_code=502, detail="TMDB people search failed")


@app.get("/trending")
def trending(lang: str = Query("it", pattern="^(it|en)$")):
    """Trending movies and TV series."""
    trigger_background_domain_check_if_stale()
    tmdb_lang = _tmdb_language(lang)

    def get_trending():
        payload = tmdb_get("/trending/all/week", {"language": tmdb_lang})
        results = payload.get("results") or []
        items = []
        for r in results:
            if r.get("media_type") not in ("movie", "tv"):
                continue
            items.append(summary_from_tmdb(r, lang=lang))

        # Prioritize titles that exist on Vixsrc if available
        if _vixsrc_loaded and (_vixsrc_movies or _vixsrc_tv):
            available = [
                i
                for i in items
                if (i["type"] == "movie" and i["id"] in _vixsrc_movies)
                or (i["type"] == "tv" and i["id"] in _vixsrc_tv)
            ]
            if len(available) >= 12:
                return available[:24]

        return items[:24]

    try:
        return cached(f"trending:v2:{lang}", get_trending, ttl=1800)
    except HTTPException:
        raise
    except Exception:
        log.exception("trending failed")
        raise HTTPException(status_code=502, detail="TMDB trending failed")


@app.get("/latest")
def latest(lang: str = Query("it", pattern="^(it|en)$")):
    """Latest movies and TV series."""
    tmdb_lang = _tmdb_language(lang)

    def get_latest():
        m_payload = tmdb_get("/movie/now_playing", {"language": tmdb_lang, "page": 1})
        tv_payload = tmdb_get("/tv/on_the_air", {"language": tmdb_lang, "page": 1})
        m_items = [
            summary_from_tmdb(r, default_type="movie", lang=lang)
            for r in (m_payload.get("results") or [])
        ]
        tv_items = [
            summary_from_tmdb(r, default_type="tv", lang=lang)
            for r in (tv_payload.get("results") or [])
        ]
        all_items = m_items + tv_items
        all_items.sort(key=lambda x: x["year"], reverse=True)

        if _vixsrc_loaded and (_vixsrc_movies or _vixsrc_tv):
            available = [
                i
                for i in all_items
                if (i["type"] == "movie" and i["id"] in _vixsrc_movies)
                or (i["type"] == "tv" and i["id"] in _vixsrc_tv)
            ]
            if len(available) >= 15:
                return available[:60]

        return all_items[:60]

    try:
        return cached(f"latest:v2:{lang}", get_latest, ttl=1800)
    except HTTPException:
        raise
    except Exception:
        log.exception("latest failed")
        raise HTTPException(status_code=502, detail="TMDB latest failed")


@app.get("/top-rated")
def top_rated(
    lang: str = Query("it", pattern="^(it|en)$"),
    type: str = Query("all", pattern="^(all|movie|tv)$"),
):
    """Top-rated movies and/or TV series of all time from TMDB."""
    tmdb_lang = _tmdb_language(lang)
    type_val = type if isinstance(type, str) and type in ("all", "movie", "tv") else "all"

    def get_top():
        m_items: List[Dict[str, Any]] = []
        tv_items: List[Dict[str, Any]] = []
        if type_val in ("all", "movie"):
            m_payload = tmdb_get("/movie/top_rated", {"language": tmdb_lang, "page": 1})
            m_items = [
                summary_from_tmdb(r, default_type="movie", lang=lang)
                for r in (m_payload.get("results") or [])
                if r.get("poster_path")
            ]
        if type_val in ("all", "tv"):
            tv_payload = tmdb_get("/tv/top_rated", {"language": tmdb_lang, "page": 1})
            tv_items = [
                summary_from_tmdb(r, default_type="tv", lang=lang)
                for r in (tv_payload.get("results") or [])
                if r.get("poster_path")
            ]

        if type_val == "movie":
            return m_items[:20]
        if type_val == "tv":
            return tv_items[:20]

        interleaved: List[Dict[str, Any]] = []
        seen: Set[Tuple[str, int]] = set()
        for idx in range(max(len(m_items), len(tv_items))):
            for bucket in (m_items, tv_items):
                if idx < len(bucket):
                    it = bucket[idx]
                    key = (it["type"], it["id"])
                    if key not in seen:
                        seen.add(key)
                        interleaved.append(it)
        return interleaved[:20]

    try:
        return cached(f"top_rated:v1:{lang}:{type_val}", get_top, ttl=3600)
    except HTTPException:
        raise
    except Exception:
        log.exception("top_rated failed")
        raise HTTPException(status_code=502, detail="TMDB top-rated failed")


_DECADE_RANGES: Dict[str, Tuple[Optional[str], Optional[str]]] = {
    "2020s": ("2020-01-01", None),
    "2010s": ("2010-01-01", "2019-12-31"),
    "2000s": ("2000-01-01", "2009-12-31"),
    "1990s": ("1990-01-01", "1999-12-31"),
    "classic": (None, "1989-12-31"),
}


@app.get("/catalogue", dependencies=[Depends(limit_requests("catalogue", 60, 60.0))])
def catalogue(
    page: int = Query(1, ge=1, le=MAX_CATALOGUE_PAGES),
    type: str = Query("all", pattern="^(all|movie|tv)$"),
    genre: Optional[str] = Query(None, max_length=60),
    sort: str = Query("popularity", pattern="^(popularity|rating|newest)$"),
    lang: str = Query("it", pattern="^(it|en)$"),
    min_score: Optional[float] = Query(None, ge=0.0, le=10.0),
    decade: Optional[str] = Query(None, pattern="^(2020s|2010s|2000s|1990s|classic)$"),
    ita_only: bool = Query(False),
):
    """Paginated catalogue backed by TMDB Discover with type, genre, decade, rating, ITA, and sort filters."""
    tmdb_lang = _tmdb_language(lang)
    raw_genre = (genre if isinstance(genre, str) else "").strip()
    genre_key = "" if raw_genre.lower() in ("", "all") else raw_genre
    min_score_val: Optional[float] = (
        round(float(min_score), 1)
        if isinstance(min_score, (int, float)) and not isinstance(min_score, bool) and min_score > 0
        else None
    )
    decade_val: Optional[str] = (
        decade if isinstance(decade, str) and decade in _DECADE_RANGES else None
    )
    ita_only_val: bool = ita_only if isinstance(ita_only, bool) else False

    gmap = _genres_map(lang)
    genres_for_type = [
        gmap[gid]
        for gid in (
            MOVIE_GENRE_IDS.values()
            if type == "movie"
            else TV_GENRE_IDS.values()
            if type == "tv"
            else dict.fromkeys([*MOVIE_GENRE_IDS.values(), *TV_GENRE_IDS.values()])
        )
        if gid in gmap
    ]

    # Resolve genre case-insensitively against both Italian and English names
    matched_genre: Optional[str] = None
    if genre_key:
        lower_lookup = {name.lower(): name for name in ALL_GENRE_NAMES}
        for gid, it_name in TMDB_GENRES.items():
            en_name = TMDB_GENRES_EN.get(gid)
            if en_name and it_name in lower_lookup.values():
                lower_lookup[en_name.lower()] = it_name
        matched_genre = lower_lookup.get(genre_key.lower())
        if matched_genre is None:
            return {
                "items": [],
                "page": page,
                "totalPages": 0,
                "totalResults": 0,
                "genres": genres_for_type,
            }

    cache_key = (
        f"catalogue:v2:{lang}:{type}:{sort}:{matched_genre or 'all'}:"
        f"{decade_val or 'all'}:{min_score_val or 0}:{int(ita_only_val)}:{page}"
    )

    def build_params(media_kind: str) -> Optional[Dict[str, Any]]:
        today_iso = date.today().isoformat()
        params: Dict[str, Any] = {
            "language": tmdb_lang,
            "page": page,
            "include_adult": "false",
        }
        if sort == "rating":
            params["sort_by"] = "vote_average.desc"
            params["vote_count.gte"] = 150 if media_kind == "movie" else 80
        elif sort == "newest":
            if media_kind == "movie":
                params["sort_by"] = "primary_release_date.desc"
                params["primary_release_date.lte"] = today_iso
            else:
                params["sort_by"] = "first_air_date.desc"
                params["first_air_date.lte"] = today_iso
            params["vote_count.gte"] = 5
        else:
            params["sort_by"] = "popularity.desc"

        if min_score_val is not None:
            params["vote_average.gte"] = min_score_val
            min_votes = 50 if media_kind == "movie" else 30
            params["vote_count.gte"] = max(int(params.get("vote_count.gte") or 0), min_votes)

        if decade_val is not None:
            start_iso, end_iso = _DECADE_RANGES[decade_val]
            date_field = "primary_release_date" if media_kind == "movie" else "first_air_date"
            if start_iso:
                params[f"{date_field}.gte"] = start_iso
            effective_end = end_iso or today_iso
            if effective_end:
                existing_lte = params.get(f"{date_field}.lte")
                params[f"{date_field}.lte"] = (
                    min(existing_lte, effective_end) if existing_lte else effective_end
                )

        if matched_genre:
            if type == "movie":
                gid = MOVIE_GENRE_IDS.get(matched_genre)
            elif type == "tv":
                gid = TV_GENRE_IDS.get(matched_genre)
            else:
                gid = (
                    ALL_GENRE_MOVIE_MAP.get(matched_genre)
                    if media_kind == "movie"
                    else ALL_GENRE_TV_MAP.get(matched_genre)
                )
            if gid is None:
                return None
            params["with_genres"] = str(gid)
        return params

    def fetch_discover(media_kind: str) -> Tuple[List[Dict[str, Any]], int, int]:
        params = build_params(media_kind)
        if params is None:
            return ([], 0, 0)
        payload = tmdb_get(f"/discover/{media_kind}", params)
        items = [
            summary_from_tmdb(r, default_type=media_kind, lang=lang)
            for r in (payload.get("results") or [])
        ]
        if ita_only_val and (_vixsrc_movies or _vixsrc_tv):
            items = [it for it in items if it.get("itaAvailable")]
        total_pages = min(MAX_CATALOGUE_PAGES, max(0, int(payload.get("total_pages") or 0)))
        total_results = max(0, int(payload.get("total_results") or 0))
        return (items, total_pages, total_results)

    def load_page() -> Dict[str, Any]:
        if type == "movie":
            items, total_pages, total_results = fetch_discover("movie")
        elif type == "tv":
            items, total_pages, total_results = fetch_discover("tv")
        else:
            m_items, m_pages, m_results = [], 0, 0
            t_items, t_pages, t_results = [], 0, 0
            m_err: Optional[Exception] = None
            t_err: Optional[Exception] = None
            try:
                m_items, m_pages, m_results = fetch_discover("movie")
            except HTTPException as exc:
                if exc.status_code not in (400, 404):
                    m_err = exc
            try:
                t_items, t_pages, t_results = fetch_discover("tv")
            except HTTPException as exc:
                if exc.status_code not in (400, 404):
                    t_err = exc

            if m_err and t_err:
                raise m_err

            items = []
            seen: Set[Tuple[str, int]] = set()
            if sort == "popularity":
                for idx in range(max(len(m_items), len(t_items))):
                    if idx < len(m_items):
                        it = m_items[idx]
                        key = (it["type"], it["id"])
                        if key not in seen:
                            seen.add(key)
                            items.append(it)
                    if idx < len(t_items):
                        it = t_items[idx]
                        key = (it["type"], it["id"])
                        if key not in seen:
                            seen.add(key)
                            items.append(it)
            else:
                for it in [*m_items, *t_items]:
                    key = (it["type"], it["id"])
                    if key not in seen:
                        seen.add(key)
                        items.append(it)
                if sort == "rating":
                    items.sort(key=lambda x: (x["score"], x["year"]), reverse=True)
                else:
                    items.sort(key=lambda x: (x["year"], x["score"]), reverse=True)

            total_pages = min(MAX_CATALOGUE_PAGES, max(m_pages, t_pages))
            total_results = m_results + t_results

        return {
            "items": items,
            "page": page,
            "totalPages": total_pages,
            "totalResults": total_results,
            "genres": genres_for_type,
        }

    try:
        return cached(cache_key, load_page, ttl=1800)
    except HTTPException:
        raise
    except Exception:
        log.exception("catalogue failed key=%r", cache_key)
        raise HTTPException(status_code=502, detail="TMDB catalogue failed")


@app.get("/title/{content_id}", dependencies=[Depends(limit_requests("title_detail", 90, 60.0))])
def title(content_id: str, lang: str = Query("it", pattern="^(it|en)$")):
    """Fetch title details, cast, trailers, and seasons/episodes in the requested locale."""
    if len(content_id) > 200:
        raise HTTPException(status_code=400, detail="Invalid title id")
    tmdb_lang = _tmdb_language(lang)

    append_fields = (
        "credits,videos,external_ids,recommendations,similar,release_dates,content_ratings"
    )

    def load():
        match = re.match(r"^(\d+)(?:-(movie|tv))?", content_id.strip())
        if not match:
            raise HTTPException(status_code=400, detail="Invalid title id")
        tmdb_id = int(match.group(1))
        inferred_type = match.group(2)

        # 1. If explicit type in slug/id (e.g. 1396-tv-breaking-bad or 550-movie-fight-club)
        if inferred_type in ("movie", "tv"):
            data = tmdb_get(
                f"/{inferred_type}/{tmdb_id}",
                {"append_to_response": append_fields, "language": tmdb_lang},
            )
            return detail_from_tmdb(data, inferred_type, lang=lang)

        # 2. If known from vixsrc catalog
        if tmdb_id in _vixsrc_tv and tmdb_id not in _vixsrc_movies:
            data = tmdb_get(
                f"/tv/{tmdb_id}",
                {"append_to_response": append_fields, "language": tmdb_lang},
            )
            return detail_from_tmdb(data, "tv", lang=lang)
        if tmdb_id in _vixsrc_movies and tmdb_id not in _vixsrc_tv:
            data = tmdb_get(
                f"/movie/{tmdb_id}",
                {"append_to_response": append_fields, "language": tmdb_lang},
            )
            return detail_from_tmdb(data, "movie", lang=lang)

        # 3. Check both and match slug or compare popularity
        m_data = None
        t_data = None
        try:
            m_data = tmdb_get(
                f"/movie/{tmdb_id}",
                {"append_to_response": append_fields, "language": tmdb_lang},
            )
        except Exception:
            pass
        try:
            t_data = tmdb_get(
                f"/tv/{tmdb_id}",
                {"append_to_response": append_fields, "language": tmdb_lang},
            )
        except Exception:
            pass

        if m_data and not t_data:
            return detail_from_tmdb(m_data, "movie", lang=lang)
        if t_data and not m_data:
            return detail_from_tmdb(t_data, "tv", lang=lang)
        if not m_data and not t_data:
            raise HTTPException(status_code=404, detail="Title not found on TMDB")

        # Both exist with same numeric ID
        slug_tail = content_id.split("-", 1)[1] if "-" in content_id else ""
        m_slug = _slugify(m_data.get("title") or "")
        t_slug = _slugify(t_data.get("name") or "")

        if slug_tail and t_slug and t_slug in slug_tail:
            return detail_from_tmdb(t_data, "tv", lang=lang)
        if slug_tail and m_slug and m_slug in slug_tail:
            return detail_from_tmdb(m_data, "movie", lang=lang)

        m_pop = float(m_data.get("popularity") or 0.0)
        t_pop = float(t_data.get("popularity") or 0.0)
        if t_pop > m_pop:
            return detail_from_tmdb(t_data, "tv", lang=lang)
        return detail_from_tmdb(m_data, "movie", lang=lang)

    try:
        return cached(f"title:v2:{lang}:{content_id}", load, ttl=86400)
    except HTTPException:
        raise
    except Exception:
        log.exception("title %r failed", content_id)
        raise HTTPException(status_code=404, detail="Title not found")


_PERSON_CREW_JOBS = frozenset(
    {"Director", "Creator", "Writer", "Screenplay", "Producer", "Executive Producer"}
)


@app.get("/person/{person_id}", dependencies=[Depends(limit_requests("person_detail", 90, 60.0))])
def person_detail(
    person_id: int = FastAPIPath(..., ge=1, le=2_147_483_647),
    lang: str = Query("it", pattern="^(it|en)$"),
):
    """Fetch actor/director profile, localized biography (EN fallback), and deduplicated filmography."""
    tmdb_lang = _tmdb_language(lang)

    def load():
        data = tmdb_get(
            f"/person/{person_id}",
            {"append_to_response": "combined_credits", "language": tmdb_lang},
        )
        biography = str(data.get("biography") or "").strip()
        if lang == "it" and not biography:
            try:
                en_data = tmdb_get(f"/person/{person_id}", {"language": "en-US"})
                biography = str(en_data.get("biography") or "").strip()
            except Exception:
                pass

        combined = data.get("combined_credits") or {}
        by_key: Dict[Tuple[str, int], Dict[str, Any]] = {}

        def _ensure_entry(raw: Dict[str, Any], r_type: str, rid: int) -> Dict[str, Any]:
            key = (r_type, rid)
            existing = by_key.get(key)
            if existing is not None:
                return existing
            summary = summary_from_tmdb(raw, default_type=r_type, lang=lang)
            entry = {
                **summary,
                "character": "",
                "job": "",
                "departments": [],
                "popularity": float(raw.get("popularity") or 0.0),
            }
            by_key[key] = entry
            return entry

        for raw in combined.get("cast") or []:
            if not isinstance(raw, dict) or not raw.get("poster_path"):
                continue
            r_type = raw.get("media_type")
            if r_type not in ("movie", "tv"):
                continue
            rid = int(raw.get("id") or 0)
            if not rid:
                continue
            entry = _ensure_entry(raw, r_type, rid)
            if "acting" not in entry["departments"]:
                entry["departments"].append("acting")
            char = str(raw.get("character") or "").strip()
            if char and not entry["character"]:
                entry["character"] = char

        for raw in combined.get("crew") or []:
            if not isinstance(raw, dict) or not raw.get("poster_path"):
                continue
            r_type = raw.get("media_type")
            if r_type not in ("movie", "tv"):
                continue
            rid = int(raw.get("id") or 0)
            if not rid:
                continue
            job = str(raw.get("job") or "").strip()
            dept = str(raw.get("department") or "").strip()
            if job not in _PERSON_CREW_JOBS and dept != "Directing":
                continue
            entry = _ensure_entry(raw, r_type, rid)
            mapped_dept = "directing" if (job == "Director" or dept == "Directing") else "crew"
            if mapped_dept not in entry["departments"]:
                entry["departments"].append(mapped_dept)
            if job and (not entry["job"] or job == "Director"):
                entry["job"] = job

        credits_list = sorted(
            by_key.values(),
            key=lambda item: (-float(item["popularity"]), -int(item["year"] or 0)),
        )[:60]

        profile_path = data.get("profile_path")
        return {
            "id": int(data.get("id") or person_id),
            "name": str(data.get("name") or ""),
            "biography": biography,
            "birthday": data.get("birthday") or None,
            "deathday": data.get("deathday") or None,
            "placeOfBirth": data.get("place_of_birth") or None,
            "knownForDepartment": str(data.get("known_for_department") or ""),
            "profileUrl": f"https://image.tmdb.org/t/p/w500{profile_path}" if profile_path else "",
            "credits": credits_list,
        }

    try:
        return cached(f"person:{lang}:{person_id}", load, ttl=86400)
    except HTTPException:
        raise
    except Exception:
        log.exception("person %d failed", person_id)
        raise HTTPException(status_code=404, detail="Person not found")


def _parse_iso_date(raw: Any) -> Optional[date]:
    if not raw or not isinstance(raw, str):
        return None
    try:
        return date.fromisoformat(raw.strip()[:10])
    except ValueError:
        return None


@app.get("/upcoming", dependencies=[Depends(limit_requests("upcoming", 30, 60.0))])
def upcoming_releases(
    lang: str = Query("it", pattern="^(it|en)$"),
    account: Dict[str, Any] = Depends(current_account),
) -> List[Dict[str, Any]]:
    """Return upcoming episodes and movie releases for the signed-in account's saved/recent titles."""
    if not TMDB_API_KEY:
        return []
    tmdb_lang = _tmdb_language(lang)

    with connect() as conn:
        lib_rows = conn.execute(
            "SELECT slug, snapshot FROM library_items WHERE account_id = ? ORDER BY added_at DESC LIMIT 40",
            (account["id"],),
        ).fetchall()
        hist_rows = conn.execute(
            """
            SELECT slug, snapshot, MAX(watched_at) AS last_watched
            FROM watch_history
            WHERE account_id = ?
            GROUP BY slug
            ORDER BY last_watched DESC
            LIMIT 30
            """,
            (account["id"],),
        ).fetchall()

    seen: Set[Tuple[str, int]] = set()
    tv_candidates: List[Tuple[str, int, str]] = []
    movie_candidates: List[Tuple[str, int, str]] = []

    for row in (*lib_rows, *hist_rows):
        slug = str(row["slug"])
        if slug.startswith("anime-"):
            continue
        snap = parse_snapshot(row["snapshot"])
        match = re.match(r"^(\d+)(?:-(movie|tv))?", slug)
        raw_id = snap.get("id")
        tmdb_id = int(raw_id) if isinstance(raw_id, (int, float)) and not isinstance(raw_id, bool) and int(raw_id) > 0 else (int(match.group(1)) if match else 0)
        if not tmdb_id:
            continue
        m_type = snap.get("type")
        if m_type not in ("movie", "tv"):
            m_type = match.group(2) if match and match.group(2) in ("movie", "tv") else "tv"
        key = (m_type, tmdb_id)
        if key in seen:
            continue
        seen.add(key)
        if m_type == "tv":
            tv_candidates.append((m_type, tmdb_id, slug))
        else:
            movie_candidates.append((m_type, tmdb_id, slug))

    candidates = (tv_candidates + movie_candidates)[:24]
    if not candidates:
        return []

    def _fetch_meta(cand: Tuple[str, int, str]) -> Tuple[Tuple[str, int, str], Optional[Dict[str, Any]]]:
        m_type, tmdb_id, _ = cand
        try:
            meta = cached(
                f"upcoming_meta:{lang}:{m_type}:{tmdb_id}",
                lambda: tmdb_get(f"/{m_type}/{tmdb_id}", {"language": tmdb_lang}),
                ttl=21600,
            )
            return cand, meta
        except Exception as exc:
            log.debug("upcoming meta fetch failed for %s %d: %s", m_type, tmdb_id, exc)
            return cand, None

    today = datetime.now(timezone.utc).date()
    results: List[Dict[str, Any]] = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
        for (m_type, tmdb_id, cand_slug), meta in executor.map(_fetch_meta, candidates):
            if not isinstance(meta, dict):
                continue
            title_name = str(meta.get("name") or meta.get("title") or "").strip()
            poster_path = meta.get("poster_path")
            backdrop_path = meta.get("backdrop_path")
            poster_url = f"https://image.tmdb.org/t/p/w500{poster_path}" if poster_path else ""
            backdrop_url = (
                f"https://image.tmdb.org/t/p/w780{backdrop_path}" if backdrop_path else poster_url
            )
            slug = (
                f"{tmdb_id}-{m_type}-{_slugify(title_name)}" if title_name else cand_slug
            )
            if m_type == "tv":
                nxt = meta.get("next_episode_to_air")
                if not isinstance(nxt, dict):
                    continue
                air_str = str(nxt.get("air_date") or "").strip()
                air_date = _parse_iso_date(air_str)
                if air_date is None or air_date < today:
                    continue
                results.append(
                    {
                        "id": tmdb_id,
                        "slug": slug,
                        "name": title_name,
                        "type": "tv",
                        "posterUrl": poster_url,
                        "backdropUrl": backdrop_url,
                        "airDate": air_date.isoformat(),
                        "daysUntil": (air_date - today).days,
                        "season": int(nxt.get("season_number") or 0),
                        "episode": int(nxt.get("episode_number") or 0),
                        "episodeName": str(nxt.get("name") or ""),
                        "status": str(meta.get("status") or ""),
                    }
                )
            else:
                rel_str = str(meta.get("release_date") or "").strip()
                rel_date = _parse_iso_date(rel_str)
                if rel_date is None or rel_date < today:
                    continue
                results.append(
                    {
                        "id": tmdb_id,
                        "slug": slug,
                        "name": title_name,
                        "type": "movie",
                        "posterUrl": poster_url,
                        "backdropUrl": backdrop_url,
                        "airDate": rel_date.isoformat(),
                        "daysUntil": (rel_date - today).days,
                        "season": 0,
                        "episode": 0,
                        "episodeName": "",
                        "status": str(meta.get("status") or ""),
                    }
                )

    results.sort(key=lambda item: (item["daysUntil"], item["name"].lower()))
    return results


@app.get("/stats")
def stats():
    """Catalogue overview stats."""
    def build():
        movies = len(_vixsrc_movies) if _vixsrc_movies else 13974
        series = len(_vixsrc_tv) if _vixsrc_tv else 4931
        return {
            "totalTitles": movies + series,
            "movies": movies,
            "series": series,
            "averageScore": 7.4,
            "genreBreakdown": [
                {"genre": "Azione", "count": 2850},
                {"genre": "Commedia", "count": 2420},
                {"genre": "Dramma", "count": 2310},
                {"genre": "Fantascienza", "count": 1820},
                {"genre": "Horror", "count": 1450},
            ],
            "weeklyViews": [
                {"day": day, "views": (idx + 1) * 320 + 450}
                for idx, day in enumerate(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])
            ],
        }

    try:
        return cached("stats", build, ttl=3600)
    except Exception:
        log.exception("stats failed")
        raise HTTPException(status_code=502, detail="stats failed")
