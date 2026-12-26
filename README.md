# 📺 StreamApp - Rdn

[Italiano](./README.it.md)

Web dashboard for browsing movies, TV series, anime, and cartoons — catalogue, ratings, seasons, episodes, cast, and trailers — powered by **TMDB** for metadata, **[BingeAPI](https://bingeapi.com)** (ad-free) and **Vixsrc** for playback.

## Architecture

- **Metadata**: [TMDB](https://www.themoviedb.org/) localized in IT/EN (titles, synopses, HD posters/backdrops, collections/sagas, recommendations, clickable cast & director pages at `/person/<id>`, YouTube trailers, seasons/episodes).
- **Streaming**:
  - **[BingeAPI](https://bingeapi.com)** *(default for English)* — ad-free and the best provider for movies, TV series, anime, and cartoons, featuring customizable subtitles, OpenSubtitles support, multi-server fallback, and bidirectional `postMessage` sync.
  - **[Vixsrc](https://vixsrc.to/)** *(default for Italian)* — iframe/HLS playback for Italian-dubbed content; includes ads in the player, so **uBlock Origin** is recommended when using it.
  - **Experimental ITA Audio on BingeAPI** *(experimental, not guaranteed)* — optional mini-player overlay that pairs muted BingeAPI HD/4K video with a collapsible Vixsrc Italian audio iframe, Vixsrc clock-master alignment, and per-title adjustable offset (default `0.5s`).
  Both providers are selectable in the player and configurable from `/admin` or `.env`.
- **Features**: Multi-user profiles, Continue Watching on Home, watched episode/season tracking & solo Next Episode prompt, custom lists, upcoming releases calendar, per-profile viewing stats & filterable history (SQLite), `/admin` panel, and real-time Watch Together rooms.

## Quick Start

Requires **Node.js**, **npm**, and **Python 3.10+** (`python3-venv` and `python3-pip` on Linux).

```sh
git clone https://github.com/Redin00/streamapp-rdn
cd streamapp-rdn/
cp .env.example .env
npm i
```

- **Development**: `npm run dev` (starts FastAPI + Vite dev server).
- **Docker**:
  ```sh
  docker compose up -d --build   # builds & starts web (:3000) + api (:8000) with persistent volumes
  docker compose down            # stops containers (data & uploads remain in Docker volumes)
  ```
- **Production (Build & Run)**:
  ```sh
  npm run build   # builds Nitro node-server bundle into .output/
  npm start       # runs hardened Uvicorn + compiled Node.js server (PORT=3000)
  ```
  Use `npm run start:build` to rebuild and start in one command, or `npm run build:cloudflare` for Cloudflare Workers.

> [!IMPORTANT]
> Default admin login: **`Admin`** / **`admin123`** (change it in `/admin` or via `SC_ADMIN_PASSWORD` in `.env` before first startup). A built-in TMDB key is included, though setting your own free `TMDB_API_KEY` is recommended.

## Security & Two-Layer WAF

Protected at both the **Edge SSR layer** (`src/lib/waf.ts`) and **FastAPI ASGI backend** (`python-service/security.py`):

- **WAF Filtering**: Inspects paths, decoded query strings, headers, and bodies against **SQLi**, **XSS**, **Path Traversal / LFI**, **Command Injection / SSTI / JNDI**, scanner User-Agents (`sqlmap`, `nikto`, `nuclei`, etc.), recon probes (`/.env`, `/.git`, `/wp-login.php`, etc.), and HTTP request smuggling.
- **Rate Limiting & Auto-Ban**: Memory-bounded per-IP sliding-window limits across global, auth, library writes, streaming, and Watch Party routes with anti-spoofing socket/proxy IP resolution; repeat offenders (`5` strikes in 5 min) are temporarily banned (`403` + `Retry-After`).
- **Hardening**: PBKDF2-HMAC-SHA256 passwords with constant-time login checks, `httpOnly` `SameSite=Lax` cookies, CSRF protection, scoped HMAC WebSocket tickets + CSWSH `Origin` validation, DNS-aware SSRF & redirect hop checks, Pillow image re-encoding (EXIF stripping), and security headers (`CSP`, `X-Frame-Options`, `X-Content-Type-Options`, `COOP`, `HSTS` on HTTPS).

## Configuration (`.env`)

All options are documented in [`.env.example`](./.env.example). Most commonly tuned variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `SC_PORT` | `3000` / `8000` | Production web server and Python API ports |
| `TMDB_API_KEY` | built-in key | Personal TMDB API key (recommended for public deploys) |
| `SC_BINGEAPI_DOMAIN` / `SC_VIXSRC_DOMAIN` | `bingeapi.st` / `vixsrc.to` | Initial playback hosts (overridden once changed in `/admin`) |
| `SC_ADMIN_NAME` / `SC_ADMIN_PASSWORD` | `Admin` / `admin123` | Initial admin profile credentials |
| `SC_CORS_ORIGINS` | `*` | Allowed CORS & WebSocket origins (restrict in production) |
| `SC_WS_SECRET` | random per process | Persistent HMAC secret for Watch Together WebSocket tickets |
| `SC_TRUST_PROXY` / `WAF_TRUST_PROXY` | `0` | Set `1` behind a reverse proxy to trust `X-Forwarded-For` |
| `WAF_ENABLED` / `SC_WAF_ENABLED` | `true` / `1` | Toggle Edge WAF and Backend WAF |
| `SC_BASE_URL` | empty | Public API base URL for uploaded profile pictures (e.g. `https://api.example.com`) |

## Accounts, Playback & Watch Together

- **Accounts**: Profile picker at `/login`, public member registration, 5-attempt lockout (`SC_LOCKOUT_MINUTES`), and `/library` with saved titles, custom lists, upcoming releases calendar, profile stats, and searchable/filterable history (SQLite at `SC_DB_PATH`).
- **Playback**: `/watch/<id>` (with `?s=<season>&e=<episode>` for series) supports BingeAPI & Vixsrc switching, resume markers, auto-marked watched episodes, solo Next Episode overlay, and the optional **ITA Audio (Exp.)** Vixsrc mini-player overlay on BingeAPI.
- **Watch Together**: Create or join a room from `/watch/<id>` using a room code or invite link for synchronized play/pause/seek and live chat.
