import type { PlayerConfig, PlayerProviderConfig, PlayerProviderId, TitleType } from "./types";

export interface EmbedTarget {
  tmdbId: number;
  type: TitleType;
  season?: number | undefined;
  episode?: number | undefined;
  startAt?: number | undefined;
  /** When provided, appends provider-specific autoplay parameter to control playback on load */
  autoplay?: boolean | undefined;
  /** Audio/subtitle preferred language (e.g. 'it', 'en'). */
  lang?: string | undefined;
  /** Preferred embed provider. Defaults to the first enabled provider. */
  provider?: PlayerProviderId | undefined;
  /** When true, disables BingeAPI's built-in auto-next & episode selector so Watch Party stays in sync. */
  inParty?: boolean | undefined;
}

export type BingeApiCommand =
  | "play"
  | "pause"
  | "toggle"
  | "seek"
  | "volume"
  | "mute"
  | "unmute"
  | "fullscreen"
  | "exitfullscreen"
  | "serverchange";

const BINGE_SUB_LANG_MAP: Record<string, string> = {
  it: "ita",
  ita: "ita",
  en: "eng",
  eng: "eng",
  es: "spa",
  spa: "spa",
  fr: "fra",
  fra: "fra",
  de: "deu",
  deu: "deu",
  pt: "por",
  por: "por",
};

/** Maps a 2-letter or 3-letter locale code to BingeAPI's ISO 639-2 subtitle language code. */
export function toBingeSubLang(lang?: string): string | null {
  if (!lang) return null;
  const cleaned = lang.trim().toLowerCase().split("-")[0] ?? "";
  return BINGE_SUB_LANG_MAP[cleaned] ?? null;
}

/** Sends a typed command to an embedded BingeAPI iframe using strict targetOrigin. */
export function sendBingeCommand(
  iframe: HTMLIFrameElement | null,
  embedUrl: string | null,
  command: BingeApiCommand,
  value?: number | string,
): boolean {
  const win = iframe?.contentWindow;
  if (!win || !embedUrl) return false;
  let targetOrigin: string;
  try {
    targetOrigin = new URL(embedUrl).origin;
  } catch {
    return false;
  }
  const payload: {
    source: "bingeapi_player_command";
    command: BingeApiCommand;
    value?: number | string;
  } = {
    source: "bingeapi_player_command",
    command,
  };
  if (value !== undefined) {
    payload.value = value;
  }
  win.postMessage(payload, targetOrigin);
  return true;
}

/** Returns all enabled playback providers with a non-empty domain. */
export function getEnabledProviders(config: PlayerConfig): PlayerProviderConfig[] {
  if (Array.isArray(config.providers) && config.providers.length > 0) {
    return config.providers.filter((p) => p.enabled && p.domain.trim().length > 0);
  }
  if (config.enabled && config.domain.trim().length > 0) {
    return [
      {
        id: "vixsrc",
        label: "Vixsrc",
        domain: config.domain,
        enabled: true,
      },
    ];
  }
  return [];
}

/**
 * Default playback server by language:
 * - Italian (`it`) -> Vixsrc
 * - English (`en` / other) -> BingeAPI
 * Falls back to the first enabled provider when the preferred one is disabled.
 */
export function getDefaultProviderForLang(config: PlayerConfig, lang: string): PlayerProviderId {
  const enabled = getEnabledProviders(config);
  const preferred: PlayerProviderId = lang.trim().toLowerCase().startsWith("it")
    ? "vixsrc"
    : "bingeapi";
  if (enabled.some((p) => p.id === preferred)) {
    return preferred;
  }
  return enabled[0]?.id ?? preferred;
}

/**
 * Builds the embed URL for a title. Series need both a season and an episode
 * number; TMDB numbering is used, not the catalogue's internal episode ids.
 */
export function buildEmbedUrl(config: PlayerConfig, target: EmbedTarget): string | null {
  const enabled = getEnabledProviders(config);
  if (enabled.length === 0) return null;

  const active =
    (target.provider ? enabled.find((p) => p.id === target.provider) : undefined) ?? enabled[0];
  if (!active || !active.domain.trim()) return null;

  const host = active.domain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");

  if (target.type === "tv" && (!target.season || !target.episode)) {
    return null;
  }

  let path: string;
  if (active.id === "bingeapi") {
    path =
      target.type === "tv"
        ? `/embed/tv/${target.tmdbId}/${target.season}/${target.episode}`
        : `/embed/movie/${target.tmdbId}`;
  } else {
    path =
      target.type === "tv"
        ? `/tv/${target.tmdbId}/${target.season}/${target.episode}`
        : `/movie/${target.tmdbId}`;
  }

  const url = new URL(path, `https://${host}`);
  const startAt =
    target.startAt !== undefined && Number.isFinite(target.startAt) && target.startAt >= 0
      ? Math.floor(target.startAt)
      : undefined;

  if (active.id === "vixsrc") {
    // Vixsrc's embed player runs `n.play(false)` (pauses) when `startAt` is missing or 0.
    // Enforce startAt >= 1 whenever autoplay is requested so Vixsrc starts reliably.
    const effectiveStartAt = target.autoplay === true ? Math.max(1, startAt ?? 1) : startAt;
    if (effectiveStartAt !== undefined) {
      url.searchParams.set("startAt", String(effectiveStartAt));
    }
    if (target.autoplay !== undefined) {
      url.searchParams.set("autoplay", target.autoplay ? "true" : "false");
    }
    if (target.lang) {
      url.searchParams.set("lang", target.lang);
    }
  } else {
    // bingeapi: control resume/seek cleanly via our bidirectional postMessage API
    url.searchParams.set("resume", "0");
    url.searchParams.set("color", "6366f1");
    if (target.autoplay !== undefined) {
      url.searchParams.set("autoplay", target.autoplay ? "1" : "0");
    }
    const subLang = toBingeSubLang(target.lang);
    if (subLang) {
      url.searchParams.set("sub_lang", subLang);
    }
    if (target.inParty) {
      url.searchParams.set("autonext", "0");
      url.searchParams.set("next", "0");
      url.searchParams.set("episodes", "0");
    }
  }

  return url.toString();
}

/** Formats playback seconds as MM:SS, or H:MM:SS when >= 1 hour. */
export function formatPlaybackTime(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/** Parses SS, MM:SS, or HH:MM:SS into seconds clamped to [0, 43200], or null if invalid. */
export function parsePlaybackTime(raw: string): number | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  const parts = cleaned.split(":");
  if (parts.length > 3) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    nums.push(parseInt(part, 10));
  }
  let total = 0;
  if (nums.length === 1) {
    total = nums[0] ?? 0;
  } else if (nums.length === 2) {
    total = (nums[0] ?? 0) * 60 + (nums[1] ?? 0);
  } else {
    total = (nums[0] ?? 0) * 3600 + (nums[1] ?? 0) * 60 + (nums[2] ?? 0);
  }
  if (!Number.isFinite(total) || total < 0 || total > 43200) return null;
  return total;
}
