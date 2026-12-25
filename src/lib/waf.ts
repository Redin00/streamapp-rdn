/**
 * Edge / SSR Web Application Firewall (WAF) for TanStack Start + Nitro.
 *
 * Pure Web-standard implementation (works on Node.js and Cloudflare Workers).
 * Protects against:
 * - Automated vulnerability scanners & exploit path reconnaissance
 * - HTTP method tampering & HTTP request smuggling (CL + TE)
 * - SQL Injection, XSS, Path Traversal / LFI, Command Injection / SSTI / JNDI
 * - Oversized payloads & URI floods
 * - Brute-force / DoS via sliding-window per-IP rate limiting and progressive IP auto-ban
 */

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

const RECON_PATH_RE =
  /(?:^|\/)(\.(?:env(?:\.[a-z0-9_-]+)?|git(?:\/.*)?|svn(?:\/.*)?|hg(?:\/.*)?|htaccess|htpasswd|ds_store|aws(?:\/.*)?)|wp-(?:admin|login(?:\.php)?|content|includes)(?:\/.*)?|xmlrpc\.php|phpmyadmin(?:\/.*)?|pma(?:\/.*)?|adminer(?:\.php)?|cgi-bin(?:\/.*)?|actuator(?:\/.*)?|server-status|debug\/pprof(?:\/.*)?|vendor\/phpunit(?:\/.*)?)$|\.(?:php|asp|aspx|jsp|bak|sql|tar\.gz|zip)$/i;

const BAD_BOT_UA_RE =
  /\b(?:sqlmap|nikto|acunetix|nessus|nmap|masscan|zgrab|dirbuster|gobuster|ffuf|wfuzz|nuclei|hydra|havij|metasploit|wpscan|burpsuite|commix)\b/i;

const TRAVERSAL_RE =
  /(?:\.\.[/\\]|%2e%2e[/\\]|\/etc\/(?:passwd|shadow|hosts)|\/proc\/self|win\.ini|boot\.ini)/i;

const SQLI_RE =
  /(?:\bunion\s+(?:all\s+)?select\b|['"]\s*(?:or|and)\s+['"]?\d+['"]?\s*=\s*['"]?\d+|['"]\s*(?:or|and)\s+true\b|;\s*(?:drop|truncate|alter|delete|insert|update|exec|execute|create)\s+(?:table|database|into|from|user)\b|\b(?:sleep|benchmark|pg_sleep)\s*\(\s*\d|\bwaitfor\s+delay\b|\bload_file\s*\(|\binto\s+(?:outfile|dumpfile)\b|\binformation_schema\b|\bsqlite_master\b)/i;

const XSS_RE =
  /(?:<\s*script\b|<\/\s*script\s*>|\bjavascript\s*:|\bvbscript\s*:|data\s*:\s*text\/html|\bon(?:abort|afterprint|animation(?:end|iteration|start)|auxclick|before(?:input|print|unload)|blur|canplay|change|click|contextmenu|copy|cut|dblclick|drag(?:end|enter|leave|over|start)?|drop|ended|error|focus(?:in|out)?|formdata|hashchange|input|invalid|key(?:down|press|up)|load(?:eddata|edmetadata|start)?|message|mouse(?:down|enter|leave|move|out|over|up)|page(?:hide|show)|paste|play|pointer(?:down|enter|leave|move|out|over|up)|popstate|progress|ratechange|reset|resize|scroll|search|select|submit|toggle|touch(?:cancel|end|move|start)|transitionend|unload|wheel)\s*=|<\s*(?:iframe|object|embed|svg|math|base|meta)\b[^>]*[=\s/])/i;

const CMDI_SSTI_RE =
  /(?:\$\{jndi\s*:|\{\{\s*[\d\s*+\-/]+\s*\}\}|(?:;|\|\||&&)\s*(?:cat|ls|id|whoami|uname|wget|curl|nc|bash|sh|python|perl|php)\s+|`[^`]{1,80}`|\$\([^)]{1,80}\)|\b(?:php|file|gopher|dict|expect):\/\/)/i;

const VALID_BASE64_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]{16,}$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const IPV6_RE = /^[0-9a-f:]{2,45}$/i;
const MAX_TRACKED_KEYS = 10_000;

const STATIC_ASSET_PREFIXES = ["/assets/", "/favicon.ico", "/robots.txt"];

const rateHits = new Map<string, number[]>();
const strikeLog = new Map<string, number[]>();
const bannedIps = new Map<string, number>();
let lastCleanupMs = 0;

interface NodeLikeRequest {
  ip?: string | undefined;
  runtime?: {
    node?: {
      req?: {
        socket?: {
          remoteAddress?: string | undefined;
        };
      };
    };
  };
}

function readEnv(key: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  return process.env[key];
}

function readIntEnv(key: string, fallback: number, min = 1): number {
  const raw = readEnv(key);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function isWafEnabled(): boolean {
  const val = (readEnv("WAF_ENABLED") ?? "true").trim().toLowerCase();
  return val !== "0" && val !== "false" && val !== "no" && val !== "off";
}

function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let val = raw.trim();
  if (!val || val.length > 64) return null;
  if (val.toLowerCase().startsWith("::ffff:")) {
    val = val.slice(7);
  }
  if (IPV4_RE.test(val)) return val;
  if (val.includes(":") && IPV6_RE.test(val)) return val.toLowerCase();
  return null;
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (IPV4_RE.test(ip)) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (lower === "::1" || lower === "::") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80")) return true;
  return false;
}

function pickXffIp(xff: string): string | null {
  const valid: string[] = [];
  for (const part of xff.split(",")) {
    const norm = normalizeIp(part);
    if (norm) valid.push(norm);
  }
  if (valid.length === 0) return null;
  for (let i = valid.length - 1; i >= 0; i--) {
    const candidate = valid[i];
    if (candidate && !isPrivateOrLoopbackIp(candidate)) {
      return candidate;
    }
  }
  return valid[valid.length - 1] ?? null;
}

function getSocketIp(request: Request): string | null {
  const nodeReq = request as unknown as NodeLikeRequest;
  const remoteAddress = nodeReq.runtime?.node?.req?.socket?.remoteAddress;
  return normalizeIp(remoteAddress) ?? normalizeIp(nodeReq.ip);
}

/**
 * Resolve the client IP safely.
 * Forwarded headers (CF-Connecting-IP, X-Real-IP, X-Forwarded-For) are honored
 * ONLY when WAF_TRUST_PROXY=1 or SC_TRUST_PROXY=1.
 */
export function getClientIp(request: Request): string {
  const trustProxy = readEnv("WAF_TRUST_PROXY") === "1" || readEnv("SC_TRUST_PROXY") === "1";
  if (trustProxy) {
    const cfIp = normalizeIp(request.headers.get("cf-connecting-ip"));
    if (cfIp) return cfIp;
    const xri = normalizeIp(request.headers.get("x-real-ip"));
    if (xri) return xri;
    const xff = request.headers.get("x-forwarded-for");
    if (xff) {
      const picked = pickXffIp(xff);
      if (picked) return picked;
    }
  }
  return getSocketIp(request) ?? "unknown";
}

function stripValidBase64ImageFields(bodyText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return bodyText;
  }

  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") {
      return VALID_BASE64_IMAGE_DATA_URL_RE.test(value) ? "[image-data]" : value;
    }
    if (Array.isArray(value)) {
      return value.map(scrub);
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = scrub(v);
      }
      return out;
    }
    return value;
  };

  return JSON.stringify(scrub(parsed));
}

function isAuthReferer(request: Request): boolean {
  const referer = request.headers.get("referer");
  if (!referer) return false;
  try {
    const refPath = new URL(referer).pathname;
    return refPath === "/login" || refPath === "/register";
  } catch {
    return false;
  }
}

function decodeMulti(value: string, passes = 2, plusAsSpace = false): string {
  let current = plusAsSpace ? value.replace(/\+/g, " ") : value;
  for (let i = 0; i < passes; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = plusAsSpace ? next.replace(/\+/g, " ") : next;
    } catch {
      break;
    }
  }
  return current;
}

function inspectText(text: string, plusAsSpace = false): string | null {
  if (!text) return null;
  const candidates = plusAsSpace
    ? [text, decodeMulti(text, 2, false), decodeMulti(text, 2, true)]
    : [text, decodeMulti(text, 2, false)];
  for (const candidate of candidates) {
    if (candidate.includes("\0") || TRAVERSAL_RE.test(candidate)) return "path-traversal";
    if (SQLI_RE.test(candidate)) return "sqli";
    if (XSS_RE.test(candidate)) return "xss";
    if (CMDI_SSTI_RE.test(candidate)) return "cmdi-ssti";
  }
  return null;
}

function evictOldestMapKeys<V>(
  map: Map<string, V>,
  maxKeys: number,
  sortScore: (val: V) => number,
): void {
  if (map.size < maxKeys) return;
  const dropCount = Math.max(1, Math.floor(map.size / 5));
  const entries = [...map.entries()].sort((a, b) => sortScore(a[1]) - sortScore(b[1]));
  for (let i = 0; i < dropCount; i++) {
    const entry = entries[i];
    if (entry) map.delete(entry[0]);
  }
}

function cleanupMaps(nowMs: number, force = false): void {
  if (!force && nowMs - lastCleanupMs < 60_000) return;
  lastCleanupMs = nowMs;

  for (const [ip, until] of bannedIps.entries()) {
    if (until <= nowMs) bannedIps.delete(ip);
  }
  const strikeCutoff = nowMs - 300_000;
  for (const [ip, times] of strikeLog.entries()) {
    const fresh = times.filter((t) => t > strikeCutoff);
    if (fresh.length === 0) strikeLog.delete(ip);
    else strikeLog.set(ip, fresh);
  }
  const rateCutoff = nowMs - 300_000;
  for (const [bucket, times] of rateHits.entries()) {
    const fresh = times.filter((t) => t > rateCutoff);
    if (fresh.length === 0) rateHits.delete(bucket);
    else rateHits.set(bucket, fresh);
  }
}

function recordStrike(clientIp: string, rule: string, pathname: string, nowMs: number): void {
  if (clientIp === "unknown") {
    console.warn(`[WAF] blocked request IP=unknown rule=${rule} path=${pathname}`);
    return;
  }
  const threshold = readIntEnv("WAF_BAN_THRESHOLD", 5);
  const banDurationSec = readIntEnv("WAF_BAN_DURATION_SEC", 900);
  const cutoff = nowMs - 300_000;
  const maxKeys = readIntEnv("WAF_MAX_TRACKED_KEYS", MAX_TRACKED_KEYS);
  if (strikeLog.size >= maxKeys || bannedIps.size >= maxKeys) {
    cleanupMaps(nowMs, true);
  }
  const existing = (strikeLog.get(clientIp) ?? []).filter((t) => t > cutoff);
  existing.push(nowMs);

  if (existing.length >= threshold) {
    if (!bannedIps.has(clientIp)) {
      evictOldestMapKeys(bannedIps, maxKeys, (until) => until);
    }
    bannedIps.set(clientIp, nowMs + banDurationSec * 1000);
    strikeLog.delete(clientIp);
    console.warn(
      `[WAF] auto-banned IP=${clientIp} duration=${banDurationSec}s rule=${rule} path=${pathname}`,
    );
  } else {
    if (!strikeLog.has(clientIp)) {
      evictOldestMapKeys(strikeLog, maxKeys, (times) => times[times.length - 1] ?? 0);
    }
    strikeLog.set(clientIp, existing);
    console.warn(`[WAF] blocked IP=${clientIp} rule=${rule} path=${pathname}`);
  }
}

function checkRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowSec: number,
  nowMs: number,
): number | null {
  const maxKeys = readIntEnv("WAF_MAX_TRACKED_KEYS", MAX_TRACKED_KEYS);
  if (!rateHits.has(bucketKey) && rateHits.size >= maxKeys) {
    cleanupMaps(nowMs, true);
    evictOldestMapKeys(rateHits, maxKeys, (times) => times[times.length - 1] ?? 0);
  }
  const cutoff = nowMs - windowSec * 1000;
  const arr = (rateHits.get(bucketKey) ?? []).filter((t) => t > cutoff);
  if (arr.length >= maxRequests) {
    const oldest = arr[0] ?? nowMs;
    rateHits.set(bucketKey, arr);
    return Math.max(1, Math.ceil((oldest + windowSec * 1000 - nowMs) / 1000));
  }
  arr.push(nowMs);
  rateHits.set(bucketKey, arr);
  return null;
}

function blockResponse(
  status: number,
  message: string,
  rule: string,
  retryAfter?: number,
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "x-waf-block": rule,
    "cache-control": "no-store",
  };
  if (retryAfter !== undefined) {
    headers["retry-after"] = String(retryAfter);
  }
  return new Response(JSON.stringify({ error: message, rule }), { status, headers });
}

function isStaticAsset(pathname: string): boolean {
  return STATIC_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function resetWafState(): void {
  rateHits.clear();
  strikeLog.clear();
  bannedIps.clear();
  lastCleanupMs = 0;
}

/**
 * Inspect an incoming Request with the Edge WAF.
 * Returns a blocking Response if a rule triggers, or `null` if allowed.
 */
export async function inspectRequestWithWaf(request: Request): Promise<Response | null> {
  if (!isWafEnabled()) return null;

  const nowMs = Date.now();
  cleanupMaps(nowMs);

  const clientIp = getClientIp(request);
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  // 1. Check active IP ban
  const banUntil = bannedIps.get(clientIp);
  if (banUntil !== undefined) {
    if (banUntil > nowMs) {
      const retryAfter = Math.max(1, Math.ceil((banUntil - nowMs) / 1000));
      return blockResponse(403, "Access temporarily blocked by WAF", "ip-banned", retryAfter);
    }
    bannedIps.delete(clientIp);
  }

  // 2. Method allowlist
  if (!ALLOWED_METHODS.has(method)) {
    recordStrike(clientIp, "invalid-method", pathname, nowMs);
    return blockResponse(405, "Method not allowed", "invalid-method");
  }

  // 3. HTTP Request Smuggling guard
  if (request.headers.has("content-length") && request.headers.has("transfer-encoding")) {
    recordStrike(clientIp, "request-smuggling", pathname, nowMs);
    return blockResponse(400, "Malformed request headers", "request-smuggling");
  }

  // 4. URL length limit
  const maxUrlLength = readIntEnv("WAF_MAX_URL_LENGTH", 2048);
  if (pathname.length + url.search.length > maxUrlLength) {
    recordStrike(clientIp, "uri-too-long", pathname, nowMs);
    return blockResponse(414, "Request URI too long", "uri-too-long");
  }

  // 5. Scanner User-Agent detection
  const ua = request.headers.get("user-agent") ?? "";
  if (ua && BAD_BOT_UA_RE.test(ua)) {
    recordStrike(clientIp, "bad-user-agent", pathname, nowMs);
    return blockResponse(403, "Request blocked by WAF", "bad-user-agent");
  }

  // 6. Recon / exploit path blocking
  const decodedPath = decodeMulti(pathname, 2);
  if (!isStaticAsset(pathname) && RECON_PATH_RE.test(decodedPath)) {
    recordStrike(clientIp, "recon-path", pathname, nowMs);
    return blockResponse(403, "Request blocked by WAF", "recon-path");
  }

  // 7. Rate limiting (exempt static assets and unidentifiable synthetic requests)
  if (!isStaticAsset(pathname) && clientIp !== "unknown") {
    const windowSec = readIntEnv("WAF_RATE_LIMIT_WINDOW_SEC", 60);
    const globalMax = readIntEnv("WAF_RATE_LIMIT_MAX", 300);
    const globalRetry = checkRateLimit(`global:${clientIp}`, globalMax, windowSec, nowMs);
    if (globalRetry !== null) {
      return blockResponse(429, "Too many requests", "rate-limit", globalRetry);
    }

    const isAuthAttempt =
      method === "POST" &&
      (pathname === "/login" ||
        pathname === "/register" ||
        (pathname.startsWith("/_server") && isAuthReferer(request)));
    if (isAuthAttempt) {
      const authMax = readIntEnv("WAF_AUTH_RATE_LIMIT_MAX", 25);
      const authRetry = checkRateLimit(`auth:${clientIp}`, authMax, windowSec, nowMs);
      if (authRetry !== null) {
        return blockResponse(429, "Too many authentication requests", "auth-rate-limit", authRetry);
      }
    }
  }

  // 8. Signature inspection on URL, query string, UA, and Referer
  if (method !== "OPTIONS" && !isStaticAsset(pathname)) {
    const referer = request.headers.get("referer") ?? "";
    for (const [field, plusAsSpace] of [
      [pathname, false],
      [url.search, true],
      [ua, false],
      [referer, false],
    ] as const) {
      const rule = inspectText(field, plusAsSpace);
      if (rule) {
        recordStrike(clientIp, rule, pathname, nowMs);
        return blockResponse(403, "Request blocked by WAF", rule);
      }
    }
  }

  // 9. Body size enforcement and payload inspection on mutating requests
  if (method === "POST" || method === "PUT" || method === "PATCH") {
    const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
    const isMultipart = contentType.includes("multipart/form-data");
    const isServerFn = pathname.startsWith("/_server");
    const baseLimit = readIntEnv("WAF_MAX_BODY_BYTES", 262_144);
    const maxBodyBytes =
      isMultipart || isServerFn ? Math.max(baseLimit, 5 * 1024 * 1024) : baseLimit;

    const clHeader = request.headers.get("content-length");
    if (clHeader !== null) {
      const clVal = Number.parseInt(clHeader.trim(), 10);
      if (!Number.isFinite(clVal) || clVal < 0) {
        recordStrike(clientIp, "invalid-content-length", pathname, nowMs);
        return blockResponse(400, "Invalid Content-Length", "invalid-content-length");
      }
      if (clVal > maxBodyBytes) {
        return blockResponse(413, "Request payload too large", "payload-too-large");
      }
    }

    if (
      !isMultipart &&
      (!contentType ||
        contentType.includes("json") ||
        contentType.includes("text/") ||
        contentType.includes("x-www-form-urlencoded"))
    ) {
      try {
        const bodyText = await request.clone().text();
        if (bodyText.length > maxBodyBytes) {
          return blockResponse(413, "Request payload too large", "payload-too-large");
        }
        // Only redact strictly valid base64 PNG/JPEG JSON field values on server functions
        // so unrelated fields or malformed payloads are ALWAYS inspected by WAF signatures.
        const textToInspect =
          isServerFn && bodyText.includes("data:image/")
            ? stripValidBase64ImageFields(bodyText)
            : bodyText;
        if (textToInspect) {
          const bodyRule = inspectText(
            textToInspect,
            contentType.includes("x-www-form-urlencoded"),
          );
          if (bodyRule) {
            recordStrike(clientIp, bodyRule, pathname, nowMs);
            return blockResponse(403, "Request blocked by WAF", bodyRule);
          }
        }
      } catch {
        // Ignore unreadable/empty cloned body
      }
    }
  }

  return null;
}
