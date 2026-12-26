# 📺 StreamApp - Rdn

[English](./README.md)

Dashboard web per cercare film, serie TV, anime e cartoni, consultare catalogo, valutazioni, stagioni, episodi, cast e trailer. Combina **TMDB** per i metadati con **[BingeAPI](https://bingeapi.com)** (ad-free) e **Vixsrc** per la riproduzione.

## Architettura

- **Metadati**: [TMDB](https://www.themoviedb.org/) localizzati in IT/EN (titoli, trame, poster/sfondi HD, saghe/collezioni, titoli consigliati, pagine attore/regista cliccabili su `/person/<id>`, trailer YouTube, stagioni ed episodi).
- **Streaming**:
  - **[BingeAPI](https://bingeapi.com)** *(default per l'inglese)* — senza pubblicità (ad-free) e il miglior provider per film, serie TV, anime e cartoni, con sottotitoli personalizzabili, supporto OpenSubtitles, fallback su più server e sync `postMessage` bidirezionale.
  - **[Vixsrc](https://vixsrc.to/)** *(default per l'italiano)* — riproduzione iframe/HLS per contenuti doppiati in italiano; include pubblicità nel player, quindi si consiglia **uBlock Origin** quando lo si utilizza.
  - **Audio ITA su BingeAPI** *(sperimentale, non garantito)* — opzione mini-player che abbina il video HD/4K di BingeAPI (in muto) a un mini-iframe Vixsrc comprimibile per l'audio italiano, con sync agganciato al clock di Vixsrc e offset regolabile salvato per titolo (default `0.5s`).
  Entrambi i provider sono selezionabili dal player e configurabili da `/admin` o `.env`.
- **Funzionalità**: Profili multipli, *Continua a guardare* in Home, tracking episodi/stagioni visti e overlay *Prossimo episodio* anche in solo, liste personalizzate, calendario prossime uscite, statistiche profilo e cronologia filtrabile (SQLite), pannello `/admin` e stanze Watch Together in tempo reale.

## Avvio Rapido

Servono **Node.js**, **npm** e **Python 3.10+** (su Linux assicurati di avere `python3-venv` e `python3-pip`).

```sh
git clone https://github.com/Redin00/streamapp-rdn
cd streamapp-rdn/
cp .env.example .env
npm i
```

- **Sviluppo**: `npm run dev` (avvia servizio Python + Vite dev server).
- **Docker**:
  ```sh
  docker compose up -d --build   # compila e avvia web (:3000) + api (:8000) con volumi persistenti
  docker compose down            # ferma i container (dati e upload restano nei volumi Docker)
  ```
- **Produzione (Build ed Esecuzione)**:
  ```sh
  npm run build   # compila il bundle Nitro node-server in .output/
  npm start       # avvia Uvicorn + server Node.js compilato (PORT=3000)
  ```
  Usa `npm run start:build` per ricompilare e avviare in un solo comando, oppure `npm run build:cloudflare` per Cloudflare Workers.

> [!IMPORTANT]
> Credenziali admin iniziali: **`Admin`** / **`admin123`** (modificabili da `/admin` o tramite `SC_ADMIN_PASSWORD` in `.env`). È inclusa una chiave TMDB predefinita, ma per deploy pubblici è consigliabile usare la propria `TMDB_API_KEY` gratuita.

## Sicurezza e WAF a Due Livelli

Il progetto integra protezioni applicative e un **WAF a due livelli** su **Edge SSR** (`src/lib/waf.ts`) e **backend FastAPI** (`python-service/security.py`):

- **Filtro Anti-Injection & Exploit**: Analizza path, query decodificate, header e body contro **SQLi**, **XSS**, **Path Traversal / LFI**, **Command Injection / SSTI / JNDI**, scanner (`sqlmap`, `nikto`, `nuclei`, ecc.), percorsi di recon (`/.env`, `/.git`, `/wp-login.php`, ecc.) e HTTP request smuggling.
- **Rate Limiting & Auto-Ban**: Limiti per IP con memoria limitata su rotte globali, auth, scritture libreria, streaming e Watch Party con estrazione IP anti-spoofing; dopo `5` violazioni WAF in 5 minuti scatta il ban temporaneo (`403` + `Retry-After`).
- **Hardening**: Password PBKDF2-HMAC-SHA256 con check a tempo costante, cookie `httpOnly` `SameSite=Lax`, protezione CSRF, ticket WebSocket HMAC + verifica `Origin` (CSWSH), protezione SSRF DNS-aware e su redirect hop-by-hop, sanitizzazione immagini con Pillow (rimozione EXIF) e header di sicurezza (`CSP`, `X-Frame-Options`, `X-Content-Type-Options`, `COOP`, `HSTS` su HTTPS).

## Configurazione (`.env`)

Tutte le opzioni sono documentate in [`.env.example`](./.env.example). Variabili principali:

| Variabile | Default | Descrizione |
| --- | --- | --- |
| `PORT` / `SC_PORT` | `3000` / `8000` | Porte del server web di produzione e del servizio Python |
| `TMDB_API_KEY` | chiave integrata | Chiave API TMDB personale (consigliata in produzione) |
| `SC_BINGEAPI_DOMAIN` / `SC_VIXSRC_DOMAIN` | `bingeapi.st` / `vixsrc.to` | Host di riproduzione iniziali (sovrascritti se modificati da `/admin`) |
| `SC_ADMIN_NAME` / `SC_ADMIN_PASSWORD` | `Admin` / `admin123` | Credenziali del primo profilo amministratore |
| `SC_CORS_ORIGINS` | `*` | Origini consentite per CORS e WebSocket (restringere in produzione) |
| `SC_WS_SECRET` | casuale | Segreto HMAC persistente per i ticket WebSocket Watch Together |
| `SC_TRUST_PROXY` / `WAF_TRUST_PROXY` | `0` | Imposta `1` dietro reverse proxy per leggere `X-Forwarded-For` |
| `WAF_ENABLED` / `SC_WAF_ENABLED` | `true` / `1` | Abilita/disabilita Edge WAF e Backend WAF |
| `SC_BASE_URL` | vuoto | URL pubblico del backend per i link alle immagini profilo (es. `https://api.example.com`) |

## Account, Riproduzione e Watch Together

- **Account**: Selettore profili su `/login`, registrazione pubblica membri, blocco dopo 5 tentativi errati (`SC_LOCKOUT_MINUTES`) e `/library` con preferiti, liste personalizzate, calendario prossime uscite, statistiche profilo e cronologia filtrabile (salvati in SQLite su `SC_DB_PATH`).
- **Riproduzione**: `/watch/<id>` (con `?s=<season>&e=<episode>` per le serie) supporta switch BingeAPI/Vixsrc, riprendi visione, marcatura automatica episodi visti, prompt *Prossimo episodio* anche in solo e l'opzione **Audio ITA (Sperim.)** con mini-player Vixsrc su BingeAPI.
- **Watch Together**: Crea o entra in una stanza da `/watch/<id>` tramite codice o link d'invito per riproduzione sincronizzata e chat dal vivo.
