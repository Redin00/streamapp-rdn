import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import type { LibraryItem, MutationResult, WatchEntry } from "./auth/types";
import { messageFor, serviceFetch } from "./service";
import type { TitleSummary } from "./streaming/types";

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
});

const save = z.object({ slug: z.string().min(1).max(200), title: titleSummary });

const entryTarget = z.object({
  slug: z.string().min(1).max(200),
  season: z.number().int().min(0).max(1000).optional(),
  episode: z.number().int().min(0).max(10000).optional(),
});

export const getLibrary = createServerFn({ method: "GET" }).handler(
  async (): Promise<LibraryItem[] | null> => {
    try {
      return await serviceFetch<LibraryItem[]>("/library");
    } catch {
      return null;
    }
  },
);

export const getHistory = createServerFn({ method: "GET" }).handler(
  async (): Promise<WatchEntry[] | null> => {
    try {
      return await serviceFetch<WatchEntry[]>("/history?limit=24");
    } catch {
      return null;
    }
  },
);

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
