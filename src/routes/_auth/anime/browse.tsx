import { queryOptions, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { it as itLocale } from "date-fns/locale";
import { ChevronLeft, ChevronRight, Flame, Loader2, Play, RotateCcw, Trophy } from "lucide-react";
import { z } from "zod";

import { AnimeCard } from "@/components/AnimeCard";
import { ScrollableRow } from "@/components/ScrollableRow";
import { Button } from "@/components/ui/button";
import { getAnimeRecent, getAnimeTop } from "@/lib/anime.functions";
import {
  type AnimeFormat,
  type AnimeRange,
  formatAnimeFormat,
  formatAnimeGenre,
} from "@/lib/anime/types";
import { useTranslation } from "@/lib/i18n-hook";

const browseSearchSchema = z.object({
  mode: z.enum(["top", "recent"]).optional().catch("top"),
  range: z.enum(["today", "week", "month", "all"]).optional().catch("week"),
  format: z.enum(["ALL", "TV", "MOVIE", "OVA", "ONA", "SPECIAL"]).optional().catch("ALL"),
  genre: z.string().max(60).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(25).optional().catch(1),
});

const FALLBACK_GENRES = [
  "Action",
  "Adventure",
  "Comedy",
  "Drama",
  "Fantasy",
  "Horror",
  "Mecha",
  "Mystery",
  "Psychological",
  "Romance",
  "Sci-Fi",
  "Shounen",
  "Seinen",
  "Slice of Life",
  "Sports",
  "Supernatural",
  "Thriller",
];

const FORMATS: AnimeFormat[] = ["ALL", "TV", "MOVIE", "OVA", "ONA", "SPECIAL"];

const animeBrowseTopQuery = (range: AnimeRange, format: AnimeFormat, genre: string) =>
  queryOptions({
    queryKey: ["anime-browse-top", range, format, genre],
    queryFn: () =>
      getAnimeTop({
        data: {
          range,
          format,
          ...(genre ? { genre } : {}),
          limit: 60,
        },
      }),
    staleTime: 3 * 60_000,
  });

const animeBrowseRecentQuery = (page: number) =>
  queryOptions({
    queryKey: ["anime-browse-recent", page],
    queryFn: () => getAnimeRecent({ data: { page, limit: 36 } }),
    staleTime: 2 * 60_000,
  });

export const Route = createFileRoute("/_auth/anime/browse")({
  validateSearch: browseSearchSchema,
  head: () => ({
    meta: [{ title: "StreamApp · アニメ Explore Anime" }],
  }),
  loaderDeps: ({ search }) => ({
    mode: search.mode ?? "top",
    range: search.range ?? "week",
    format: search.format ?? "ALL",
    genre: search.genre ?? "",
    page: search.page ?? 1,
  }),
  loader: async ({ context, deps }) => {
    if (deps.mode === "recent") {
      await context.queryClient.ensureQueryData(animeBrowseRecentQuery(deps.page));
    } else {
      await context.queryClient.ensureQueryData(
        animeBrowseTopQuery(deps.range, deps.format, deps.genre),
      );
    }
  },
  component: AnimeBrowsePage,
});

function AnimeBrowsePage() {
  const { t, locale } = useTranslation();
  const navigate = useNavigate({ from: "/anime/browse" });
  const search = Route.useSearch();

  const mode = search.mode ?? "top";
  const range: AnimeRange = search.range ?? "week";
  const format: AnimeFormat = search.format ?? "ALL";
  const genre = search.genre ?? "";
  const page = search.page ?? 1;

  const topQuery = useQuery({
    ...animeBrowseTopQuery(range, format, genre),
    enabled: mode === "top",
  });
  const recentQuery = useQuery({
    ...animeBrowseRecentQuery(page),
    enabled: mode === "recent",
  });

  const genres = topQuery.data?.genres.length ? topQuery.data.genres : FALLBACK_GENRES;
  const distanceOptions =
    locale === "it" ? { addSuffix: true, locale: itLocale } : { addSuffix: true };

  function updateFilters(next: Partial<z.infer<typeof browseSearchSchema>>) {
    void navigate({
      search: (prev) => ({
        ...prev,
        ...next,
      }),
      replace: true,
    });
  }

  function resetFilters() {
    void navigate({ search: {}, replace: true });
  }

  const hasCustomFilters = mode !== "top" || range !== "week" || format !== "ALL" || Boolean(genre);

  const backTarget = (() => {
    const params = new URLSearchParams();
    if (mode !== "top") params.set("mode", mode);
    if (mode === "top") {
      if (range !== "week") params.set("range", range);
      if (format !== "ALL") params.set("format", format);
      if (genre) params.set("genre", genre);
    } else if (page > 1) {
      params.set("page", String(page));
    }
    const qs = params.toString();
    return qs ? `/anime/browse?${qs}` : "/anime/browse";
  })();

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h1 className="font-display text-3xl font-bold tracking-tight text-foreground">
            {t("anime_browseTitle")}
          </h1>
          <p className="text-sm text-muted-foreground">{t("anime_browseSub")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-border bg-card p-1">
            <button
              type="button"
              onClick={() => updateFilters({ mode: "top", page: undefined })}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                mode === "top"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Trophy className="size-3.5" />
              {t("anime_modeTop")}
            </button>
            <button
              type="button"
              onClick={() => updateFilters({ mode: "recent", page: 1 })}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                mode === "recent"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Flame className="size-3.5" />
              {t("anime_modeRecent")}
            </button>
          </div>

          {hasCustomFilters ? (
            <Button variant="outline" size="sm" onClick={resetFilters} className="gap-1.5">
              <RotateCcw className="size-3.5" />
              {t("anime_resetFilters")}
            </Button>
          ) : null}
        </div>
      </div>

      {mode === "top" ? (
        <div className="space-y-3 rounded-2xl border border-border/80 bg-card/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ["today", t("anime_rangeToday")],
                  ["week", t("anime_rangeWeek")],
                  ["month", t("anime_rangeMonth")],
                  ["all", t("anime_rangeAll")],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => updateFilters({ range: value })}
                  className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                    range === value
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {FORMATS.map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => updateFilters({ format: fmt })}
                  className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                    format === fmt
                      ? "border-accent/70 bg-accent/20 text-accent"
                      : "border-border/70 bg-background/40 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {fmt === "ALL" ? t("anime_formatAll") : formatAnimeFormat(fmt, locale)}
                </button>
              ))}
            </div>
          </div>

          <ScrollableRow>
            <button
              type="button"
              onClick={() => updateFilters({ genre: undefined })}
              className={`shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                !genre
                  ? "border-primary/70 bg-primary/20 text-primary"
                  : "border-border/70 bg-background/40 text-muted-foreground hover:text-foreground"
              }`}
            >
              {t("anime_genreAll")}
            </button>
            {genres.map((g) => (
              <button
                key={g}
                type="button"
                onClick={() => updateFilters({ genre: genre === g ? undefined : g })}
                className={`shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  genre === g
                    ? "border-primary/70 bg-primary/20 text-primary"
                    : "border-border/70 bg-background/40 text-muted-foreground hover:text-foreground"
                }`}
              >
                {formatAnimeGenre(g, locale)}
              </button>
            ))}
          </ScrollableRow>
        </div>
      ) : null}

      {mode === "top" ? (
        topQuery.isPending ? (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card p-16 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin text-primary" />
            <span>{t("misc_loading")}</span>
          </div>
        ) : topQuery.data && topQuery.data.items.length > 0 ? (
          <div className="space-y-4">
            <p className="text-xs font-medium text-muted-foreground">
              {t("anime_resultsCount", { count: topQuery.data.items.length })}
            </p>
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
              {topQuery.data.items.map((anime, index) => (
                <AnimeCard
                  key={anime.anilistId}
                  anime={anime}
                  rank={!genre && format === "ALL" ? index + 1 : undefined}
                  backTo={backTarget}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-border p-12 text-center text-sm text-muted-foreground">
            {t("anime_noResults")}
          </div>
        )
      ) : recentQuery.isPending ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-card p-16 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin text-primary" />
          <span>{t("misc_loading")}</span>
        </div>
      ) : recentQuery.data && recentQuery.data.items.length > 0 ? (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {recentQuery.data.items.map((item) => {
              const addedDate = item.addedAt ? new Date(item.addedAt) : null;
              const addedLabel =
                addedDate && !Number.isNaN(addedDate.getTime())
                  ? formatDistanceToNow(addedDate, distanceOptions)
                  : "";
              return (
                <Link
                  key={`${item.anilistId}-${item.episode}`}
                  to="/anime/watch/$id"
                  params={{ id: String(item.anilistId) }}
                  search={{
                    ep: item.episode,
                    lang: item.sub ? "sub" : "dub",
                    from: backTarget,
                  }}
                  className="anime-card-glow group flex min-w-0 items-center gap-3 overflow-hidden rounded-xl border border-border/80 bg-card p-2.5 hover:-translate-y-0.5"
                >
                  <div className="relative h-20 w-14 shrink-0 overflow-hidden rounded-lg bg-secondary/40">
                    {item.poster ? (
                      <img
                        src={item.poster}
                        alt={item.title}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                      />
                    ) : null}
                    <div className="absolute inset-0 flex items-center justify-center bg-background/40 opacity-0 transition-opacity group-hover:opacity-100">
                      <Play className="size-5 fill-primary text-primary" />
                    </div>
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="rounded bg-primary/20 px-1.5 py-0.5 text-[10px] font-bold text-primary">
                        {t("anime_epShort", { ep: item.episode })}
                      </span>
                      {item.sub ? (
                        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                          SUB
                        </span>
                      ) : null}
                      {item.dub ? (
                        <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                          DUB
                        </span>
                      ) : null}
                    </div>
                    <p className="truncate text-sm font-semibold text-card-foreground group-hover:text-primary">
                      {item.title}
                    </p>
                    {item.episodeTitle ? (
                      <p className="truncate text-[11px] text-muted-foreground">
                        {item.episodeTitle}
                      </p>
                    ) : null}
                    {addedLabel ? (
                      <p className="truncate text-[11px] text-muted-foreground/80">{addedLabel}</p>
                    ) : null}
                  </div>
                </Link>
              );
            })}
          </div>

          <div className="flex items-center justify-center gap-3">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => updateFilters({ page: Math.max(1, page - 1) })}
              className="gap-1"
            >
              <ChevronLeft className="size-4" />
              {t("browse_previousPage")}
            </Button>
            <span className="text-xs font-medium text-muted-foreground">{page}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={!recentQuery.data.hasMore}
              onClick={() => updateFilters({ page: page + 1 })}
              className="gap-1"
            >
              {t("browse_nextPage")}
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-border p-12 text-center text-sm text-muted-foreground">
          {t("anime_noResults")}
        </div>
      )}
    </div>
  );
}
