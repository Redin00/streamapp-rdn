import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Award,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Compass,
  Film,
  Flame,
  Info,
  Library,
  Play,
  Search,
  Sparkles,
  Star,
  Trash2,
  Tv,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { queryOptions, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useTranslation } from "@/lib/i18n-hook";
import { ScrollableRow } from "@/components/ScrollableRow";
import { TitleCard } from "@/components/TitleCard";
import { AdBlockPrompt } from "@/components/AdBlockPrompt";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useBrowserInfo } from "@/hooks/use-browser-info";
import {
  historyQuery,
  profileStatsQuery,
  scopedHistoryQuery,
  upcomingQuery,
} from "@/lib/auth/queries";
import type { WatchEntry } from "@/lib/auth/types";
import { isAnimeSlug } from "@/lib/anime/types";
import {
  clearLocalWatchMarkers,
  clearMyProgress,
  formatWatchPosition,
  removeLocalWatchMarker,
  removeWatchMarker,
} from "@/lib/library.functions";
import {
  getLatest,
  getSourceStatus,
  getStats,
  getTopRated,
  getTrending,
} from "@/lib/streaming.functions";

const statsQuery = queryOptions({
  queryKey: ["stats"],
  queryFn: () => getStats(),
});
const trendingQuery = (lang: "it" | "en") =>
  queryOptions({
    queryKey: ["trending", lang],
    queryFn: () => getTrending({ data: { lang } }),
  });
const latestQuery = (lang: "it" | "en") =>
  queryOptions({
    queryKey: ["latest", lang],
    queryFn: () => getLatest({ data: { lang } }),
  });
const topRatedQuery = (lang: "it" | "en") =>
  queryOptions({
    queryKey: ["top-rated", lang, "all"],
    queryFn: () => getTopRated({ data: { lang, type: "all" } }),
    staleTime: 10 * 60_000,
  });
const statusQuery = queryOptions({
  queryKey: ["source-status"],
  queryFn: () => getSourceStatus(),
});

const QUICK_GENRES_IT = [
  "Azione",
  "Fantascienza",
  "Thriller",
  "Commedia",
  "Dramma",
  "Avventura",
  "Animazione",
  "Horror",
] as const;

const QUICK_GENRES_EN = [
  "Action",
  "Science Fiction",
  "Thriller",
  "Comedy",
  "Drama",
  "Adventure",
  "Animation",
  "Horror",
] as const;

export const Route = createFileRoute("/_auth/")({
  head: () => ({
    meta: [
      { title: "StreamApp - Rdn - Catalogue Overview" },
      {
        name: "description",
        content:
          "Browse trending films and series, track catalogue stats and search the full library from one dashboard.",
      },
      { property: "og:title", content: "StreamApp - Rdn - Catalogue Overview" },
      {
        property: "og:description",
        content: "Trending titles, catalogue stats and full library search in one place.",
      },
    ],
  }),
  loader: async ({ context }) => {
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    await Promise.all([
      context.queryClient.ensureQueryData(statsQuery),
      context.queryClient.ensureQueryData(trendingQuery(lang)),
      context.queryClient.ensureQueryData(latestQuery(lang)),
      context.queryClient.ensureQueryData(topRatedQuery(lang)),
      context.queryClient.ensureQueryData(statusQuery),
      context.queryClient.ensureQueryData(scopedHistoryQuery("cinema")),
    ]);
  },
  component: Dashboard,
});

function StatCard({
  label,
  value,
  icon: Icon,
}: {
  label: string;
  value: string | number;
  icon: typeof Film;
}) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-xl border border-border/80 bg-card/90 px-3 py-3 transition-colors hover:border-primary/40 sm:gap-3 sm:px-4 sm:py-3.5">
      <div className="min-w-0">
        <p className="truncate text-[10px] font-medium uppercase tracking-wider text-muted-foreground sm:text-[11px] sm:tracking-widest">
          {label}
        </p>
        <p className="mt-0.5 font-display text-xl font-semibold tabular-nums text-card-foreground sm:mt-1 sm:text-2xl">
          {value}
        </p>
      </div>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary sm:size-9">
        <Icon className="size-4" />
      </span>
    </div>
  );
}

function Dashboard() {
  const { t, locale } = useTranslation();
  const queryClient = useQueryClient();
  const { browser } = useBrowserInfo();
  const [dismissBusy, setDismissBusy] = useState<string | null>(null);
  const [clearProgressOpen, setClearProgressOpen] = useState(false);
  const [clearingProgress, setClearingProgress] = useState(false);
  const [heroIndex, setHeroIndex] = useState(0);
  const [heroPaused, setHeroPaused] = useState(false);

  const { data: stats } = useSuspenseQuery(statsQuery);
  const { data: trending } = useSuspenseQuery(trendingQuery(locale));
  const { data: latest } = useSuspenseQuery(latestQuery(locale));
  const { data: topRated } = useSuspenseQuery(topRatedQuery(locale));
  const { data: status } = useSuspenseQuery(statusQuery);
  const { data: history } = useSuspenseQuery(scopedHistoryQuery("cinema"));
  const { data: upcoming } = useQuery(upcomingQuery(locale));

  const spotlightItems = useMemo(() => trending.slice(0, 5), [trending]);
  const safeHeroIndex = spotlightItems.length > 0 ? heroIndex % spotlightItems.length : 0;
  const hero = spotlightItems[safeHeroIndex];

  useEffect(() => {
    if (spotlightItems.length <= 1 || heroPaused) return;
    const timer = window.setInterval(() => {
      setHeroIndex((prev) => (prev + 1) % spotlightItems.length);
    }, 9000);
    return () => window.clearInterval(timer);
  }, [spotlightItems.length, heroPaused]);

  const continueWatching = useMemo(() => {
    const items: WatchEntry[] = [];
    const seen = new Set<string>();
    for (const entry of history ?? []) {
      if (isAnimeSlug(entry.slug)) continue;
      if (entry.marker <= 0) continue;
      if (seen.has(entry.slug)) continue;
      seen.add(entry.slug);
      items.push(entry);
      if (items.length >= 8) break;
    }
    return items;
  }, [history]);

  const upcomingPreview = useMemo(() => (upcoming ?? []).slice(0, 6), [upcoming]);
  const quickGenres = locale === "en" ? QUICK_GENRES_EN : QUICK_GENRES_IT;
  const numberFmt = locale === "it" ? "it-IT" : "en-US";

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
        scopedHistoryQuery("cinema").queryKey,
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

  async function handleClearAllProgress() {
    setClearingProgress(true);
    const res = await clearMyProgress({ data: { scope: "cinema" } });
    setClearingProgress(false);
    setClearProgressOpen(false);
    if (res.ok) {
      clearLocalWatchMarkers("cinema");
      queryClient.setQueryData<typeof history>(
        scopedHistoryQuery("cinema").queryKey,
        (current) => current?.map((item) => ({ ...item, marker: 0 })) ?? null,
      );
      void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  function formatCountdown(daysUntil: number) {
    if (daysUntil <= 0) return t("upcoming_today");
    if (daysUntil === 1) return t("upcoming_tomorrow");
    return t("upcoming_inDays", { days: daysUntil });
  }

  return (
    <div className="min-w-0 space-y-8 md:space-y-10">
      <AdBlockPrompt browser={browser} />

      {hero ? (
        <section
          onMouseEnter={() => setHeroPaused(true)}
          onMouseLeave={() => setHeroPaused(false)}
          className="relative overflow-hidden rounded-2xl border border-primary/25 bg-card shadow-[0_24px_60px_-28px_rgba(99,102,241,0.35)]"
        >
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            {hero.backdropUrl ? (
              <img
                key={hero.slug}
                src={hero.backdropUrl}
                alt={`${hero.name} artwork`}
                className="h-full w-full object-cover opacity-50 transition-opacity duration-500"
              />
            ) : null}
            <div className="absolute inset-0 bg-gradient-to-r from-background via-background/85 to-background/35" />
            <div className="absolute inset-0 bg-hero-fade" />
            <div className="absolute -right-24 -top-24 size-72 rounded-full bg-primary/15 blur-3xl" />
          </div>

          <div className="relative grid gap-4 p-4 sm:gap-6 sm:p-7 md:grid-cols-[1fr_200px] md:items-end lg:grid-cols-[1fr_225px] lg:p-10">
            <div className="min-w-0 space-y-3 sm:space-y-4">
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 bg-primary/15 px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-primary backdrop-blur sm:px-3 sm:py-1 sm:text-xs">
                  <Sparkles className="size-3 sm:size-3.5" />
                  {t("dashboard_spotlight")}
                </span>
                <span className="rounded-full border border-border/80 bg-secondary/80 px-2 py-0.5 text-[11px] font-semibold text-foreground/90 sm:px-2.5 sm:text-xs">
                  {hero.type === "tv" ? t("dashboard_series") : t("dashboard_films")}
                </span>
                {hero.year > 0 ? (
                  <span className="rounded-full bg-secondary/80 px-2 py-0.5 text-[11px] text-muted-foreground sm:px-2.5 sm:text-xs">
                    {hero.year}
                  </span>
                ) : null}
                {hero.score > 0 ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-secondary/80 px-2 py-0.5 text-[11px] font-semibold text-primary sm:px-2.5 sm:text-xs">
                    <Star className="size-3 fill-current" />
                    {hero.score.toFixed(1)}
                  </span>
                ) : null}
                {hero.itaAvailable ? (
                  <span className="rounded-full border border-emerald-400/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300 sm:px-2.5 sm:text-xs">
                    {t("dashboard_itaBadge")}
                  </span>
                ) : null}
              </div>

              <h1 className="max-w-2xl break-words font-display text-2xl font-bold tracking-tight text-foreground sm:text-4xl lg:text-5xl">
                {hero.name}
              </h1>

              {hero.genres.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {hero.genres.slice(0, 4).map((genre) => (
                    <Link
                      key={genre}
                      to="/browse"
                      search={{ genre }}
                      className="rounded-md border border-border/80 bg-secondary/60 px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground sm:px-2.5 sm:text-xs"
                    >
                      {genre}
                    </Link>
                  ))}
                </div>
              ) : null}

              {hero.plot ? (
                <p className="line-clamp-2 max-w-2xl text-xs leading-relaxed text-muted-foreground sm:line-clamp-3 sm:text-base">
                  {hero.plot}
                </p>
              ) : null}

              <div className="flex flex-col gap-3 pt-1 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
                  <Button
                    asChild
                    className="h-10 flex-1 gap-2 px-4 text-sm shadow-[0_0_24px_-6px_rgba(99,102,241,0.8)] sm:h-11 sm:flex-initial sm:px-6"
                  >
                    <Link to="/watch/$id" params={{ id: hero.slug }} search={{ from: "/" }}>
                      <Play className="size-4 fill-current" />
                      {t("dashboard_watchNow")}
                    </Link>
                  </Button>
                  <Button
                    asChild
                    variant="outline"
                    className="h-10 flex-1 gap-2 bg-background/60 px-4 text-sm backdrop-blur sm:h-11 sm:flex-initial sm:px-6"
                  >
                    <Link to="/title/$id" params={{ id: hero.slug }} search={{ from: "/" }}>
                      <Info className="size-4" />
                      {t("dashboard_details")}
                    </Link>
                  </Button>
                </div>

                {spotlightItems.length > 1 ? (
                  <div className="flex items-center justify-center gap-2 sm:justify-end">
                    <button
                      type="button"
                      onClick={() =>
                        setHeroIndex(
                          (prev) => (prev - 1 + spotlightItems.length) % spotlightItems.length,
                        )
                      }
                      aria-label={t("dashboard_prevSlide")}
                      className="flex size-9 items-center justify-center rounded-full border border-border/80 bg-background/70 text-foreground backdrop-blur transition-colors hover:border-primary/60 hover:text-primary sm:size-8"
                    >
                      <ChevronLeft className="size-4" />
                    </button>
                    <div className="flex items-center gap-1.5">
                      {spotlightItems.map((item, idx) => (
                        <button
                          key={item.slug}
                          type="button"
                          onClick={() => setHeroIndex(idx)}
                          aria-label={item.name}
                          aria-current={idx === safeHeroIndex ? "true" : undefined}
                          className={`h-2 rounded-full transition-all sm:h-1.5 ${
                            idx === safeHeroIndex
                              ? "w-6 bg-primary"
                              : "w-2 bg-muted-foreground/40 hover:bg-muted-foreground/80 sm:w-1.5"
                          }`}
                        />
                      ))}
                    </div>
                    <button
                      type="button"
                      onClick={() => setHeroIndex((prev) => (prev + 1) % spotlightItems.length)}
                      aria-label={t("dashboard_nextSlide")}
                      className="flex size-9 items-center justify-center rounded-full border border-border/80 bg-background/70 text-foreground backdrop-blur transition-colors hover:border-primary/60 hover:text-primary sm:size-8"
                    >
                      <ChevronRight className="size-4" />
                    </button>
                  </div>
                ) : null}
              </div>
            </div>

            {hero.posterUrl ? (
              <Link
                to="/title/$id"
                params={{ id: hero.slug }}
                search={{ from: "/" }}
                className="group hidden overflow-hidden rounded-xl border border-border/80 bg-card shadow-2xl transition-transform duration-300 hover:-translate-y-1 hover:border-primary/60 md:block"
              >
                <img
                  src={hero.posterUrl}
                  alt={`${hero.name} poster`}
                  className="aspect-[2/3] w-full object-cover transition-transform duration-500 group-hover:scale-105"
                />
              </Link>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Quick actions & genre shortcuts */}
      <section aria-label={t("browse_genre")}>
        <ScrollableRow>
          <Link
            to="/browse"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary/40 bg-primary/10 px-3.5 py-1.5 text-xs font-semibold text-primary transition-colors hover:bg-primary/20"
          >
            <Compass className="size-3.5" />
            {t("dashboard_quickExplore")}
          </Link>
          <Link
            to="/search"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
          >
            <Search className="size-3.5" />
            {t("dashboard_quickSearch")}
          </Link>
          <Link
            to="/library"
            search={{ tab: "upcoming" }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/50 hover:text-primary"
          >
            <CalendarClock className="size-3.5" />
            {t("dashboard_quickUpcoming")}
          </Link>
          <span className="mx-1 h-5 w-px shrink-0 bg-border" aria-hidden="true" />
          {quickGenres.map((genre) => (
            <Link
              key={genre}
              to="/browse"
              search={{ genre }}
              className="shrink-0 rounded-full border border-border/80 bg-card/60 px-3.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/50 hover:bg-primary/10 hover:text-foreground"
            >
              {genre}
            </Link>
          ))}
        </ScrollableRow>
      </section>

      {continueWatching.length > 0 ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-xl font-semibold text-foreground">
              {t("dashboard_continueWatching")}
            </h2>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setClearProgressOpen(true)}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
                <span>{t("clear_actionBtn")}</span>
              </button>
              <Link
                to="/library"
                search={{ tab: "history" }}
                className="text-xs font-medium text-primary hover:underline"
              >
                {t("dashboard_viewAll")}
              </Link>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {continueWatching.map((entry) => {
              const runtimeMinutes = entry.title.runtime ?? 0;
              const pct =
                runtimeMinutes > 0
                  ? Math.min(
                      100,
                      Math.max(4, Math.round((entry.marker / (runtimeMinutes * 60)) * 100)),
                    )
                  : 35;
              const key = `${entry.slug}:${entry.season}:${entry.episode}`;
              return (
                <div
                  key={key}
                  className="group min-w-0 overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-primary/60"
                >
                  <Link
                    to="/watch/$id"
                    params={{ id: entry.slug }}
                    search={{
                      ...(entry.season > 0 || entry.episode > 0
                        ? { s: entry.season, e: entry.episode }
                        : {}),
                      from: "/",
                    }}
                    className="relative block aspect-video overflow-hidden bg-muted"
                  >
                    <img
                      src={entry.title.backdropUrl || entry.title.posterUrl}
                      alt={entry.title.name}
                      loading="lazy"
                      className="size-full object-cover transition-transform duration-500 group-hover:scale-105"
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent" />
                    {entry.season > 0 || entry.episode > 0 ? (
                      <span className="absolute left-2 top-2 rounded-md bg-background/85 px-2 py-0.5 text-[11px] font-semibold text-foreground backdrop-blur">
                        S{entry.season} E{entry.episode}
                      </span>
                    ) : null}
                    <span className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100">
                      <span className="flex size-11 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg">
                        <Play className="size-5 fill-current pl-0.5" />
                      </span>
                    </span>
                    <div className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
                      <div
                        className="h-full bg-primary transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </Link>
                  <div className="flex items-center justify-between gap-2 p-3">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/watch/$id"
                        params={{ id: entry.slug }}
                        search={{
                          ...(entry.season > 0 || entry.episode > 0
                            ? { s: entry.season, e: entry.episode }
                            : {}),
                          from: "/",
                        }}
                        className="block truncate text-sm font-semibold text-card-foreground hover:text-primary"
                      >
                        {entry.title.name}
                      </Link>
                      <p className="truncate text-[11px] text-muted-foreground">
                        {formatWatchPosition(entry.marker)} {t("watch_watched")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Link
                        to="/title/$id"
                        params={{ id: entry.slug }}
                        search={{ from: "/" }}
                        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        title={t("title_details")}
                        aria-label={t("title_details")}
                      >
                        <Info className="size-3.5" />
                      </Link>
                      <button
                        type="button"
                        disabled={dismissBusy === key}
                        onClick={() => void dismissContinue(entry)}
                        className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                        title={t("watch_removeProgress")}
                        aria-label={t("watch_removeProgress")}
                      >
                        <X className="size-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      {upcomingPreview.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex min-w-0 items-center gap-2 font-display text-lg font-semibold text-foreground sm:text-xl">
              <CalendarClock className="size-5 shrink-0 text-primary" />
              <span className="truncate">{t("dashboard_upcomingPreview")}</span>
            </h2>
            <Link
              to="/library"
              search={{ tab: "upcoming" }}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("dashboard_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {upcomingPreview.map((item) => (
              <Link
                key={`${item.type}-${item.id}-${item.season}-${item.episode}`}
                to="/title/$id"
                params={{ id: item.slug }}
                search={{ from: "/" }}
                className="group flex items-center gap-3 overflow-hidden rounded-xl border border-border/80 bg-card p-2.5 transition-colors hover:border-primary/60"
              >
                <img
                  src={item.posterUrl || item.backdropUrl}
                  alt={item.name}
                  loading="lazy"
                  className="h-16 w-11 shrink-0 rounded-md object-cover"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                      {formatCountdown(item.daysUntil)}
                    </span>
                    <span className="text-[11px] text-muted-foreground">{item.airDate}</span>
                  </div>
                  <p className="truncate text-sm font-semibold text-card-foreground transition-colors group-hover:text-primary">
                    {item.name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {item.type === "tv" && item.season > 0
                      ? `S${item.season} E${item.episode}${item.episodeName ? ` · ${item.episodeName}` : ""}`
                      : t("titlecard_film")}
                  </p>
                </div>
              </Link>
            ))}
          </div>
        </section>
      ) : null}

      <section className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
        <StatCard
          label={t("dashboard_titles")}
          value={stats.totalTitles.toLocaleString(numberFmt)}
          icon={Library}
        />
        <StatCard
          label={t("dashboard_films")}
          value={stats.movies.toLocaleString(numberFmt)}
          icon={Film}
        />
        <StatCard
          label={t("dashboard_series")}
          value={stats.series.toLocaleString(numberFmt)}
          icon={Tv}
        />
        <StatCard label={t("dashboard_avgScore")} value={stats.averageScore} icon={Star} />
      </section>

      <section className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 font-display text-lg font-semibold text-foreground sm:text-xl">
            <Flame className="size-5 shrink-0 text-primary" />
            <span className="truncate">{t("dashboard_trending")}</span>
          </h2>
          <Link
            to="/browse"
            search={{ sort: "popularity" }}
            className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            {t("dashboard_viewAll")}
            <ChevronRight className="size-3.5" />
          </Link>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 md:grid-cols-4 lg:grid-cols-5">
          {trending.slice(0, 10).map((item, idx) => (
            <TitleCard key={`${item.type}-${item.id}`} title={item} rank={idx + 1} />
          ))}
        </div>
      </section>

      <section className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 font-display text-lg font-semibold text-foreground sm:text-xl">
            <Clapperboard className="size-5 shrink-0 text-primary" />
            <span className="truncate">{t("dashboard_nowPlaying")}</span>
          </h2>
          <Link
            to="/browse"
            search={{ sort: "newest" }}
            className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            {t("dashboard_viewAll")}
            <ChevronRight className="size-3.5" />
          </Link>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 md:grid-cols-4 lg:grid-cols-5">
          {latest.slice(0, 10).map((item) => (
            <TitleCard key={`${item.type}-${item.id}`} title={item} />
          ))}
        </div>
      </section>

      {topRated.length > 0 ? (
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex min-w-0 items-center gap-2 font-display text-lg font-semibold text-foreground sm:text-xl">
              <Award className="size-5 shrink-0 text-primary" />
              <span className="truncate">{t("dashboard_topRated")}</span>
            </h2>
            <Link
              to="/browse"
              search={{ sort: "rating" }}
              className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("dashboard_viewAll")}
              <ChevronRight className="size-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 md:grid-cols-4 lg:grid-cols-5">
            {topRated.slice(0, 10).map((item, idx) => (
              <TitleCard key={`${item.type}-${item.id}`} title={item} rank={idx + 1} />
            ))}
          </div>
        </section>
      ) : null}

      {!status.live ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground">
          {t("dashboard_sampleNotice")}
        </p>
      ) : null}

      <AlertDialog open={clearProgressOpen} onOpenChange={setClearProgressOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("clear_progressTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("clear_progressDesc")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("misc_cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={clearingProgress}
              onClick={() => void handleClearAllProgress()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {clearingProgress ? t("misc_loading") : t("clear_confirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
