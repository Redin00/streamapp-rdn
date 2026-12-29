import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { it as itLocale } from "date-fns/locale";
import {
  CalendarClock,
  ChevronRight,
  Compass,
  Film,
  Flame,
  Info,
  Play,
  Search,
  Sparkles,
  Star,
  TrendingUp,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";

import { AnimeCard } from "@/components/AnimeCard";
import { Button } from "@/components/ui/button";
import { getAnimeRecent, getAnimeSchedule, getAnimeTop } from "@/lib/anime.functions";
import { formatAnimeFormat, formatAnimeGenre, isAnimeSlug, parseAnimeId } from "@/lib/anime/types";
import { historyQuery, profileStatsQuery, scopedHistoryQuery } from "@/lib/auth/queries";
import type { WatchEntry } from "@/lib/auth/types";
import { useTranslation } from "@/lib/i18n-hook";
import {
  formatWatchPosition,
  removeLocalWatchMarker,
  removeWatchMarker,
} from "@/lib/library.functions";

const animeTopWeekQuery = (lang: "it" | "en") =>
  queryOptions({
    queryKey: ["anime-top", "week", "ALL", "", lang],
    queryFn: () => getAnimeTop({ data: { range: "week", format: "ALL", limit: 15, lang } }),
    staleTime: 5 * 60_000,
  });

const animeTopTodayQuery = queryOptions({
  queryKey: ["anime-top", "today", "ALL", ""],
  queryFn: () => getAnimeTop({ data: { range: "today", format: "ALL", limit: 10 } }),
  staleTime: 5 * 60_000,
});

const animeTopMoviesQuery = queryOptions({
  queryKey: ["anime-top", "all", "MOVIE", ""],
  queryFn: () => getAnimeTop({ data: { range: "all", format: "MOVIE", limit: 10 } }),
  staleTime: 10 * 60_000,
});

const animeRecentHomeQuery = queryOptions({
  queryKey: ["anime-recent", 1, 12],
  queryFn: () => getAnimeRecent({ data: { page: 1, limit: 12 } }),
  staleTime: 2 * 60_000,
});

const animeScheduleHomeQuery = queryOptions({
  queryKey: ["anime-schedule"],
  queryFn: () => getAnimeSchedule(),
  staleTime: 5 * 60_000,
});

const QUICK_GENRES = [
  "Action",
  "Fantasy",
  "Sci-Fi",
  "Adventure",
  "Romance",
  "Mystery",
  "Comedy",
  "Drama",
] as const;

export const Route = createFileRoute("/_auth/anime/")({
  head: () => ({
    meta: [
      { title: "StreamApp · アニメ Anime Hub" },
      {
        name: "description",
        content:
          "Dedicated Neo-Tokyo anime catalogue powered by ani.pm — top charts, latest episode drops, airing schedule, and instant SUB/DUB streaming.",
      },
    ],
  }),
  loader: async ({ context }) => {
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    await Promise.all([
      context.queryClient.ensureQueryData(animeTopWeekQuery(lang)),
      context.queryClient.ensureQueryData(animeTopTodayQuery),
      context.queryClient.ensureQueryData(animeTopMoviesQuery),
      context.queryClient.ensureQueryData(animeRecentHomeQuery),
      context.queryClient.ensureQueryData(animeScheduleHomeQuery),
      context.queryClient.ensureQueryData(scopedHistoryQuery("anime")),
    ]);
  },
  component: AnimeHomePage,
});

function formatLocalTime(iso: string, locale: "it" | "en"): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function AnimeHomePage() {
  const { t, locale } = useTranslation();
  const queryClient = useQueryClient();
  const [dismissBusy, setDismissBusy] = useState<string | null>(null);

  const { data: topWeek } = useSuspenseQuery(animeTopWeekQuery(locale));
  const { data: topToday } = useSuspenseQuery(animeTopTodayQuery);
  const { data: topMovies } = useSuspenseQuery(animeTopMoviesQuery);
  const { data: recent } = useSuspenseQuery(animeRecentHomeQuery);
  const { data: schedule } = useSuspenseQuery(animeScheduleHomeQuery);
  const { data: history } = useSuspenseQuery(scopedHistoryQuery("anime"));

  const hero = topWeek.items[0];
  const distanceOptions =
    locale === "it" ? { addSuffix: true, locale: itLocale } : { addSuffix: true };

  const continueWatching = useMemo(() => {
    const items: WatchEntry[] = [];
    const seen = new Set<string>();
    for (const entry of history ?? []) {
      if (!isAnimeSlug(entry.slug)) continue;
      if (entry.marker <= 0) continue;
      if (seen.has(entry.slug)) continue;
      seen.add(entry.slug);
      items.push(entry);
      if (items.length >= 8) break;
    }
    return items;
  }, [history]);

  const upcomingPreview = useMemo(() => schedule.slice(0, 6), [schedule]);

  async function dismissContinue(entry: WatchEntry) {
    const key = `${entry.slug}:${entry.season}:${entry.episode}`;
    setDismissBusy(key);
    const res = await removeWatchMarker({
      data: { slug: entry.slug, season: entry.season, episode: entry.episode },
    });
    setDismissBusy(null);
    if (res.ok) {
      removeLocalWatchMarker(entry.slug, entry.season, entry.episode);
      queryClient.setQueryData<typeof history>(
        scopedHistoryQuery("anime").queryKey,
        (current) =>
          current?.map((item) =>
            item.slug === entry.slug &&
            item.season === entry.season &&
            item.episode === entry.episode
              ? { ...item, marker: 0 }
              : item,
          ) ?? null,
      );
      void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  return (
    <div className="min-w-0 space-y-10">
      {hero ? (
        <section className="relative overflow-hidden rounded-2xl border border-primary/30 bg-card shadow-[0_24px_60px_-24px_rgba(244,63,142,0.35)]">
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            {hero.banner ? (
              <img src={hero.banner} alt="" className="h-full w-full object-cover opacity-45" />
            ) : hero.poster ? (
              <img
                src={hero.poster}
                alt=""
                className="h-full w-full scale-110 object-cover opacity-35 blur-2xl"
              />
            ) : null}
            <div className="absolute inset-0 bg-gradient-to-r from-background via-background/85 to-background/40" />
            <div className="absolute inset-0 bg-hero-fade" />
            <div className="absolute -right-24 -top-24 size-72 rounded-full bg-primary/20 blur-3xl" />
            <div className="absolute -bottom-24 left-1/3 size-72 rounded-full bg-accent/15 blur-3xl" />
          </div>

          <div className="relative grid gap-6 p-5 sm:p-7 md:grid-cols-[1fr_210px] md:items-end lg:grid-cols-[1fr_240px] lg:p-10">
            <div className="min-w-0 space-y-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/45 bg-primary/15 px-3 py-1 text-xs font-semibold tracking-wide text-primary backdrop-blur">
                  <Sparkles className="size-3.5" />
                  {t("anime_spotlightLabel")}
                </span>
                <span className="rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent">
                  {formatAnimeFormat(hero.format, locale)}
                </span>
                {hero.year > 0 ? (
                  <span className="rounded-full bg-secondary/80 px-2.5 py-0.5 text-xs text-muted-foreground">
                    {hero.year}
                  </span>
                ) : null}
                {hero.score > 0 ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-secondary/80 px-2.5 py-0.5 text-xs font-semibold text-accent">
                    <Star className="size-3 fill-current" />
                    {hero.score.toFixed(1)}
                  </span>
                ) : null}
              </div>

              <div className="space-y-1">
                <h1 className="font-display text-3xl font-bold tracking-tight text-foreground sm:text-4xl lg:text-5xl">
                  {locale === "it" && hero.italianTitle ? hero.italianTitle : hero.title}
                </h1>
                {hero.nativeTitle ? (
                  <p className="text-sm font-medium tracking-wide text-primary/80 sm:text-base">
                    {hero.nativeTitle}
                  </p>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {hero.episodes.sub > 0 ? (
                  <span className="rounded-md border border-accent/40 bg-accent/15 px-2 py-0.5 text-xs font-semibold text-accent">
                    SUB {hero.episodes.sub}
                  </span>
                ) : null}
                {hero.episodes.dub > 0 ? (
                  <span className="rounded-md border border-primary/40 bg-primary/15 px-2 py-0.5 text-xs font-semibold text-primary">
                    DUB {hero.episodes.dub}
                  </span>
                ) : null}
                {hero.genres.slice(0, 4).map((genre) => (
                  <Link
                    key={genre}
                    to="/anime/browse"
                    search={{ genre }}
                    className="rounded-md border border-border/80 bg-secondary/60 px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                  >
                    {formatAnimeGenre(genre, locale)}
                  </Link>
                ))}
              </div>

              {hero.synopsis ? (
                <p className="line-clamp-3 max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                  {hero.synopsis}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button
                  asChild
                  size="lg"
                  className="gap-2 shadow-[0_0_25px_-5px_rgba(244,63,142,0.8)]"
                >
                  <Link
                    to="/anime/watch/$id"
                    params={{ id: String(hero.anilistId) }}
                    search={{ ep: 1, from: "/anime" }}
                  >
                    <Play className="size-4 fill-current" />
                    {t("anime_watchEp", { ep: 1 })}
                  </Link>
                </Button>
                <Button asChild size="lg" variant="secondary" className="gap-2">
                  <Link
                    to="/anime/$id"
                    params={{ id: String(hero.anilistId) }}
                    search={{ from: "/anime" }}
                  >
                    <Info className="size-4" />
                    {t("anime_details")}
                  </Link>
                </Button>
              </div>
            </div>

            {hero.poster ? (
              <Link
                to="/anime/$id"
                params={{ id: String(hero.anilistId) }}
                search={{ from: "/anime" }}
                className="group hidden overflow-hidden rounded-xl border-2 border-primary/40 bg-card shadow-2xl transition-transform duration-300 hover:-translate-y-1 md:block"
              >
                <img
                  src={hero.poster}
                  alt={hero.title}
                  className="aspect-[2/3] w-full object-cover transition-transform duration-500 group-hover:scale-105"
                />
              </Link>
            ) : null}
          </div>
        </section>
      ) : null}

      <section className="flex flex-wrap items-center gap-2">
        <Button asChild variant="secondary" size="sm" className="gap-1.5 rounded-full">
          <Link to="/anime/browse">
            <Compass className="size-3.5 text-primary" />
            {t("anime_navBrowse")}
          </Link>
        </Button>
        <Button asChild variant="secondary" size="sm" className="gap-1.5 rounded-full">
          <Link to="/anime/schedule">
            <CalendarClock className="size-3.5 text-accent" />
            {t("anime_navSchedule")}
          </Link>
        </Button>
        <Button asChild variant="secondary" size="sm" className="gap-1.5 rounded-full">
          <Link to="/anime/search">
            <Search className="size-3.5 text-primary" />
            {t("anime_navSearch")}
          </Link>
        </Button>
        <span className="mx-1 hidden h-4 w-px bg-border sm:inline-block" />
        {QUICK_GENRES.map((genre) => (
          <Link
            key={genre}
            to="/anime/browse"
            search={{ genre }}
            className="rounded-full border border-border/80 bg-card/70 px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/60 hover:bg-primary/10 hover:text-foreground"
          >
            {formatAnimeGenre(genre, locale)}
          </Link>
        ))}
      </section>

      {continueWatching.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Play className="size-5 text-primary" />
              <h2 className="font-display text-xl font-semibold text-foreground sm:text-2xl">
                {t("anime_continueWatching")}
              </h2>
            </div>
            <Link
              to="/library"
              search={{ tab: "history" }}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("anime_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {continueWatching.map((entry) => {
              const anilistId = parseAnimeId(entry.slug) ?? entry.title.id;
              const epNum = Math.max(1, entry.episode || 1);
              const runtimeSec = Math.max(1, (entry.title.runtime || 24) * 60);
              const pct = Math.min(100, Math.max(3, Math.round((entry.marker / runtimeSec) * 100)));
              const key = `${entry.slug}:${entry.season}:${entry.episode}`;

              return (
                <div
                  key={key}
                  className="anime-card-glow group relative flex min-w-0 flex-col overflow-hidden rounded-xl border border-border/80 bg-card"
                >
                  <button
                    type="button"
                    disabled={dismissBusy === key}
                    onClick={() => void dismissContinue(entry)}
                    aria-label={t("watch_removeProgress")}
                    className="absolute right-2 top-2 z-10 flex size-7 items-center justify-center rounded-full bg-background/80 text-muted-foreground backdrop-blur transition-colors hover:bg-destructive hover:text-destructive-foreground"
                  >
                    <X className="size-3.5" />
                  </button>

                  <Link
                    to="/anime/watch/$id"
                    params={{ id: String(anilistId) }}
                    search={{ ep: epNum, from: "/anime" }}
                    className="relative aspect-video overflow-hidden bg-secondary/40"
                  >
                    <img
                      src={entry.title.backdropUrl || entry.title.posterUrl}
                      alt={entry.title.name}
                      loading="lazy"
                      className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-background/90 via-background/20 to-transparent" />
                    <span className="absolute left-2 top-2 rounded-md bg-primary/90 px-2 py-0.5 text-[11px] font-bold text-primary-foreground">
                      {t("anime_epShort", { ep: epNum })}
                    </span>
                    <span className="absolute bottom-3 left-2 rounded bg-background/85 px-1.5 py-0.5 text-[11px] font-medium text-accent">
                      {formatWatchPosition(entry.marker)}
                    </span>
                    <div className="absolute inset-x-0 bottom-0 h-1 bg-secondary">
                      <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
                    </div>
                  </Link>

                  <div className="flex items-center justify-between gap-2 p-3">
                    <Link
                      to="/anime/watch/$id"
                      params={{ id: String(anilistId) }}
                      search={{ ep: epNum, from: "/anime" }}
                      className="min-w-0 flex-1 truncate text-sm font-semibold text-card-foreground hover:text-primary"
                    >
                      {entry.title.name}
                    </Link>
                    <Link
                      to="/anime/$id"
                      params={{ id: String(anilistId) }}
                      search={{ from: "/anime" }}
                      aria-label={t("anime_details")}
                      className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                    >
                      <Info className="size-4" />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {recent.items.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Flame className="size-5 text-primary" />
              <h2 className="font-display text-xl font-semibold text-foreground sm:text-2xl">
                {t("anime_recentEpisodes")}
              </h2>
            </div>
            <Link
              to="/anime/browse"
              search={{ mode: "recent" }}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("anime_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>

          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {recent.items.map((item) => {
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
                    from: "/anime",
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
                      <span className="rounded bg-primary/20 px-1.5 py-0.5 text-[10px] font-bold text-primary ring-1 ring-primary/35">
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
        </section>
      ) : null}

      {topWeek.items.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <TrendingUp className="size-5 text-accent" />
              <h2 className="font-display text-xl font-semibold text-foreground sm:text-2xl">
                {t("anime_topWeek")}
              </h2>
            </div>
            <Link
              to="/anime/browse"
              search={{ mode: "top", range: "week" }}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("anime_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {topWeek.items.slice(0, 10).map((anime, idx) => (
              <AnimeCard key={anime.anilistId} anime={anime} rank={idx + 1} backTo="/anime" />
            ))}
          </div>
        </section>
      ) : null}

      {topToday.items.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Sparkles className="size-5 text-primary" />
              <h2 className="font-display text-xl font-semibold text-foreground sm:text-2xl">
                {t("anime_topToday")}
              </h2>
            </div>
            <Link
              to="/anime/browse"
              search={{ mode: "top", range: "today" }}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("anime_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {topToday.items.slice(0, 10).map((anime) => (
              <AnimeCard key={anime.anilistId} anime={anime} backTo="/anime" />
            ))}
          </div>
        </section>
      ) : null}

      {topMovies.items.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Film className="size-5 text-accent" />
              <h2 className="font-display text-xl font-semibold text-foreground sm:text-2xl">
                {t("anime_topMovies")}
              </h2>
            </div>
            <Link
              to="/anime/browse"
              search={{ mode: "top", range: "all", format: "MOVIE" }}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("anime_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {topMovies.items.slice(0, 10).map((anime) => (
              <AnimeCard key={anime.anilistId} anime={anime} backTo="/anime" />
            ))}
          </div>
        </section>
      ) : null}

      {upcomingPreview.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <CalendarClock className="size-5 text-primary" />
              <h2 className="font-display text-xl font-semibold text-foreground sm:text-2xl">
                {t("anime_schedulePreview")}
              </h2>
            </div>
            <Link
              to="/anime/schedule"
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("anime_viewSchedule")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {upcomingPreview.map((item) => (
              <Link
                key={`${item.anilistId}-${item.episode}-${item.kind}`}
                to="/anime/$id"
                params={{ id: String(item.anilistId) }}
                search={{ from: "/anime" }}
                className="flex min-w-0 items-center gap-3 rounded-xl border border-border/80 bg-card/85 p-3 transition-colors hover:border-primary/50 hover:bg-card"
              >
                {item.poster ? (
                  <img
                    src={item.poster}
                    alt={item.title}
                    loading="lazy"
                    className="h-14 w-10 shrink-0 rounded-md object-cover"
                  />
                ) : null}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="truncate text-sm font-semibold text-card-foreground">
                    {item.title}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span className="font-semibold text-accent">
                      {t("anime_epShort", { ep: item.episode })}
                    </span>
                    <span className="uppercase">{item.kind}</span>
                    {item.airingAt ? (
                      <>
                        <span>·</span>
                        <span>{formatLocalTime(item.airingAt, locale)}</span>
                      </>
                    ) : null}
                  </div>
                </div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}
