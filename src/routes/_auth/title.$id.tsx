import { Link, createFileRoute, notFound, useRouter } from "@tanstack/react-router";
import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  CalendarClock,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  Eye,
  Film,
  ListPlus,
  Play,
  Plus,
  Star,
  Trash2,
  Tv,
  User,
} from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod";
import { useTranslation } from "@/lib/i18n-hook";

import {
  customListsQuery,
  historyQuery,
  libraryQuery,
  profileStatsQuery,
  scopedCustomListsQuery,
  scopedHistoryQuery,
  scopedLibraryQuery,
  watchedQuery,
} from "@/lib/auth/queries";
import {
  addToCustomList,
  addToLibrary,
  createCustomList,
  formatWatchPosition,
  markWatched,
  removeFromCustomList,
  removeFromLibrary,
  removeLocalWatchMarker,
  removeWatchMarker,
  setSeasonWatched,
  unmarkWatched,
} from "@/lib/library.functions";
import { ScrollableRow } from "@/components/ScrollableRow";
import { TitleCard } from "@/components/TitleCard";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { sanitizeBackTarget } from "@/lib/navigation";
import { getTitle } from "@/lib/streaming.functions";

function toYoutubeEmbedUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    let videoId: string | null = null;
    if (host === "youtube.com" || host === "m.youtube.com") {
      videoId = parsed.searchParams.get("v");
    } else if (host === "youtu.be") {
      videoId = parsed.pathname.slice(1).split("/")[0] || null;
    }
    if (!videoId || !/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) return null;
    return `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1`;
  } catch {
    return null;
  }
}

function formatIsoDate(iso: string | null | undefined, locale: "it" | "en"): string | null {
  if (!iso) return null;
  const parsed = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-US", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

function formatMoney(amount: number | undefined, locale: "it" | "en"): string | null {
  if (!amount || amount <= 0) return null;
  return new Intl.NumberFormat(locale === "it" ? "it-IT" : "en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(amount);
}

function formatLanguageCode(code: string | undefined, locale: "it" | "en"): string | null {
  if (!code) return null;
  try {
    const dn = new Intl.DisplayNames([locale === "it" ? "it-IT" : "en-US"], { type: "language" });
    const label = dn.of(code);
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : code.toUpperCase();
  } catch {
    return code.toUpperCase();
  }
}

const titleSearchSchema = z.object({
  from: z.string().max(500).optional(),
});

const titleQuery = (id: string, lang: "it" | "en") =>
  queryOptions({
    queryKey: ["title", id, lang],
    queryFn: () => getTitle({ data: { id, lang } }),
  });

export const Route = createFileRoute("/_auth/title/$id")({
  validateSearch: (search: Record<string, unknown>) => {
    const parsed = titleSearchSchema.safeParse(search);
    if (!parsed.success) return {};
    const from = sanitizeBackTarget(parsed.data.from);
    return from ? { from } : {};
  },
  loader: async ({ context, params }) => {
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    const [title] = await Promise.all([
      context.queryClient.ensureQueryData(titleQuery(params.id, lang)),
      context.queryClient.ensureQueryData(scopedLibraryQuery("cinema")),
      context.queryClient.ensureQueryData(scopedHistoryQuery("cinema")),
      context.queryClient.ensureQueryData(watchedQuery),
      context.queryClient.ensureQueryData(scopedCustomListsQuery("cinema")),
    ]);
    if (!title) throw notFound();
    return { name: title.name, plot: title.plot };
  },
  head: ({ loaderData }) => {
    if (!loaderData) {
      return {
        meta: [
          { title: "Title unavailable - StreamApp - Rdn" },
          { name: "robots", content: "noindex" },
        ],
      };
    }
    const t = `${loaderData.name} - StreamApp - Rdn`;
    return {
      meta: [
        { title: t },
        { name: "description", content: loaderData.plot.slice(0, 155) },
        { property: "og:title", content: t },
        { property: "og:description", content: loaderData.plot.slice(0, 155) },
      ],
    };
  },
  component: TitlePage,
});

function TitlePage() {
  const { id } = Route.useParams();
  const { from } = Route.useSearch();
  const safeFrom = sanitizeBackTarget(from);
  const router = useRouter();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { t, locale } = useTranslation();
  const { data } = useSuspenseQuery(titleQuery(id, locale));
  const { data: library } = useSuspenseQuery(scopedLibraryQuery("cinema"));
  const { data: history } = useSuspenseQuery(scopedHistoryQuery("cinema"));
  const { data: watchedList } = useSuspenseQuery(watchedQuery);
  const { data: customLists } = useSuspenseQuery(scopedCustomListsQuery("cinema"));
  const [season, setSeason] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trailerOpen, setTrailerOpen] = useState(false);
  const [activeTrailerIdx, setActiveTrailerIdx] = useState(0);
  const [listsOpen, setListsOpen] = useState(false);
  const [newListName, setNewListName] = useState("");
  const [listBusy, setListBusy] = useState(false);
  const [watchedBusy, setWatchedBusy] = useState<string | null>(null);

  const titleSlug = data?.slug ?? "";
  const watchedSet = useMemo(() => {
    const set = new Set<string>();
    for (const item of watchedList ?? []) {
      if (item.slug === titleSlug) {
        set.add(`${item.season}:${item.episode}`);
      }
    }
    return set;
  }, [watchedList, titleSlug]);

  if (!data) return null;

  const title = data;
  const trailerList =
    data.trailers && data.trailers.length > 0
      ? data.trailers
      : data.trailerUrl
        ? [{ name: t("title_trailer"), type: "Trailer", key: "primary", url: data.trailerUrl }]
        : [];
  const safeTrailerIdx =
    trailerList.length > 0 ? Math.min(activeTrailerIdx, trailerList.length - 1) : 0;
  const activeTrailer = trailerList[safeTrailerIdx];
  const trailerEmbedUrl = toYoutubeEmbedUrl(activeTrailer?.url ?? data.trailerUrl);

  const collectionParts = data.collection?.parts ?? [];
  const recommendations = data.recommendations ?? [];
  const castPeople = data.castPeople ?? [];
  const directors = data.directors ?? [];
  const saved = library?.some((item) => item.slug === title.slug) ?? false;
  const movieWatched = title.type === "movie" && watchedSet.has("0:0");
  const listsContainingCount =
    customLists?.filter((list) => list.items.some((i) => i.slug === title.slug)).length ?? 0;
  const currentTitlePath = `/title/${id}${safeFrom ? `?from=${encodeURIComponent(safeFrom)}` : ""}`;

  // Entries in the watch history for this title (any season/episode).
  const myHistory = history?.filter((h) => h.slug === title.slug && h.marker > 0) ?? [];
  const primaryResume = myHistory[0];

  const showOriginalTitle =
    Boolean(data.originalTitle) &&
    data.originalTitle!.trim().toLowerCase() !== data.name.trim().toLowerCase();

  function formatStatusLabel(): string {
    if (title.type === "tv" && title.tvStatus) {
      switch (title.tvStatus) {
        case "Returning Series":
          return t("title_statusReturning");
        case "Ended":
          return t("title_statusEnded");
        case "Canceled":
          return t("title_statusCanceled");
        case "In Production":
          return t("title_statusInProduction");
        case "Planned":
          return t("title_statusPlanned");
        default:
          return title.tvStatus;
      }
    }
    if (title.status === "Series") return t("title_statusSeries");
    if (title.status === "Released") return t("title_statusReleased");
    return title.status;
  }

  function formatDaysUntil(days: number): string {
    if (days <= 0) return t("upcoming_today").toLowerCase();
    if (days === 1) return t("upcoming_tomorrow").toLowerCase();
    return t("upcoming_inDays", { days }).toLowerCase();
  }

  async function toggleSave() {
    setBusy(true);
    setError(null);
    try {
      const result = saved
        ? await removeFromLibrary({ data: { slug: title.slug } })
        : await addToLibrary({ data: { slug: title.slug, title } });
      setBusy(false);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: libraryQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    } catch (e) {
      setBusy(false);
      setError(String(e));
    }
  }

  async function toggleWatchedItem(sNum: number, epNum: number, durationMinutes: number) {
    const key = `${sNum}:${epNum}`;
    const already = watchedSet.has(key);
    setWatchedBusy(key);
    setError(null);
    try {
      const result = already
        ? await unmarkWatched({ data: { slug: title.slug, season: sNum, episode: epNum } })
        : await markWatched({
            data: { slug: title.slug, season: sNum, episode: epNum, durationMinutes },
          });
      setWatchedBusy(null);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    } catch (e) {
      setWatchedBusy(null);
      setError(String(e));
    }
  }

  async function toggleSeasonWatched(sNum: number, eps: { number: number; duration: number }[]) {
    if (eps.length === 0) return;
    const allDone = eps.every((ep) => watchedSet.has(`${sNum}:${ep.number}`));
    const durations = eps.map((ep) => ep.duration).filter((d) => d > 0);
    const avgDuration =
      durations.length > 0
        ? Math.round(durations.reduce((acc, v) => acc + v, 0) / durations.length)
        : Math.round(title.runtime || 0);
    setWatchedBusy(`season:${sNum}`);
    setError(null);
    try {
      const result = await setSeasonWatched({
        data: {
          slug: title.slug,
          season: sNum,
          episodes: eps.map((ep) => ep.number),
          watched: !allDone,
          durationMinutes: avgDuration,
        },
      });
      setWatchedBusy(null);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    } catch (e) {
      setWatchedBusy(null);
      setError(String(e));
    }
  }

  async function toggleInCustomList(listId: number, inList: boolean) {
    setListBusy(true);
    setError(null);
    const result = inList
      ? await removeFromCustomList({ data: { listId, slug: title.slug } })
      : await addToCustomList({ data: { listId, slug: title.slug, title } });
    setListBusy(false);
    if (!result.ok) {
      setError(result.message);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  async function handleCreateListAndAdd(ev: React.FormEvent) {
    ev.preventDefault();
    const trimmed = newListName.trim();
    if (!trimmed) return;
    setListBusy(true);
    setError(null);
    const created = await createCustomList({
      data: { name: trimmed, description: "", scope: "cinema" },
    });
    if (!created.ok) {
      setListBusy(false);
      setError(created.message);
      return;
    }
    const added = await addToCustomList({
      data: { listId: created.data.id, slug: title.slug, title },
    });
    setListBusy(false);
    if (!added.ok) {
      setError(added.message);
    } else {
      setNewListName("");
    }
    void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
    void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
  }

  async function removeProgress(seasonNum: number, episodeNum: number) {
    setBusy(true);
    setError(null);
    try {
      const result = await removeWatchMarker({
        data: { slug: title.slug, season: seasonNum, episode: episodeNum },
      });
      setBusy(false);
      if (!result.ok) {
        setError(t("watch_removeProgressError"));
        return;
      }
      removeLocalWatchMarker(title.slug, seasonNum, episodeNum);
      queryClient.setQueryData<typeof history>(
        scopedHistoryQuery("cinema").queryKey,
        (current) =>
          current?.map((entry) =>
            entry.slug === title.slug && entry.season === seasonNum && entry.episode === episodeNum
              ? { ...entry, marker: 0 }
              : entry,
          ) ?? null,
      );
      void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
    } catch (e) {
      setBusy(false);
      setError(String(e));
    }
  }

  const activeSeason = data.seasons.some((s) => s.number === season)
    ? season
    : (data.seasons[0]?.number ?? 1);
  const current = data.seasons.find((s) => s.number === activeSeason);
  const currentEpisodes = current?.episodes ?? [];
  const seasonWatchedCount = currentEpisodes.filter((ep) =>
    watchedSet.has(`${activeSeason}:${ep.number}`),
  ).length;
  const allSeasonWatched =
    currentEpisodes.length > 0 && seasonWatchedCount === currentEpisodes.length;
  const seasonProgressPct =
    currentEpisodes.length > 0
      ? Math.round((seasonWatchedCount / currentEpisodes.length) * 100)
      : 0;

  const formattedReleaseDate = formatIsoDate(data.releaseDate, locale);
  const formattedBudget = formatMoney(data.budget, locale);
  const formattedRevenue = formatMoney(data.revenue, locale);
  const formattedLanguage = formatLanguageCode(data.originalLanguage, locale);
  const originText = [...(data.originCountries ?? []), formattedLanguage]
    .filter(Boolean)
    .join(" · ");

  const safeImdbId = data.imdbId && /^tt\d{5,12}$/.test(data.imdbId) ? data.imdbId : null;

  const primaryWatchSearch = {
    ...(primaryResume && (primaryResume.season > 0 || primaryResume.episode > 0)
      ? { s: primaryResume.season, e: primaryResume.episode }
      : {}),
    ...(safeFrom ? { from: safeFrom } : {}),
  };

  const primaryWatchLabel = primaryResume
    ? primaryResume.season > 0 || primaryResume.episode > 0
      ? t("title_resumeEpisode", {
          season: primaryResume.season,
          episode: primaryResume.episode,
          time: formatWatchPosition(primaryResume.marker),
        })
      : t("title_resumeMovie", { time: formatWatchPosition(primaryResume.marker) })
    : data.type === "tv"
      ? t("watch_nowPlaying")
      : t("title_episode");

  return (
    <div className="min-w-0 space-y-6">
      <button
        type="button"
        onClick={() => {
          if (safeFrom) {
            void router.navigate({ href: safeFrom });
          } else {
            void navigate({ to: "/browse" });
          }
        }}
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        <span>{t("nav_back")}</span>
      </button>

      <section className="relative flex min-h-[300px] items-end overflow-hidden rounded-2xl border border-border sm:min-h-[360px] md:min-h-[420px]">
        <img
          src={data.backdropUrl}
          alt={`${data.name} artwork`}
          className="absolute inset-0 size-full object-cover"
        />
        <div className="absolute inset-0 bg-gradient-to-r from-background/95 via-background/70 to-background/30" />
        <div className="absolute inset-0 bg-hero-fade" />
        <div className="relative z-10 flex w-full min-w-0 flex-wrap items-end gap-4 p-4 sm:gap-6 sm:p-6 md:p-10">
          {data.posterUrl ? (
            <img
              src={data.posterUrl}
              alt={`${data.name} poster`}
              className="hidden w-36 shrink-0 rounded-xl border border-border/80 shadow-2xl md:block"
            />
          ) : null}
          <div className="min-w-0 flex-1 space-y-2.5">
            <div className="space-y-1">
              <h1 className="break-words font-display text-2xl font-bold text-foreground sm:text-3xl md:text-4xl">
                {data.name}
              </h1>
              {showOriginalTitle ? (
                <p className="text-xs font-medium text-muted-foreground sm:text-sm">
                  {data.originalTitle}
                </p>
              ) : null}
              {data.tagline ? (
                <p className="text-sm italic text-primary/90">“{data.tagline}”</p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-muted-foreground sm:text-sm">
              {data.score > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-secondary/80 px-2.5 py-0.5 font-semibold text-primary">
                  <Star className="size-3.5 fill-current" />
                  {data.score.toFixed(1)}
                </span>
              ) : null}
              {data.year > 0 ? <span>{data.year}</span> : null}
              {data.runtime > 0 ? (
                <span className="inline-flex items-center gap-1">
                  <Clock className="size-3.5" />
                  {data.runtime} min
                </span>
              ) : null}
              {data.certification ? (
                <span className="rounded border border-border/90 bg-background/70 px-1.5 py-0.5 text-[11px] font-semibold text-foreground">
                  {data.certification}
                </span>
              ) : null}
              <span className="rounded border border-border px-1.5 py-0.5 text-[11px]">
                {data.quality}
              </span>
              {data.itaAvailable ? (
                <span className="rounded border border-emerald-400/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                  {t("dashboard_itaBadge")}
                </span>
              ) : null}
              <span>{formatStatusLabel()}</span>
            </div>

            {data.genres.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {data.genres.map((genre) => (
                  <Link
                    key={genre}
                    to="/browse"
                    search={{ genre }}
                    className="rounded-md border border-border/80 bg-background/60 px-2 py-0.5 text-xs text-muted-foreground backdrop-blur transition-colors hover:border-primary/50 hover:text-foreground"
                  >
                    {genre}
                  </Link>
                ))}
              </div>
            ) : null}

            <div className="mt-3 flex flex-wrap items-center gap-2 pt-1 sm:gap-3">
              <Link
                to="/watch/$id"
                params={{ id }}
                search={primaryWatchSearch}
                className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-[0_0_22px_-6px_rgba(99,102,241,0.8)] transition-colors hover:bg-primary/90 sm:w-auto sm:px-5"
              >
                <Play className="size-4 shrink-0 fill-current" />
                <span className="truncate">{primaryWatchLabel}</span>
              </Link>
              <button
                type="button"
                onClick={() => void toggleSave()}
                disabled={busy}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border bg-background/70 px-3 py-1.5 text-xs font-medium text-foreground backdrop-blur transition-colors hover:border-primary/60 disabled:opacity-60 sm:gap-2 sm:px-4 sm:py-2 sm:text-sm"
              >
                {saved ? <Check className="size-4" /> : <Plus className="size-4" />}
                {saved ? t("title_inLibrary") : t("title_addToLibrary")}
              </button>
              <button
                type="button"
                onClick={() => setListsOpen(true)}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border bg-background/70 px-3 py-1.5 text-xs font-medium text-foreground backdrop-blur transition-colors hover:border-primary/60 sm:gap-2 sm:px-4 sm:py-2 sm:text-sm"
              >
                <ListPlus className="size-4" />
                <span>{t("lists_addToList")}</span>
                {listsContainingCount > 0 ? (
                  <span className="rounded-full bg-primary/20 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                    {listsContainingCount}
                  </span>
                ) : null}
              </button>
              {data.type === "movie" ? (
                <button
                  type="button"
                  onClick={() => void toggleWatchedItem(0, 0, Math.round(data.runtime || 0))}
                  disabled={watchedBusy === "0:0"}
                  className={`inline-flex min-h-9 items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium backdrop-blur transition-colors disabled:opacity-60 sm:gap-2 sm:px-4 sm:py-2 sm:text-sm ${
                    movieWatched
                      ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-400 hover:bg-emerald-500/20"
                      : "border-border bg-background/70 text-foreground hover:border-primary/60"
                  }`}
                >
                  {movieWatched ? <CheckCircle2 className="size-4" /> : <Eye className="size-4" />}
                  {movieWatched ? t("watched_marked") : t("watched_markMovie")}
                </button>
              ) : null}
              {trailerEmbedUrl ? (
                <button
                  type="button"
                  onClick={() => {
                    setActiveTrailerIdx(0);
                    setTrailerOpen(true);
                  }}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-md border border-border bg-background/70 px-3 py-1.5 text-xs font-medium text-foreground backdrop-blur transition-colors hover:border-primary/60 sm:gap-2 sm:px-4 sm:py-2 sm:text-sm"
                >
                  <Film className="size-4" />
                  {trailerList.length > 1
                    ? t("title_moreVideos", { count: trailerList.length })
                    : t("title_trailer")}
                </button>
              ) : null}
            </div>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </div>
        </div>
      </section>

      {data.nextEpisodeToAir ? (
        <section className="flex flex-col gap-2.5 rounded-xl border border-primary/35 bg-primary/10 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4">
          <div className="flex min-w-0 items-start gap-3 sm:items-center">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/20 text-primary">
              <CalendarClock className="size-4" />
            </span>
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-primary sm:text-xs">
                {t("title_nextEpisode")}
              </p>
              <p className="line-clamp-2 text-xs font-medium text-foreground sm:truncate sm:text-sm">
                {t("title_nextEpisodeAir", {
                  season: data.nextEpisodeToAir.season,
                  episode: data.nextEpisodeToAir.episode,
                  when: formatDaysUntil(data.nextEpisodeToAir.daysUntil),
                })}
                {data.nextEpisodeToAir.name ? ` · ${data.nextEpisodeToAir.name}` : ""}
              </p>
            </div>
          </div>
          <span className="w-fit shrink-0 rounded-full border border-primary/30 bg-background/70 px-3 py-1 text-xs font-semibold text-foreground">
            {formatIsoDate(data.nextEpisodeToAir.airDate, locale) ?? data.nextEpisodeToAir.airDate}
          </span>
        </section>
      ) : null}

      {/* Resume markers for this title */}
      {myHistory.length > 0 ? (
        <section className="rounded-xl border border-border bg-card p-4">
          <h2 className="mb-3 font-display text-base font-semibold text-foreground">
            {t("watch_resumeTitle")}
          </h2>
          <ul className="space-y-2">
            {myHistory.map((entry) => (
              <li
                key={`${entry.slug}:${entry.season}:${entry.episode}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 sm:gap-3"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-card-foreground">
                    {entry.season > 0 || entry.episode > 0
                      ? `S${entry.season} E${entry.episode}`
                      : entry.title.name}
                  </p>
                  {entry.marker > 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {formatWatchPosition(entry.marker)} {t("watch_watched")} —{" "}
                      {t("watch_resumeSub")}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <Link
                    to="/watch/$id"
                    params={{ id }}
                    search={{
                      ...(entry.season > 0 || entry.episode > 0
                        ? { s: entry.season, e: entry.episode }
                        : {}),
                      ...(safeFrom ? { from: safeFrom } : {}),
                    }}
                    className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                  >
                    <Play className="size-3 fill-current" />
                    {t("watch_resume")}
                  </Link>
                  <button
                    type="button"
                    onClick={() => void removeProgress(entry.season, entry.episode)}
                    disabled={busy}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive disabled:opacity-60"
                    title={t("watch_removeProgress")}
                  >
                    <Trash2 className="size-3.5" />
                    {t("watch_removeProgress")}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="grid gap-8 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <div className="space-y-3">
            <h2 className="font-display text-lg font-semibold text-foreground">
              {t("title_synopsis")}
            </h2>
            <p className="break-words text-sm leading-relaxed text-muted-foreground">
              {data.plot || t("title_castUnavailable")}
            </p>
          </div>

          {directors.length > 0 || castPeople.length > 0 ? (
            <div className="space-y-4">
              {directors.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {data.type === "tv" ? t("title_creator") : t("title_director")}
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {directors.map((person) => (
                      <Link
                        key={person.id}
                        to="/person/$id"
                        params={{ id: String(person.id) }}
                        search={{ from: currentTitlePath }}
                        className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-card-foreground transition-colors hover:border-primary/60 hover:text-primary"
                      >
                        {person.profileUrl ? (
                          <img
                            src={person.profileUrl}
                            alt={person.name}
                            loading="lazy"
                            className="size-6 rounded-full object-cover"
                          />
                        ) : (
                          <User className="size-4 text-muted-foreground" />
                        )}
                        <span>{person.name}</span>
                      </Link>
                    ))}
                  </div>
                </div>
              ) : null}

              {castPeople.length > 0 ? (
                <div className="space-y-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("title_cast")}
                  </h3>
                  <div className="grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 sm:grid-cols-3">
                    {castPeople.slice(0, 12).map((person) => (
                      <Link
                        key={person.id}
                        to="/person/$id"
                        params={{ id: String(person.id) }}
                        search={{ from: currentTitlePath }}
                        className="group flex items-center gap-2.5 rounded-xl border border-border/80 bg-card/70 p-2 transition-colors hover:border-primary/60"
                      >
                        {person.profileUrl ? (
                          <img
                            src={person.profileUrl}
                            alt={person.name}
                            loading="lazy"
                            className="size-9 shrink-0 rounded-full object-cover sm:size-10"
                          />
                        ) : (
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground sm:size-10">
                            <User className="size-4" />
                          </span>
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-semibold text-card-foreground transition-colors group-hover:text-primary">
                            {person.name}
                          </p>
                          {person.character ? (
                            <p className="truncate text-[11px] text-muted-foreground">
                              {person.character}
                            </p>
                          ) : null}
                        </div>
                      </Link>
                    ))}
                  </div>
                </div>
              ) : data.cast.length > 0 ? (
                <div className="space-y-1.5">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("title_cast")}
                  </h3>
                  <p className="text-sm text-muted-foreground">{data.cast.join(", ")}</p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <aside className="min-w-0 space-y-4 rounded-xl border border-border/80 bg-card/70 p-4 sm:p-5">
          <h2 className="font-display text-lg font-semibold text-foreground">
            {t("title_details")}
          </h2>
          <dl className="space-y-2.5 text-xs sm:space-y-3 sm:text-sm">
            <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
              <dt className="shrink-0 text-muted-foreground">{t("title_type")}</dt>
              <dd className="text-right font-medium">
                {data.type === "tv" ? t("dashboard_series") : t("dashboard_films")}
              </dd>
            </div>
            {formattedReleaseDate ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_releaseDate")}</dt>
                <dd className="text-right">{formattedReleaseDate}</dd>
              </div>
            ) : null}
            {data.certification ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_certification")}</dt>
                <dd className="text-right font-semibold">{data.certification}</dd>
              </div>
            ) : null}
            {data.type === "tv" && (data.seasonsCount || data.episodesCount) ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_seasonsEpisodes")}</dt>
                <dd className="text-right">
                  {[
                    data.seasonsCount
                      ? `${data.seasonsCount} ${data.seasonsCount === 1 ? t("title_season") : t("title_seasons")}`
                      : null,
                    data.episodesCount ? `${data.episodesCount} ${t("title_episodes")}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </dd>
              </div>
            ) : null}
            {data.itaAvailable ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_itaAvailable")}</dt>
                <dd className="text-right font-semibold text-emerald-400">{t("title_itaYes")}</dd>
              </div>
            ) : null}
            {data.studios && data.studios.length > 0 ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">
                  {data.type === "tv" ? t("title_networks") : t("title_studios")}
                </dt>
                <dd className="min-w-0 break-words text-right">{data.studios.join(", ")}</dd>
              </div>
            ) : null}
            {originText ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_origin")}</dt>
                <dd className="min-w-0 break-words text-right">{originText}</dd>
              </div>
            ) : null}
            {formattedBudget ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_budget")}</dt>
                <dd className="text-right tabular-nums">{formattedBudget}</dd>
              </div>
            ) : null}
            {formattedRevenue ? (
              <div className="flex justify-between gap-4 border-b border-border/70 pb-2">
                <dt className="shrink-0 text-muted-foreground">{t("title_revenue")}</dt>
                <dd className="text-right tabular-nums">{formattedRevenue}</dd>
              </div>
            ) : null}
            <div className="flex justify-between gap-4 pb-1">
              <dt className="shrink-0 text-muted-foreground">{t("title_genres")}</dt>
              <dd className="min-w-0 break-words text-right">{data.genres.join(", ")}</dd>
            </div>
          </dl>

          {safeImdbId ? (
            <a
              href={`https://www.imdb.com/title/${safeImdbId}/`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-background/70 px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:border-primary/60 hover:text-primary"
            >
              <span>{t("title_imdbLink")}</span>
              <ExternalLink className="size-3.5" />
            </a>
          ) : null}
        </aside>
      </section>

      {data.seasons.length > 0 ? (
        <section className="space-y-4">
          <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <ScrollableRow className="min-w-0 flex-1">
              {data.seasons.map((s) => (
                <button
                  key={s.number}
                  type="button"
                  onClick={() => setSeason(s.number)}
                  className={`shrink-0 rounded-full border px-4 py-1.5 text-xs font-medium transition-colors ${
                    activeSeason === s.number
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border text-muted-foreground hover:border-primary/50"
                  }`}
                >
                  {s.name}
                </button>
              ))}
            </ScrollableRow>

            {currentEpisodes.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:gap-3">
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    {t("title_seasonWatchedProgress", {
                      watched: seasonWatchedCount,
                      total: currentEpisodes.length,
                    })}
                  </span>
                  <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${seasonProgressPct}%` }}
                    />
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={watchedBusy === `season:${activeSeason}`}
                  onClick={() => void toggleSeasonWatched(activeSeason, currentEpisodes)}
                  className="h-7 gap-1.5 px-2.5 text-xs"
                >
                  <CheckCircle2 className="size-3.5" />
                  {allSeasonWatched ? t("watched_unmarkSeason") : t("watched_markSeason")}
                </Button>
              </div>
            ) : null}
          </div>
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
            {currentEpisodes.map((ep) => {
              const epKey = `${activeSeason}:${ep.number}`;
              const isEpWatched = watchedSet.has(epKey);
              const epDate = formatIsoDate(ep.airDate, locale);
              return (
                <li
                  key={ep.id || ep.number}
                  className="flex items-center transition-colors hover:bg-muted/40"
                >
                  <Link
                    to="/watch/$id"
                    params={{ id }}
                    search={{
                      s: activeSeason,
                      e: ep.number,
                      ...(safeFrom ? { from: safeFrom } : {}),
                    }}
                    className={`group flex min-w-0 flex-1 items-start gap-2.5 p-2.5 sm:items-center sm:gap-4 sm:p-4 ${
                      isEpWatched ? "opacity-75" : ""
                    }`}
                  >
                    <div className="relative aspect-video w-24 shrink-0 overflow-hidden rounded-lg border border-border/70 bg-muted sm:w-40">
                      {ep.stillUrl ? (
                        <img
                          src={ep.stillUrl}
                          alt={ep.name}
                          loading="lazy"
                          className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
                        />
                      ) : (
                        <div className="flex size-full items-center justify-center bg-gradient-to-br from-primary/15 via-card to-muted text-muted-foreground">
                          <Tv className="size-5 opacity-60" />
                        </div>
                      )}
                      <span className="absolute left-1 top-1 rounded bg-background/85 px-1.5 py-0.5 font-display text-[10px] font-bold text-foreground backdrop-blur sm:left-1.5 sm:top-1.5 sm:text-[11px]">
                        E{ep.number}
                      </span>
                      <span className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition-opacity group-hover:opacity-100">
                        <span className="flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground shadow">
                          <Play className="size-4 fill-current pl-0.5" />
                        </span>
                      </span>
                    </div>
                    <div className="min-w-0 flex-1 space-y-0.5 sm:space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <p className="line-clamp-2 text-[13px] font-semibold leading-snug text-card-foreground transition-colors group-hover:text-primary sm:truncate sm:text-sm">
                          {ep.number}. {ep.name}
                        </p>
                        {ep.score && ep.score > 0 ? (
                          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-semibold text-primary">
                            <Star className="size-3 fill-current" />
                            {ep.score.toFixed(1)}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                        {ep.duration > 0 ? <span>{ep.duration} min</span> : null}
                        {ep.duration > 0 && epDate ? <span aria-hidden="true">·</span> : null}
                        {epDate ? <span>{epDate}</span> : null}
                      </div>
                      {ep.plot ? (
                        <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground sm:text-xs">
                          {ep.plot}
                        </p>
                      ) : null}
                    </div>
                  </Link>
                  <button
                    type="button"
                    disabled={watchedBusy === epKey}
                    onClick={() =>
                      void toggleWatchedItem(
                        activeSeason,
                        ep.number,
                        Math.round(ep.duration || data.runtime || 0),
                      )
                    }
                    title={isEpWatched ? t("watched_unmarkEpisode") : t("watched_markEpisode")}
                    aria-label={isEpWatched ? t("watched_unmarkEpisode") : t("watched_markEpisode")}
                    className={`mr-2 flex size-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-50 sm:mr-3 sm:size-9 ${
                      isEpWatched
                        ? "text-emerald-400 hover:bg-emerald-500/10"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    {isEpWatched ? (
                      <CheckCircle2 className="size-5" />
                    ) : (
                      <Circle className="size-5" />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {data.collection && collectionParts.length > 1 ? (
        <section className="space-y-4">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="font-display text-xl font-semibold text-foreground">
              {data.collection.name}
            </h2>
            <span className="shrink-0 text-xs text-muted-foreground">
              {t("title_collectionParts", { count: collectionParts.length })}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
            {collectionParts.map((part) => (
              <TitleCard
                key={part.id}
                title={part}
                badge={part.id === data.id ? t("title_current") : undefined}
                backTo={safeFrom}
              />
            ))}
          </div>
        </section>
      ) : null}

      {recommendations.length > 0 ? (
        <section className="space-y-4">
          <h2 className="font-display text-xl font-semibold text-foreground">
            {t("title_recommended")}
          </h2>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
            {recommendations.map((rec) => (
              <TitleCard key={`${rec.type}-${rec.id}`} title={rec} backTo={safeFrom} />
            ))}
          </div>
        </section>
      ) : null}

      <Dialog open={listsOpen} onOpenChange={setListsOpen}>
        <DialogContent className="max-w-md border-border bg-card">
          <DialogHeader>
            <DialogTitle>{t("lists_addToList")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            {customLists && customLists.length > 0 ? (
              <ul className="max-h-60 space-y-1.5 overflow-y-auto">
                {customLists.map((list) => {
                  const inList = list.items.some((item) => item.slug === title.slug);
                  return (
                    <li key={list.id}>
                      <button
                        type="button"
                        disabled={listBusy}
                        onClick={() => void toggleInCustomList(list.id, inList)}
                        className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left text-sm transition-colors disabled:opacity-60 ${
                          inList
                            ? "border-primary/60 bg-primary/10 text-foreground"
                            : "border-border text-card-foreground hover:border-primary/40"
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium">{list.name}</p>
                          <p className="text-[11px] text-muted-foreground">
                            {t("lists_itemsCount", { count: list.items.length })}
                          </p>
                        </div>
                        {inList ? (
                          <CheckCircle2 className="size-4 shrink-0 text-primary" />
                        ) : (
                          <Plus className="size-4 shrink-0 text-muted-foreground" />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">{t("lists_emptyDialog")}</p>
            )}

            <form
              onSubmit={(ev) => void handleCreateListAndAdd(ev)}
              className="flex items-center gap-2 border-t border-border pt-3"
            >
              <Input
                value={newListName}
                onChange={(ev) => setNewListName(ev.target.value)}
                placeholder={t("lists_newNamePlaceholder")}
                maxLength={80}
                className="h-9 flex-1 text-sm"
              />
              <Button type="submit" size="sm" disabled={listBusy || !newListName.trim()}>
                {t("lists_createAndAdd")}
              </Button>
            </form>
          </div>
        </DialogContent>
      </Dialog>

      {trailerEmbedUrl ? (
        <Dialog open={trailerOpen} onOpenChange={setTrailerOpen}>
          <DialogContent className="max-w-4xl border-border bg-card p-4 sm:p-6">
            <DialogHeader>
              <DialogTitle>
                {data.name} — {activeTrailer?.name || t("title_trailer")}
              </DialogTitle>
            </DialogHeader>
            {trailerList.length > 1 ? (
              <ScrollableRow>
                {trailerList.map((vid, idx) => (
                  <button
                    key={vid.key}
                    type="button"
                    onClick={() => setActiveTrailerIdx(idx)}
                    className={`shrink-0 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                      idx === safeTrailerIdx
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border text-muted-foreground hover:border-primary/50 hover:text-foreground"
                    }`}
                  >
                    {vid.type} · {vid.name.slice(0, 28)}
                    {vid.name.length > 28 ? "…" : ""}
                  </button>
                ))}
              </ScrollableRow>
            ) : null}
            {trailerOpen ? (
              <div className="aspect-video w-full overflow-hidden rounded-lg bg-black">
                <iframe
                  key={trailerEmbedUrl}
                  src={trailerEmbedUrl}
                  title={`${data.name} trailer`}
                  className="size-full"
                  allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
                  referrerPolicy="strict-origin-when-cross-origin"
                />
              </div>
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
