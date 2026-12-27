import { createFileRoute, Link } from "@tanstack/react-router";
import { Film, Tv, Star, Library, Play, X, Info, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useQueryClient, useSuspenseQuery, queryOptions } from "@tanstack/react-query";
import { useTranslation } from "@/lib/i18n-hook";
import { TitleCard } from "@/components/TitleCard";
import { AdBlockPrompt, useAdBlockPrompt } from "@/components/AdBlockPrompt";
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
import { useBrowserInfo } from "@/hooks/use-browser-info";
import { historyQuery, profileStatsQuery, scopedHistoryQuery } from "@/lib/auth/queries";
import type { WatchEntry } from "@/lib/auth/types";
import { isAnimeSlug } from "@/lib/anime/types";
import {
  clearLocalWatchMarkers,
  clearMyProgress,
  formatWatchPosition,
  removeWatchMarker,
} from "@/lib/library.functions";
import { getLatest, getSourceStatus, getStats, getTrending } from "@/lib/streaming.functions";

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
const statusQuery = queryOptions({
  queryKey: ["source-status"],
  queryFn: () => getSourceStatus(),
});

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
    <div className="rounded-xl border border-border bg-card p-5">
      <div className="flex items-center justify-between">
        <p className="text-xs uppercase tracking-widest text-muted-foreground">{label}</p>
        <Icon className="size-4 text-primary" />
      </div>
      <p className="mt-3 font-display text-3xl font-semibold text-card-foreground">{value}</p>
    </div>
  );
}

function Dashboard() {
  const { t, locale } = useTranslation();
  const queryClient = useQueryClient();
  const { browser, adblockActive } = useBrowserInfo();
  const adBlockPrompt = useAdBlockPrompt({ browser, adblockActive });
  const [dismissBusy, setDismissBusy] = useState<string | null>(null);
  const [clearProgressOpen, setClearProgressOpen] = useState(false);
  const [clearingProgress, setClearingProgress] = useState(false);

  const { data: stats } = useSuspenseQuery(statsQuery);
  const { data: trending } = useSuspenseQuery(trendingQuery(locale));
  const { data: latest } = useSuspenseQuery(latestQuery(locale));
  const { data: status } = useSuspenseQuery(statusQuery);
  const { data: history } = useSuspenseQuery(scopedHistoryQuery("cinema"));
  const hero = trending[0];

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

  async function dismissContinue(entry: WatchEntry) {
    const key = `${entry.slug}:${entry.season}:${entry.episode}`;
    setDismissBusy(key);
    const res = await removeWatchMarker({
      data: { slug: entry.slug, season: entry.season, episode: entry.episode },
    });
    setDismissBusy(null);
    if (res.ok) {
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

  return (
    <div className="min-w-0 space-y-8 md:space-y-12">
      {adBlockPrompt.shouldShow ? <AdBlockPrompt browser={adBlockPrompt.info.browser} /> : null}

      {hero ? (
        <section className="relative flex min-h-[260px] items-end overflow-hidden rounded-2xl border border-border md:min-h-[340px]">
          <img
            src={hero.backdropUrl}
            alt={`${hero.name} artwork`}
            className="absolute inset-0 size-full object-cover"
          />
          <div className="absolute inset-0 bg-hero-fade" />
          <div className="relative z-10 w-full min-w-0 space-y-2.5 p-4 md:space-y-3 md:p-6">
            <p className="text-xs uppercase tracking-[0.3em] text-primary">
              {t("dashboard_trending")}
            </p>
            <h1 className="max-w-xl break-words font-display text-2xl font-semibold text-foreground sm:text-3xl md:text-4xl">
              {hero.name}
            </h1>
            <p className="max-w-lg text-xs text-muted-foreground sm:text-sm">
              {[
                hero.year || null,
                ...hero.genres,
                hero.type === "tv" ? t("dashboard_series") : t("dashboard_films"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            <Link
              to="/title/$id"
              params={{ id: hero.slug }}
              search={{ from: "/" }}
              className="inline-flex rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
            >
              {t("dashboard_viewAll")}
            </Link>
          </div>
        </section>
      ) : null}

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

      <section className="grid gap-4 sm:grid-cols-2">
        <StatCard label={t("dashboard_titles")} value={stats.totalTitles} icon={Library} />
        <StatCard label={t("dashboard_films")} value={stats.movies} icon={Film} />
        <StatCard label={t("dashboard_series")} value={stats.series} icon={Tv} />
        <StatCard label={t("dashboard_avgScore")} value={stats.averageScore} icon={Star} />
      </section>

      <section className="space-y-4">
        <h2 className="font-display text-xl font-semibold text-foreground">
          {t("dashboard_trending")}
        </h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {trending.slice(0, 5).map((t) => (
            <TitleCard key={t.id} title={t} />
          ))}
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="font-display text-xl font-semibold text-foreground">
          {t("dashboard_recentlyAdded")}
        </h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {latest.slice(0, 5).map((t) => (
            <TitleCard key={t.id} title={t} />
          ))}
        </div>
      </section>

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
