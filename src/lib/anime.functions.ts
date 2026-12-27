import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import type {
  AnimeConfig,
  AnimeDetail,
  AnimeItaStreamErrorCode,
  AnimeItaStreamPayload,
  AnimeItaStreamResult,
  AnimeProviderConfig,
  AnimeRecentPage,
  AnimeScheduleItem,
  AnimeSearchPage,
  AnimeTopPage,
} from "./anime/types";
import { forwardClientIp } from "./service";

async function animeUpstream<T>(path: string, timeoutMs = 15000): Promise<T | null> {
  const base = process.env["STREAMING_API_URL"];
  if (!base) return null;
  try {
    const headers = new Headers({ accept: "application/json" });
    forwardClientIp(headers);
    const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export const getAnimeConfig = createServerFn({ method: "GET" }).handler(
  async (): Promise<AnimeConfig> => {
    const live = await animeUpstream<AnimeConfig>("/anime/config");
    if (live) return live;
    const domain = (process.env["SC_ANIPM_DOMAIN"] ?? "ani.pm").trim();
    const awDomain = (process.env["SC_ANIMEWORLD_DOMAIN"] ?? "www.animeworld.ac").trim();
    const providers: AnimeProviderConfig[] = [
      {
        id: "anipm",
        label: "ani.pm",
        domain,
        enabled: Boolean(domain),
        languages: ["sub", "dub"],
        region: "global",
      },
      {
        id: "animeworld",
        label: "AnimeWorld",
        domain: awDomain,
        enabled: Boolean(awDomain),
        languages: ["sub", "dub"],
        region: "it",
      },
    ];
    return { domain, enabled: Boolean(domain), providers };
  },
);

export const getAnimeTop = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        range: z.enum(["today", "week", "month", "all"]).default("week"),
        genre: z.string().max(60).optional(),
        format: z.enum(["ALL", "TV", "MOVIE", "OVA", "ONA", "SPECIAL"]).default("ALL"),
        limit: z.number().int().min(1).max(100).default(30),
        lang: z.enum(["it", "en"]).default("en"),
      })
      .parse(data ?? {}),
  )
  .handler(async ({ data }): Promise<AnimeTopPage> => {
    const params = new URLSearchParams({
      range: data.range,
      limit: String(data.limit),
      lang: data.lang,
    });
    if (data.genre && data.genre.toLowerCase() !== "all") {
      params.set("genre", data.genre);
    }
    if (data.format && data.format !== "ALL") {
      params.set("format", data.format);
    }
    const live = await animeUpstream<AnimeTopPage>(
      `/anime/top?${params.toString()}`,
      data.lang === "it" ? 20000 : 12000,
    );
    return (
      live ?? {
        items: [],
        range: data.range,
        total: 0,
        genres: [],
        formats: ["TV", "MOVIE", "OVA", "ONA", "SPECIAL"],
      }
    );
  });

export const getAnimeRecent = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        page: z.number().int().min(1).max(25).default(1),
        limit: z.number().int().min(1).max(100).default(24),
      })
      .parse(data ?? {}),
  )
  .handler(async ({ data }): Promise<AnimeRecentPage> => {
    const params = new URLSearchParams({
      page: String(data.page),
      limit: String(data.limit),
    });
    const live = await animeUpstream<AnimeRecentPage>(`/anime/recent?${params.toString()}`);
    return (
      live ?? {
        items: [],
        page: data.page,
        total: 0,
        hasMore: false,
      }
    );
  });

export const getAnimeSchedule = createServerFn({ method: "GET" }).handler(
  async (): Promise<AnimeScheduleItem[]> =>
    (await animeUpstream<AnimeScheduleItem[]>("/anime/schedule")) ?? [],
);

export const searchAnime = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        query: z.string().max(120),
        page: z.number().int().min(1).max(20).default(1),
        limit: z.number().int().min(1).max(50).default(24),
        lang: z.enum(["it", "en"]).default("en"),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<AnimeSearchPage> => {
    const q = data.query.trim();
    if (q.length < 2) {
      return { items: [], page: data.page, total: 0, hasMore: false };
    }
    const params = new URLSearchParams({
      q,
      page: String(data.page),
      limit: String(data.limit),
      lang: data.lang,
    });
    const live = await animeUpstream<AnimeSearchPage>(`/anime/search?${params.toString()}`);
    return (
      live ?? {
        items: [],
        page: data.page,
        total: 0,
        hasMore: false,
      }
    );
  });

export const getAnimeSeries = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        id: z.coerce.number().int().positive(),
        lang: z.enum(["it", "en"]).default("it"),
      })
      .parse(data),
  )
  .handler(
    async ({ data }): Promise<AnimeDetail | null> =>
      await animeUpstream<AnimeDetail>(
        `/anime/series/${data.id}?lang=${data.lang}`,
        data.lang === "it" ? 20000 : 12000,
      ),
  );

export const resolveAnimeItaStream = createServerFn({ method: "GET" })
  .validator((data) =>
    z
      .object({
        anilistId: z.coerce.number().int().positive(),
        episode: z.coerce.number().int().min(1).max(10000),
        provider: z.enum(["animeworld"]),
        lang: z.enum(["sub", "dub"]).default("sub"),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<AnimeItaStreamResult> => {
    const base = process.env["STREAMING_API_URL"];
    if (!base) {
      return { ok: false, code: "unavailable", message: "Streaming backend not configured" };
    }
    const params = new URLSearchParams({
      provider: data.provider,
      lang: data.lang,
    });
    try {
      const headers = new Headers({ accept: "application/json" });
      forwardClientIp(headers);
      const res = await fetch(
        `${base.replace(/\/$/, "")}/anime/stream/${data.anilistId}/${data.episode}?${params.toString()}`,
        {
          headers,
          signal: AbortSignal.timeout(25000),
        },
      );
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (res.ok && payload && typeof payload["url"] === "string") {
        return { ok: true, stream: payload as unknown as AnimeItaStreamPayload };
      }
      const detail = payload?.["detail"];
      if (detail && typeof detail === "object") {
        const d = detail as Record<string, unknown>;
        const rawCode = typeof d["code"] === "string" ? d["code"] : "unavailable";
        const code = (
          [
            "not_found",
            "lang_unavailable",
            "blocked",
            "disabled",
            "unavailable",
            "invalid_url",
            "invalid_provider",
          ].includes(rawCode)
            ? rawCode
            : "unavailable"
        ) as AnimeItaStreamErrorCode;
        const avail = d["availableLangs"];
        const availableLangs =
          avail && typeof avail === "object"
            ? {
                sub: Boolean((avail as Record<string, unknown>)["sub"]),
                dub: Boolean((avail as Record<string, unknown>)["dub"]),
              }
            : null;
        return {
          ok: false,
          code,
          message: typeof d["message"] === "string" ? d["message"] : "Italian stream unavailable",
          availableLangs,
        };
      }
      return {
        ok: false,
        code: res.status === 404 ? "not_found" : "unavailable",
        message: typeof detail === "string" ? detail : `Upstream returned ${res.status}`,
      };
    } catch {
      return {
        ok: false,
        code: "unavailable",
        message: "Request to Italian anime provider failed",
      };
    }
  });
