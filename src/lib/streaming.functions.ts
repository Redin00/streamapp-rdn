import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { forwardClientIp } from "./service";
import type {
  LibraryStats,
  PlayerConfig,
  StreamSource,
  TitleDetail,
  TitleSummary,
} from "./streaming/types";

const EMPTY_STATS: LibraryStats = {
  totalTitles: 0,
  movies: 0,
  series: 0,
  averageScore: 0,
  genreBreakdown: [],
  weeklyViews: [],
};

/**
 * Client for the Python FastAPI streaming service (TMDB metadata + Vixsrc playback).
 * Expects STREAMING_API_URL to expose:
 *   GET /search?q=...        -> TitleSummary[]
 *   GET /trending            -> TitleSummary[]
 *   GET /latest              -> TitleSummary[]
 *   GET /title/{id}          -> TitleDetail
 *   GET /stats               -> LibraryStats
 *   GET /player              -> PlayerConfig
 *   GET /stream              -> StreamSource
 */
async function upstream<T>(path: string): Promise<T | null> {
  const base = process.env["STREAMING_API_URL"];
  if (!base) return null;
  try {
    const headers = new Headers({ accept: "application/json" });
    forwardClientIp(headers);
    const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export const getSourceStatus = createServerFn({ method: "GET" }).handler(async () => ({
  live: Boolean(process.env["STREAMING_API_URL"]),
}));

export const getTrending = createServerFn({ method: "GET" }).handler(
  async (): Promise<TitleSummary[]> => (await upstream<TitleSummary[]>("/trending")) ?? [],
);

export const getLatest = createServerFn({ method: "GET" }).handler(
  async (): Promise<TitleSummary[]> => (await upstream<TitleSummary[]>("/latest")) ?? [],
);

export const getStats = createServerFn({ method: "GET" }).handler(
  async (): Promise<LibraryStats> => (await upstream<LibraryStats>("/stats")) ?? EMPTY_STATS,
);

export const searchTitles = createServerFn({ method: "GET" })
  .validator((data) => z.object({ query: z.string().max(120) }).parse(data))
  .handler(async ({ data }): Promise<TitleSummary[]> => {
    const q = data.query.trim();
    if (!q) return [];
    return (await upstream<TitleSummary[]>(`/search?q=${encodeURIComponent(q)}`)) ?? [];
  });

export const getTitle = createServerFn({ method: "GET" })
  .validator((data) => z.object({ id: z.string() }).parse(data))
  .handler(
    async ({ data }): Promise<TitleDetail | null> =>
      await upstream<TitleDetail>(`/title/${encodeURIComponent(data.id)}`),
  );

export const getPlayerConfig = createServerFn({ method: "GET" }).handler(
  async (): Promise<PlayerConfig> => {
    const live = await upstream<PlayerConfig>("/player");
    if (live) return live;
    const domain = process.env["SC_VIXSRC_DOMAIN"] || "vixsrc.to";
    return { provider: "vixsrc", domain, enabled: Boolean(domain) };
  },
);

export const getStreamSource = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        tmdbId: z.number().int().positive(),
        type: z.enum(["movie", "tv"]),
        season: z.number().int().positive().optional(),
        episode: z.number().int().positive().optional(),
        lang: z.string().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<StreamSource | null> => {
    const query = new URLSearchParams({ tmdb: String(data.tmdbId), type: data.type });
    if (data.season) query.set("s", String(data.season));
    if (data.episode) query.set("e", String(data.episode));
    query.set("lang", data.lang || "it");
    return await upstream<StreamSource>(`/stream?${query}`);
  });
