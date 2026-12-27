import type { TitleSummary } from "@/lib/streaming/types";

export type AnimeRange = "today" | "week" | "month" | "all";
export type AnimeFormat = "ALL" | "TV" | "MOVIE" | "OVA" | "ONA" | "SPECIAL";
export type AnimeAudioLang = "sub" | "dub";
export type AnimeItaProviderId = "animeworld";
export type AnimeProviderId = "anipm" | AnimeItaProviderId;
export type AnimePlaybackType = "hls" | "mp4" | "embed";

export interface AnimeEpisodeCounts {
  total: number;
  sub: number;
  dub: number;
}

export interface AnimeSummary {
  anilistId: number;
  malId: number | null;
  slug: string;
  title: string;
  nativeTitle: string | null;
  format: string;
  status: string;
  year: number;
  season: string | null;
  score: number;
  rating: string | null;
  durationMinutes: number;
  episodes: AnimeEpisodeCounts;
  genres: string[];
  studios: string[];
  adult: boolean;
  synopsis: string;
  poster: string;
  banner: string | null;
  embed: string | null;
  views: number | null;
  italianTitle?: string | null | undefined;
  releaseDate?: string | null | undefined;
  itaAvailable?: { sub: boolean; dub: boolean } | null | undefined;
  metadataSource?: "animeworld" | "tmdb" | null | undefined;
}

export interface AnimeEpisodeAvailability {
  sub: boolean;
  dub: boolean;
  subHard: boolean;
  dubHard: boolean;
}

export interface AnimeEpisode {
  number: number;
  title: string | null;
  runtimeSeconds: number | null;
  aired: string | null;
  thumbnail: string | null;
  available: AnimeEpisodeAvailability;
  embed: {
    sub: string | null;
    dub: string | null;
  };
}

export interface AnimeDetail extends AnimeSummary {
  episodeList: AnimeEpisode[];
  recommendations: AnimeSummary[];
}

export interface AnimeTopPage {
  items: AnimeSummary[];
  range: string;
  total: number;
  genres: string[];
  formats: string[];
}

export interface AnimeRecentEpisode {
  anilistId: number;
  slug: string;
  title: string;
  poster: string;
  episode: number;
  episodeTitle: string | null;
  sub: boolean;
  dub: boolean;
  addedAt: string;
  runtimeSeconds: number | null;
  adult: boolean;
  embed: string | null;
}

export interface AnimeRecentPage {
  items: AnimeRecentEpisode[];
  page: number;
  total: number;
  hasMore: boolean;
}

export interface AnimeSearchPage {
  items: AnimeSummary[];
  page: number;
  total: number;
  hasMore: boolean;
}

export interface AnimeScheduleItem {
  anilistId: number;
  slug: string;
  title: string;
  nativeTitle: string | null;
  poster: string;
  episode: number;
  kind: AnimeAudioLang;
  airingAt: string;
  final: boolean;
  delayed: boolean;
  onAniPm: boolean;
  adult: boolean;
  embed: string | null;
}

export interface AnimeProviderConfig {
  id: AnimeProviderId;
  label: string;
  domain: string;
  enabled: boolean;
  languages?: AnimeAudioLang[] | undefined;
  region?: "global" | "it" | undefined;
}

export interface AnimeConfig {
  domain: string;
  enabled: boolean;
  providers?: AnimeProviderConfig[] | undefined;
}

export interface AnimeItaStreamPayload {
  provider: AnimeItaProviderId;
  lang: AnimeAudioLang;
  playbackType: AnimePlaybackType;
  url: string;
  embedUrl: string | null;
  expiresAt: number | null;
  fhd: boolean;
  matchedTitle: string;
  matchedUrl: string;
  availableLangs: {
    sub: boolean;
    dub: boolean;
  };
}

export type AnimeItaStreamErrorCode =
  | "not_found"
  | "lang_unavailable"
  | "blocked"
  | "disabled"
  | "unavailable"
  | "invalid_url"
  | "invalid_provider";

export type AnimeItaStreamResult =
  | { ok: true; stream: AnimeItaStreamPayload }
  | {
      ok: false;
      code: AnimeItaStreamErrorCode;
      message: string;
      availableLangs?: { sub: boolean; dub: boolean } | null | undefined;
    };

export function isItaAnimeProvider(provider: AnimeProviderId): provider is AnimeItaProviderId {
  return provider === "animeworld";
}

export function getEnabledAnimeProviders(config: AnimeConfig): AnimeProviderConfig[] {
  if (Array.isArray(config.providers) && config.providers.length > 0) {
    return config.providers.filter((p) => p.enabled && p.domain.trim().length > 0);
  }
  if (config.enabled && config.domain.trim().length > 0) {
    return [
      {
        id: "anipm",
        label: "ani.pm",
        domain: config.domain,
        enabled: true,
        languages: ["sub", "dub"],
        region: "global",
      },
    ];
  }
  return [];
}

/**
 * Default anime playback provider by UI locale:
 * - Italian (`it`) -> AnimeWorld -> ani.pm
 * - English (`en` / other) -> ani.pm -> first enabled provider
 */
export function getDefaultAnimeProvider(config: AnimeConfig, locale: string): AnimeProviderId {
  const enabled = getEnabledAnimeProviders(config);
  const preferenceOrder: AnimeProviderId[] = locale.trim().toLowerCase().startsWith("it")
    ? ["animeworld", "anipm"]
    : ["anipm", "animeworld"];
  for (const id of preferenceOrder) {
    if (enabled.some((p) => p.id === id)) return id;
  }
  return enabled[0]?.id ?? "anipm";
}

export function animeSlug(anilistId: number): string {
  return `anime-${anilistId}`;
}

export function isAnimeSlug(slug: string): boolean {
  return /^anime-\d+$/.test(slug);
}

export function parseAnimeId(raw: string): number | null {
  const cleaned = raw.trim().replace(/^anime-/, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const num = Number.parseInt(cleaned, 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/** Convert an AnimeSummary into a TitleSummary snapshot for shared Library / History storage. */
export function animeToTitleSummary(anime: AnimeSummary): TitleSummary {
  return {
    id: anime.anilistId,
    slug: anime.slug,
    name: anime.title,
    type: anime.format === "MOVIE" ? "movie" : "tv",
    year: anime.year,
    score: anime.score,
    posterUrl: anime.poster,
    backdropUrl: anime.banner || anime.poster,
    genres: anime.genres,
    seasonsCount: 1,
    runtime: anime.durationMinutes || 24,
  };
}

export interface AnimeEmbedOptions {
  domain: string;
  anilistId: number;
  episode: number;
  lang: AnimeAudioLang;
  hardsub?: boolean | undefined;
  start?: number | undefined;
  autoplay?: boolean | undefined;
  subtitles?: string | undefined;
  accentHex?: string | undefined;
}

/** Build the ani.pm embed iframe URL with clean theme & subtitle parameters. */
export function buildAnimeEmbedUrl(opts: AnimeEmbedOptions): string | null {
  const host = opts.domain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!host || opts.anilistId <= 0 || opts.episode <= 0) return null;
  const url = new URL(
    `/embed/ani/${opts.anilistId}/${Math.floor(opts.episode)}/${opts.lang}`,
    `https://${host}`,
  );
  url.searchParams.set("color", (opts.accentHex ?? "f43f8e").replace(/^#/, ""));
  url.searchParams.set("episodes", "0");
  url.searchParams.set("autonext", "0");
  if (opts.autoplay !== undefined) {
    url.searchParams.set("autoplay", opts.autoplay ? "1" : "0");
  }
  if (opts.hardsub !== undefined) {
    url.searchParams.set("hardsub", opts.hardsub ? "1" : "0");
  }
  if (opts.start !== undefined && Number.isFinite(opts.start) && opts.start > 0) {
    url.searchParams.set("start", String(Math.floor(opts.start)));
  }
  if (opts.subtitles) {
    url.searchParams.set("subtitles", opts.subtitles);
  }
  return url.toString();
}

const ANIME_GENRE_IT: Record<string, string> = {
  action: "Azione",
  adventure: "Avventura",
  comedy: "Commedia",
  demons: "Demoni",
  drama: "Drammatico",
  ecchi: "Ecchi",
  fantasy: "Fantasy",
  game: "Gioco",
  harem: "Harem",
  historical: "Storico",
  horror: "Horror",
  isekai: "Isekai",
  josei: "Josei",
  kids: "Bambini",
  magic: "Magia",
  "mahou shoujo": "Magia",
  "martial arts": "Arti Marziali",
  mecha: "Mecha",
  military: "Militare",
  music: "Musica",
  mystery: "Mistero",
  parody: "Parodia",
  police: "Poliziesco",
  psychological: "Psicologico",
  romance: "Sentimentale",
  samurai: "Samurai",
  school: "Scolastico",
  "sci-fi": "Fantascienza",
  seinen: "Seinen",
  shoujo: "Shoujo",
  shounen: "Shounen",
  "slice of life": "Slice of Life",
  space: "Spazio",
  sports: "Sport",
  "super power": "Superpoteri",
  supernatural: "Sovrannaturale",
  thriller: "Thriller",
  vampire: "Vampiri",
};

const ANIME_SEASON_IT: Record<string, string> = {
  winter: "Inverno",
  spring: "Primavera",
  summer: "Estate",
  fall: "Autunno",
  autumn: "Autunno",
};

const ANIME_SEASON_EN: Record<string, string> = {
  winter: "Winter",
  spring: "Spring",
  summer: "Summer",
  fall: "Fall",
  autumn: "Fall",
};

/** Localize a canonical ani.pm genre name for UI display (keep canonical value for filter URLs). */
export function formatAnimeGenre(genre: string, locale: "it" | "en"): string {
  const cleaned = genre.trim();
  if (!cleaned || locale !== "it") return cleaned;
  return ANIME_GENRE_IT[cleaned.toLowerCase()] ?? cleaned;
}

/** Localize an anime format code (e.g. MOVIE -> Film in Italian). */
export function formatAnimeFormat(format: string, locale: "it" | "en"): string {
  const upper = format.trim().toUpperCase();
  if (!upper) return "TV";
  if (upper === "MOVIE") return locale === "it" ? "Film" : "Movie";
  if (upper === "SPECIAL") return locale === "it" ? "Speciale" : "Special";
  return upper;
}

/** Localize season + year (e.g. "fall", 2023 -> "Autunno 2023"). */
export function formatAnimeSeason(
  season: string | null | undefined,
  year: number,
  locale: "it" | "en",
): string {
  const key = (season ?? "").trim().toLowerCase();
  const seasonLabel = key
    ? ((locale === "it" ? ANIME_SEASON_IT[key] : ANIME_SEASON_EN[key]) ?? season?.trim() ?? "")
    : "";
  return [seasonLabel, year > 0 ? String(year) : ""].filter(Boolean).join(" ");
}

/** Localize ani.pm / AniList / MAL airing status strings. */
export function formatAnimeStatus(status: string, locale: "it" | "en"): string {
  const norm = status.trim().toUpperCase().replace(/\s+/g, "_");
  if (!norm) return "—";
  if (
    norm === "RELEASING" ||
    norm === "CURRENTLY_AIRING" ||
    norm === "AIRING" ||
    norm === "ONGOING"
  ) {
    return locale === "it" ? "In corso" : "Airing";
  }
  if (norm === "FINISHED" || norm === "FINISHED_AIRING" || norm === "COMPLETED") {
    return locale === "it" ? "Concluso" : "Completed";
  }
  if (norm === "NOT_YET_RELEASED" || norm === "NOT_YET_AIRED" || norm === "UPCOMING") {
    return locale === "it" ? "In arrivo" : "Upcoming";
  }
  if (norm === "HIATUS") {
    return locale === "it" ? "In pausa" : "Hiatus";
  }
  if (norm === "CANCELLED" || norm === "CANCELED") {
    return locale === "it" ? "Cancellato" : "Cancelled";
  }
  return status;
}
