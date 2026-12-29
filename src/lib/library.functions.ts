import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import type {
  CustomList,
  DataScope,
  LibraryItem,
  MutationResult,
  ProfileStats,
  WatchEntry,
  WatchedEpisode,
} from "./auth/types";
import { messageFor, serviceFetch } from "./service";
import type { TitleSummary, UpcomingItem } from "./streaming/types";

const scopeSchema = z.object({ scope: z.enum(["cinema", "anime"]).optional() }).optional();

const titleSummary = z.object({
  id: z.number(),
  slug: z.string(),
  name: z.string().min(1),
  type: z.enum(["movie", "tv"]),
  year: z.number(),
  score: z.number(),
  posterUrl: z.string(),
  backdropUrl: z.string(),
  genres: z.array(z.string()),
  seasonsCount: z.number().nullable().optional(),
  runtime: z.number().nullable().optional(),
});

const save = z.object({ slug: z.string().min(1).max(200), title: titleSummary });

const entryTarget = z.object({
  slug: z.string().min(1).max(200),
  season: z.number().int().min(0).max(1000).optional(),
  episode: z.number().int().min(0).max(10000).optional(),
});

export const getLibrary = createServerFn({ method: "GET" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<LibraryItem[] | null> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      return await serviceFetch<LibraryItem[]>(`/library${qs}`);
    } catch {
      return null;
    }
  });

export const getHistory = createServerFn({ method: "GET" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<WatchEntry[] | null> => {
    try {
      const qs = data?.scope ? `&scope=${encodeURIComponent(data.scope)}` : "";
      return await serviceFetch<WatchEntry[]>(`/history?limit=100${qs}`);
    } catch {
      return null;
    }
  });

export const addToLibrary = createServerFn({ method: "POST" })
  .validator((data) => save.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<{ slug: string; addedAt: number }>("/library", {
        method: "POST",
        body: JSON.stringify({ slug: data.slug, snapshot: data.title }),
      });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const removeFromLibrary = createServerFn({ method: "POST" })
  .validator((data) => z.object({ slug: z.string().min(1).max(200) }).parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>(`/library/${encodeURIComponent(data.slug)}`, {
        method: "DELETE",
      });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const removeFromHistory = createServerFn({ method: "POST" })
  .validator((data) => entryTarget.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>(
        `/history/${encodeURIComponent(data.slug)}?${new URLSearchParams({
          season: String(data.season ?? 0),
          episode: String(data.episode ?? 0),
        })}`,
        { method: "DELETE" },
      );
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

/**
 * Record one play. Season and episode stay 0 for films, which is what makes a
 * replay update the existing row instead of adding another.
 */
export const recordPlay = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        slug: z.string().min(1).max(200),
        title: titleSummary,
        season: z.number().int().min(0).max(1000).optional(),
        episode: z.number().int().min(0).max(10000).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<{ ok: boolean }> => {
    try {
      await serviceFetch<{ watchedAt: number }>("/history", {
        method: "POST",
        body: JSON.stringify({
          slug: data.slug,
          snapshot: data.title,
          season: data.season ?? 0,
          episode: data.episode ?? 0,
        }),
      });
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

/** The resume marker (seconds watched) for one title/season/episode. */
export const getWatchMarker = createServerFn({ method: "GET" })
  .validator((data) => entryTarget.parse(data))
  .handler(async ({ data }): Promise<{ marker: number } | null> => {
    try {
      const entry = await serviceFetch<{
        slug: string;
        season: number;
        episode: number;
        title: TitleSummary;
        watchedAt: number;
        marker: number;
      } | null>(
        `/history/${encodeURIComponent(data.slug)}?${new URLSearchParams({
          season: String(data.season ?? 0),
          episode: String(data.episode ?? 0),
        })}`,
      );
      return entry ? { marker: entry.marker } : null;
    } catch {
      return null;
    }
  });

/** Record or update the resume marker for one title/season/episode. */
export const updateWatchMarker = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        slug: z.string().min(1).max(200),
        title: titleSummary,
        season: z.number().int().min(0).max(1000).optional(),
        episode: z.number().int().min(0).max(10000).optional(),
        marker: z.number().int().min(0).max(2_147_483_647),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<{ ok: boolean; marker: number }> => {
    try {
      const result = await serviceFetch<{
        slug: string;
        season: number;
        episode: number;
        marker: number;
      }>("/history/marker", {
        method: "POST",
        body: JSON.stringify({
          slug: data.slug,
          snapshot: data.title,
          season: data.season ?? 0,
          episode: data.episode ?? 0,
          marker: data.marker,
        }),
      });
      return { ok: true, marker: result.marker };
    } catch {
      return { ok: false, marker: data.marker };
    }
  });

/** Format a watch marker (seconds) as "M min S sec" for display. */
export const formatWatchPosition = (marker: number): string => {
  if (!Number.isFinite(marker) || marker <= 0) return "0 min 0 sec";
  const mins = Math.floor(marker / 60);
  const secs = Math.round(marker % 60);
  return `${mins} min ${secs} sec`;
};

/** Remove one resume marker from the service. */
export const removeWatchMarker = createServerFn({ method: "POST" })
  .validator((data) => entryTarget.parse(data))
  .handler(async ({ data }): Promise<{ ok: boolean }> => {
    try {
      await serviceFetch<void>(
        `/history/marker/${encodeURIComponent(data.slug)}?${new URLSearchParams({
          season: String(data.season ?? 0),
          episode: String(data.episode ?? 0),
        })}`,
        { method: "DELETE" },
      );
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

/* -------------------------------------------------------------------------- */
/* Watched episodes & movies                                                  */
/* -------------------------------------------------------------------------- */

export const getWatchedEpisodes = createServerFn({ method: "GET" })
  .validator((data: { slug?: string | undefined } | undefined) =>
    z.object({ slug: z.string().min(1).max(200).optional() }).parse(data ?? {}),
  )
  .handler(async ({ data }): Promise<WatchedEpisode[] | null> => {
    try {
      const qs = data.slug ? `?slug=${encodeURIComponent(data.slug)}` : "";
      return await serviceFetch<WatchedEpisode[]>(`/watched${qs}`);
    } catch {
      return null;
    }
  });

export const markWatched = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        slug: z.string().min(1).max(200),
        season: z.number().int().min(0).max(1000).default(0),
        episode: z.number().int().min(0).max(10000).default(0),
        durationMinutes: z.number().int().min(0).max(2000).default(0),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<WatchedEpisode>> => {
    try {
      const res = await serviceFetch<WatchedEpisode>("/watched", {
        method: "POST",
        body: JSON.stringify(data),
      });
      return { ok: true, data: res };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const unmarkWatched = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        slug: z.string().min(1).max(200),
        season: z.number().int().min(0).max(1000).default(0),
        episode: z.number().int().min(0).max(10000).default(0),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>(
        `/watched/${encodeURIComponent(data.slug)}/${data.season}/${data.episode}`,
        { method: "DELETE" },
      );
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const setSeasonWatched = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        slug: z.string().min(1).max(200),
        season: z.number().int().min(1).max(1000),
        episodes: z.array(z.number().int().min(1).max(10000)).min(1).max(500),
        watched: z.boolean().default(true),
        durationMinutes: z.number().int().min(0).max(2000).default(0),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<{ count: number }>> => {
    try {
      const res = await serviceFetch<{
        slug: string;
        season: number;
        watched: boolean;
        count: number;
      }>("/watched/season", {
        method: "POST",
        body: JSON.stringify(data),
      });
      return { ok: true, data: { count: res.count } };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

/* -------------------------------------------------------------------------- */
/* Custom lists                                                               */
/* -------------------------------------------------------------------------- */

export const getCustomLists = createServerFn({ method: "GET" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<CustomList[] | null> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      return await serviceFetch<CustomList[]>(`/lists${qs}`);
    } catch {
      return null;
    }
  });

export const createCustomList = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        name: z.string().trim().min(1).max(80),
        description: z.string().trim().max(300).default(""),
        scope: z.enum(["cinema", "anime"]).default("cinema"),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<CustomList>> => {
    try {
      const created = await serviceFetch<CustomList>("/lists", {
        method: "POST",
        body: JSON.stringify(data),
      });
      return { ok: true, data: created };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const updateCustomList = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        id: z.number().int().positive(),
        name: z.string().trim().min(1).max(80).optional(),
        description: z.string().trim().max(300).optional(),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<CustomList>> => {
    try {
      const payload: { name?: string | undefined; description?: string | undefined } = {};
      if (data.name !== undefined) payload.name = data.name;
      if (data.description !== undefined) payload.description = data.description;
      const updated = await serviceFetch<CustomList>(`/lists/${data.id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      return { ok: true, data: updated };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const deleteCustomList = createServerFn({ method: "POST" })
  .validator((data) => z.object({ id: z.number().int().positive() }).parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>(`/lists/${data.id}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const addToCustomList = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        listId: z.number().int().positive(),
        slug: z.string().min(1).max(200),
        title: titleSummary,
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<{ listId: number; slug: string; addedAt: number }>(
        `/lists/${data.listId}/items`,
        {
          method: "POST",
          body: JSON.stringify({ slug: data.slug, snapshot: data.title }),
        },
      );
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const removeFromCustomList = createServerFn({ method: "POST" })
  .validator((data) =>
    z
      .object({
        listId: z.number().int().positive(),
        slug: z.string().min(1).max(200),
      })
      .parse(data),
  )
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      await serviceFetch<void>(`/lists/${data.listId}/items/${encodeURIComponent(data.slug)}`, {
        method: "DELETE",
      });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

/* -------------------------------------------------------------------------- */
/* Profile stats & upcoming releases                                          */
/* -------------------------------------------------------------------------- */

export const getProfileStats = createServerFn({ method: "GET" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<ProfileStats | null> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      return await serviceFetch<ProfileStats>(`/profile/stats${qs}`);
    } catch {
      return null;
    }
  });

export const getUpcoming = createServerFn({ method: "GET" })
  .validator((data: { lang?: "it" | "en" | undefined } | undefined) =>
    z.object({ lang: z.enum(["it", "en"]).default("it") }).parse(data ?? {}),
  )
  .handler(async ({ data }): Promise<UpcomingItem[]> => {
    try {
      return await serviceFetch<UpcomingItem[]>(`/upcoming?lang=${encodeURIComponent(data.lang)}`);
    } catch {
      return [];
    }
  });

/* -------------------------------------------------------------------------- */
/* Per-user self-clear actions                                                */
/* -------------------------------------------------------------------------- */

export const clearMyHistory = createServerFn({ method: "POST" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      await serviceFetch<void>(`/history/me${qs}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const clearMyProgress = createServerFn({ method: "POST" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      await serviceFetch<void>(`/history/markers/me${qs}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const clearMyWatched = createServerFn({ method: "POST" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      await serviceFetch<void>(`/watched/me${qs}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const clearMyLibrary = createServerFn({ method: "POST" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      await serviceFetch<void>(`/library/me${qs}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

export const clearMyCustomLists = createServerFn({ method: "POST" })
  .validator((data: { scope?: DataScope | undefined } | undefined) => scopeSchema.parse(data))
  .handler(async ({ data }): Promise<MutationResult<null>> => {
    try {
      const qs = data?.scope ? `?scope=${encodeURIComponent(data.scope)}` : "";
      await serviceFetch<void>(`/lists/me${qs}`, { method: "DELETE" });
      return { ok: true, data: null };
    } catch (error) {
      return { ok: false, message: messageFor(error) };
    }
  });

/** Remove cached client-side watch markers for a single title/season/episode. */
export function removeLocalWatchMarker(slug: string, season = 0, episode = 0): void {
  if (typeof window === "undefined") return;
  try {
    const exactKeys = new Set([
      `watch-marker:${slug}:${season}:${episode}`,
      `watch-marker:${slug}:s${season}:e${episode}`,
    ]);
    const prefix = `watch-marker:${slug}:u`;
    const suffix = `:s${season}:e${episode}`;
    const legacySuffix = `:${season}:${episode}`;
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      if (
        exactKeys.has(key) ||
        (key.startsWith(prefix) && (key.endsWith(suffix) || key.endsWith(legacySuffix)))
      ) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

/** Remove cached client-side watch markers so cleared progress does not resurrect from localStorage. */
export function clearLocalWatchMarkers(scope?: DataScope): void {
  if (typeof window === "undefined") return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith("watch-marker:")) continue;
      const isAnimeKey = key.startsWith("watch-marker:anime-");
      if (scope === "anime" && !isAnimeKey) continue;
      if (scope === "cinema" && isAnimeKey) continue;
      toRemove.push(key);
    }
    for (const key of toRemove) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}
