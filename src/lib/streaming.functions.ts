import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { forwardClientIp } from "./service";
import type {
  CataloguePage,
  LibraryStats,
  PersonDetail,
  PersonSearchResult,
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
 *   GET /catalogue           -> CataloguePage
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

export const getTrending = createServerFn({ method: "GET" })
  .validator((data: { lang?: "it" | "en" | undefined } | undefined) =>
    z.object({ lang: z.enum(["it", "en"]).default("it") }).parse(data ?? {}),
  )
  .handler(
    async ({ data }): Promise<TitleSummary[]> =>
      (await upstream<TitleSummary[]>(`/trending?lang=${encodeURIComponent(data.lang)}`)) ?? [],
  );

export const getLatest = createServerFn({ method: "GET" })
  .validator((data: { lang?: "it" | "en" | undefined } | undefined) =>
    z.object({ lang: z.enum(["it", "en"]).default("it") }).parse(data ?? {}),
  )
  .handler(
    async ({ data }): Promise<TitleSummary[]> =>
      (await upstream<TitleSummary[]>(`/latest?lang=${encodeURIComponent(data.lang)}`)) ?? [],
  );

export const getTopRated = createServerFn({ method: "GET" })
  .validator(
    (
      data:
        { lang?: "it" | "en" | undefined; type?: "all" | "movie" | "tv" | undefined } | undefined,
    ) =>
      z
        .object({
          lang: z.enum(["it", "en"]).default("it"),
          type: z.enum(["all", "movie", "tv"]).default("all"),
        })
        .parse(data ?? {}),
  )
  .handler(async ({ data }): Promise<TitleSummary[]> => {
    const query = new URLSearchParams({ lang: data.lang, type: data.type });
    return (await upstream<TitleSummary[]>(`/top-rated?${query}`)) ?? [];
  });

export const getCatalogue = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        page: z.number().int().min(1).max(500).default(1),
        type: z.enum(["all", "movie", "tv"]).default("all"),
        genre: z.string().max(60).optional(),
        sort: z.enum(["popularity", "rating", "newest"]).default("popularity"),
        lang: z.enum(["it", "en"]).default("it"),
        minScore: z.number().min(0).max(10).optional(),
        decade: z.enum(["2020s", "2010s", "2000s", "1990s", "classic"]).optional(),
        itaOnly: z.boolean().optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<CataloguePage> => {
    const query = new URLSearchParams({
      page: String(data.page),
      type: data.type,
      sort: data.sort,
      lang: data.lang,
    });
    if (data.genre && data.genre !== "all") {
      query.set("genre", data.genre);
    }
    if (data.minScore && data.minScore > 0) {
      query.set("min_score", String(data.minScore));
    }
    if (data.decade) {
      query.set("decade", data.decade);
    }
    if (data.itaOnly) {
      query.set("ita_only", "true");
    }
    const live = await upstream<CataloguePage>(`/catalogue?${query}`);
    return (
      live ?? {
        items: [],
        page: data.page,
        totalPages: 0,
        totalResults: 0,
        genres: [],
      }
    );
  });

export const getStats = createServerFn({ method: "GET" }).handler(
  async (): Promise<LibraryStats> => (await upstream<LibraryStats>("/stats")) ?? EMPTY_STATS,
);

export const searchTitles = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        query: z.string().max(120),
        lang: z.enum(["it", "en"]).default("it"),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<TitleSummary[]> => {
    const q = data.query.trim();
    if (!q) return [];
    const params = new URLSearchParams({ q, lang: data.lang });
    return (await upstream<TitleSummary[]>(`/search?${params.toString()}`)) ?? [];
  });

export const searchPeople = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        query: z.string().max(120),
        lang: z.enum(["it", "en"]).default("it"),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<PersonSearchResult[]> => {
    const q = data.query.trim();
    if (q.length < 2) return [];
    const params = new URLSearchParams({ q, lang: data.lang });
    return (await upstream<PersonSearchResult[]>(`/search/people?${params.toString()}`)) ?? [];
  });

export const getTitle = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        id: z.string(),
        lang: z.enum(["it", "en"]).default("it"),
      })
      .parse(data),
  )
  .handler(
    async ({ data }): Promise<TitleDetail | null> =>
      await upstream<TitleDetail>(
        `/title/${encodeURIComponent(data.id)}?lang=${encodeURIComponent(data.lang)}`,
      ),
  );

export const getPerson = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        id: z.coerce.number().int().positive(),
        lang: z.enum(["it", "en"]).default("it"),
      })
      .parse(data),
  )
  .handler(
    async ({ data }): Promise<PersonDetail | null> =>
      await upstream<PersonDetail>(`/person/${data.id}?lang=${encodeURIComponent(data.lang)}`),
  );

export const getPlayerConfig = createServerFn({ method: "GET" }).handler(
  async (): Promise<PlayerConfig> => {
    const live = await upstream<PlayerConfig>("/player");
    if (live) return live;
    const vixsrcDomain = (process.env["SC_VIXSRC_DOMAIN"] ?? "vixsrc.to").trim();
    const bingeapiDomain = (process.env["SC_BINGEAPI_DOMAIN"] ?? "bingeapi.st").trim();
    return {
      provider: "vixsrc",
      domain: vixsrcDomain,
      enabled: Boolean(vixsrcDomain),
      providers: [
        {
          id: "bingeapi",
          label: "BingeAPI",
          domain: bingeapiDomain,
          enabled: Boolean(bingeapiDomain),
        },
        { id: "vixsrc", label: "Vixsrc", domain: vixsrcDomain, enabled: Boolean(vixsrcDomain) },
      ],
    };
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
