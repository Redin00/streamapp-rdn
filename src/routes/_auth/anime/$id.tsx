import { queryOptions, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  Bookmark,
  BookmarkCheck,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Film,
  ListPlus,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Star,
  Tv,
} from "lucide-react";
import { useMemo, useState } from "react";
import { z } from "zod";

import { AnimeCard } from "@/components/AnimeCard";
import { ScrollableRow } from "@/components/ScrollableRow";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { getAnimeSeries } from "@/lib/anime.functions";
import {
  animeToTitleSummary,
  formatAnimeFormat,
  formatAnimeGenre,
  formatAnimeSeason,
  formatAnimeStatus,
  parseAnimeId,
} from "@/lib/anime/types";
import {
  customListsQuery,
  libraryQuery,
  profileStatsQuery,
  scopedCustomListsQuery,
  scopedHistoryQuery,
  scopedLibraryQuery,
  watchedQuery,
} from "@/lib/auth/queries";
import { useTranslation } from "@/lib/i18n-hook";
import {
  addToCustomList,
  addToLibrary,
  createCustomList,
  formatWatchPosition,
  markWatched,
  removeFromCustomList,
  removeFromLibrary,
  setSeasonWatched,
  unmarkWatched,
} from "@/lib/library.functions";
import { sanitizeBackTarget } from "@/lib/navigation";

const detailSearchSchema = z.object({
  from: z.string().optional().catch(undefined),
});

const CHUNK_SIZE = 50;

const animeSeriesQuery = (anilistId: number, lang: "it" | "en") =>
  queryOptions({
    queryKey: ["anime-series", anilistId, lang],
    queryFn: () => getAnimeSeries({ data: { id: anilistId, lang } }),
    staleTime: 5 * 60_000,
  });

export const Route = createFileRoute("/_auth/anime/$id")({
  validateSearch: detailSearchSchema,
  head: () => ({
    meta: [{ title: "StreamApp · アニメ Anime Details" }],
  }),
  loader: async ({ context, params }) => {
    const anilistId = parseAnimeId(params.id);
    if (!anilistId) return;
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    await Promise.all([
      context.queryClient.ensureQueryData(animeSeriesQuery(anilistId, lang)),
      context.queryClient.ensureQueryData(scopedLibraryQuery("anime")),
      context.queryClient.ensureQueryData(scopedHistoryQuery("anime")),
      context.queryClient.ensureQueryData(watchedQuery),
      context.queryClient.ensureQueryData(scopedCustomListsQuery("anime")),
    ]);
  },
  component: AnimeDetailPage,
});

function AnimeDetailPage() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t, locale } = useTranslation();

  const anilistId = parseAnimeId(id);

  if (!anilistId) {
    return (
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-border bg-card p-8 text-center">
        <h1 className="font-display text-2xl font-bold text-foreground">{t("anime_notFound")}</h1>
        <p className="text-sm text-muted-foreground">{t("anime_notFoundSub")}</p>
        <Button asChild>
          <Link to="/anime">{t("anime_backToAnime")}</Link>
        </Button>
      </div>
    );
  }

  return (
    <AnimeDetailContent
      anilistId={anilistId}
      from={sanitizeBackTarget(search.from)}
      onNavigateBack={(target) => void navigate({ to: target })}
      queryClient={queryClient}
      locale={locale}
      t={t}
    />
  );
}

function AnimeDetailContent({
  anilistId,
  from,
  onNavigateBack,
  queryClient,
  locale,
  t,
}: {
  anilistId: number;
  from: string | undefined;
  onNavigateBack: (target: string) => void;
  queryClient: ReturnType<typeof useQueryClient>;
  locale: "it" | "en";
  t: ReturnType<typeof useTranslation>["t"];
}) {
  const { data: anime } = useSuspenseQuery(animeSeriesQuery(anilistId, locale));
  const { data: library } = useSuspenseQuery(scopedLibraryQuery("anime"));
  const { data: history } = useSuspenseQuery(scopedHistoryQuery("anime"));
  const { data: watchedList } = useSuspenseQuery(watchedQuery);
  const { data: customLists } = useSuspenseQuery(scopedCustomListsQuery("anime"));

  const [libraryBusy, setLibraryBusy] = useState(false);
  const [watchedBusy, setWatchedBusy] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [jumpInput, setJumpInput] = useState("");
  const [listDialogOpen, setListDialogOpen] = useState(false);
  const [listBusyId, setListBusyId] = useState<number | null>(null);
  const [newListName, setNewListName] = useState("");
  const [creatingList, setCreatingList] = useState(false);

  const slug = anime?.slug ?? `anime-${anilistId}`;

  const inLibrary = useMemo(
    () => Boolean(library?.some((item) => item.slug === slug)),
    [library, slug],
  );

  const animeHistory = useMemo(
    () => (history ?? []).filter((entry) => entry.slug === slug),
    [history, slug],
  );

  const markerByEpisode = useMemo(() => {
    const map = new Map<number, number>();
    for (const entry of animeHistory) {
      if (entry.marker > 0 && entry.episode > 0) {
        map.set(entry.episode, entry.marker);
      }
    }
    return map;
  }, [animeHistory]);

  const latestResume = useMemo(
    () => animeHistory.find((entry) => entry.marker > 0 && entry.episode > 0) ?? null,
    [animeHistory],
  );

  const watchedEpSet = useMemo(() => {
    const set = new Set<number>();
    for (const w of watchedList ?? []) {
      if (w.slug === slug && w.episode > 0) {
        set.add(w.episode);
      }
    }
    return set;
  }, [watchedList, slug]);

  const episodeChunks = useMemo(() => {
    const eps = anime?.episodeList ?? [];
    const chunks: { label: string; startEp: number; endEp: number; episodes: typeof eps }[] = [];
    for (let i = 0; i < eps.length; i += CHUNK_SIZE) {
      const slice = eps.slice(i, i + CHUNK_SIZE);
      const first = slice[0];
      const last = slice[slice.length - 1];
      if (!first || !last) continue;
      chunks.push({
        label: t("anime_episodeRange", { start: first.number, end: last.number }),
        startEp: first.number,
        endEp: last.number,
        episodes: slice,
      });
    }
    return chunks;
  }, [anime?.episodeList, t]);

  if (!anime) {
    return (
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-border bg-card p-8 text-center">
        <h1 className="font-display text-2xl font-bold text-foreground">{t("anime_notFound")}</h1>
        <p className="text-sm text-muted-foreground">{t("anime_notFoundSub")}</p>
        <Button asChild>
          <Link to="/anime">{t("anime_backToAnime")}</Link>
        </Button>
      </div>
    );
  }

  const snapshot = animeToTitleSummary(anime);
  const safeChunkIdx = Math.min(chunkIndex, Math.max(0, episodeChunks.length - 1));
  const currentChunk = episodeChunks[safeChunkIdx];
  const currentEpisodes = currentChunk?.episodes ?? [];
  const totalEpisodes = anime.episodeList.length;
  const watchedCount = anime.episodeList.reduce(
    (acc, ep) => (watchedEpSet.has(ep.number) ? acc + 1 : acc),
    0,
  );
  const allChunkWatched =
    currentEpisodes.length > 0 && currentEpisodes.every((ep) => watchedEpSet.has(ep.number));

  const firstEpisode = anime.episodeList[0];
  const primaryWatchEp = latestResume?.episode ?? firstEpisode?.number ?? 1;
  const primaryWatchLang =
    firstEpisode && !firstEpisode.available.sub && firstEpisode.available.dub ? "dub" : "sub";
  const detailPath = `/anime/${anime.anilistId}`;

  const statusLabel = formatAnimeStatus(anime.status, locale);
  const seasonLabel = formatAnimeSeason(anime.season, anime.year, locale);
  const formatLabel = formatAnimeFormat(anime.format, locale);
  const displayTitle = locale === "it" && anime.italianTitle ? anime.italianTitle : anime.title;
  const secondaryTitle =
    locale === "it" && anime.italianTitle
      ? [anime.title, anime.nativeTitle].filter(Boolean).join(" · ")
      : anime.nativeTitle;

  async function toggleLibrary() {
    setLibraryBusy(true);
    const res = inLibrary
      ? await removeFromLibrary({ data: { slug } })
      : await addToLibrary({ data: { slug, title: snapshot } });
    setLibraryBusy(false);
    if (res.ok) {
      void queryClient.invalidateQueries({ queryKey: libraryQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  async function toggleEpisodeWatched(epNumber: number) {
    const key = String(epNumber);
    setWatchedBusy(key);
    const isWatched = watchedEpSet.has(epNumber);
    const res = isWatched
      ? await unmarkWatched({ data: { slug, season: 1, episode: epNumber } })
      : await markWatched({
          data: {
            slug,
            season: 1,
            episode: epNumber,
            durationMinutes: anime?.durationMinutes || 24,
          },
        });
    setWatchedBusy(null);
    if (res.ok) {
      void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  async function toggleChunkWatched() {
    if (currentEpisodes.length === 0) return;
    setBulkBusy(true);
    const numbers = currentEpisodes.map((ep) => ep.number);
    const res = await setSeasonWatched({
      data: {
        slug,
        season: 1,
        episodes: numbers,
        watched: !allChunkWatched,
        durationMinutes: anime?.durationMinutes || 24,
      },
    });
    setBulkBusy(false);
    if (res.ok) {
      void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  async function toggleListItem(listId: number, contains: boolean) {
    setListBusyId(listId);
    const res = contains
      ? await removeFromCustomList({ data: { listId, slug } })
      : await addToCustomList({ data: { listId, slug, title: snapshot } });
    setListBusyId(null);
    if (res.ok) {
      void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  async function handleQuickCreateList(ev: React.FormEvent) {
    ev.preventDefault();
    const name = newListName.trim();
    if (!name) return;
    setCreatingList(true);
    const created = await createCustomList({
      data: { name, description: "", scope: "anime" },
    });
    if (created.ok) {
      await addToCustomList({
        data: { listId: created.data.id, slug, title: snapshot },
      });
      setNewListName("");
      void queryClient.invalidateQueries({ queryKey: customListsQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
    setCreatingList(false);
  }

  function handleJumpToEpisode(ev: React.FormEvent) {
    ev.preventDefault();
    const num = Number.parseInt(jumpInput.trim(), 10);
    if (!Number.isInteger(num) || num <= 0) return;
    const targetIdx = episodeChunks.findIndex((c) => c.episodes.some((e) => e.number === num));
    if (targetIdx >= 0) {
      setChunkIndex(targetIdx);
      setJumpInput("");
    }
  }

  return (
    <div className="min-w-0 space-y-8">
      <div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onNavigateBack(from ?? "/anime")}
          className="gap-1.5 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          {t("nav_back")}
        </Button>
      </div>

      <section className="relative overflow-hidden rounded-2xl border border-primary/30 bg-card shadow-[0_24px_60px_-28px_rgba(244,63,142,0.35)]">
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {anime.banner ? (
            <img src={anime.banner} alt="" className="h-full w-full object-cover opacity-40" />
          ) : anime.poster ? (
            <img
              src={anime.poster}
              alt=""
              className="h-full w-full scale-110 object-cover opacity-30 blur-2xl"
            />
          ) : null}
          <div className="absolute inset-0 bg-gradient-to-r from-background via-background/85 to-background/45" />
          <div className="absolute inset-0 bg-hero-fade" />
        </div>

        <div className="relative grid gap-6 p-5 sm:p-7 md:grid-cols-[200px_1fr] lg:grid-cols-[230px_1fr] lg:p-9">
          <div className="mx-auto w-44 shrink-0 overflow-hidden rounded-xl border-2 border-primary/35 bg-secondary/40 shadow-2xl md:mx-0 md:w-full">
            {anime.poster ? (
              <img
                src={anime.poster}
                alt={anime.title}
                className="aspect-[2/3] w-full object-cover"
              />
            ) : (
              <div className="flex aspect-[2/3] items-center justify-center p-4 text-center text-sm text-muted-foreground">
                {anime.title}
              </div>
            )}
          </div>

          <div className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded-full border border-primary/45 bg-primary/15 px-2.5 py-0.5 text-xs font-bold text-primary">
                <Sparkles className="size-3" />
                {t("anime_badge")}
              </span>
              <span className="rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-xs font-semibold text-accent">
                {formatLabel}
              </span>
              <span className="rounded-full bg-secondary/80 px-2.5 py-0.5 text-xs text-muted-foreground">
                {statusLabel}
              </span>
              {seasonLabel ? (
                <span className="rounded-full bg-secondary/80 px-2.5 py-0.5 text-xs text-muted-foreground">
                  {seasonLabel}
                </span>
              ) : null}
              {anime.score > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-secondary/80 px-2.5 py-0.5 text-xs font-semibold text-accent">
                  <Star className="size-3 fill-current" />
                  {anime.score.toFixed(1)}
                </span>
              ) : null}
            </div>

            <div className="space-y-1">
              <h1 className="font-display text-2xl font-bold tracking-tight text-foreground sm:text-4xl">
                {displayTitle}
              </h1>
              {secondaryTitle ? (
                <p className="text-sm font-medium text-primary/85 sm:text-base">{secondaryTitle}</p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="rounded-md border border-accent/35 bg-accent/15 px-2 py-0.5 font-semibold text-accent">
                {t("anime_episodesAvailable", {
                  sub: anime.episodes.sub,
                  dub: anime.episodes.dub,
                })}
              </span>
              {locale === "it" && anime.itaAvailable ? (
                <>
                  {anime.itaAvailable.sub ? (
                    <span className="rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-400">
                      {t("anime_playerSubIta")}
                    </span>
                  ) : null}
                  {anime.itaAvailable.dub ? (
                    <span className="rounded-md border border-primary/40 bg-primary/15 px-2 py-0.5 font-semibold text-primary">
                      {t("anime_playerDubIta")}
                    </span>
                  ) : null}
                </>
              ) : null}
              {anime.durationMinutes > 0 ? (
                <span className="inline-flex items-center gap-1 rounded-md bg-secondary/70 px-2 py-0.5 text-muted-foreground">
                  <Clock className="size-3" />
                  {t("anime_durationMin", { min: anime.durationMinutes })}
                </span>
              ) : null}
              {anime.rating ? (
                <span className="rounded-md bg-secondary/70 px-2 py-0.5 text-muted-foreground">
                  {anime.rating}
                </span>
              ) : null}
            </div>

            {anime.genres.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {anime.genres.map((genre) => (
                  <Link
                    key={genre}
                    to="/anime/browse"
                    search={{ genre }}
                    className="rounded-full border border-border/80 bg-background/50 px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:border-primary/60 hover:text-foreground"
                  >
                    {formatAnimeGenre(genre, locale)}
                  </Link>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              {totalEpisodes > 0 ? (
                <Button
                  asChild
                  size="lg"
                  className="gap-2 shadow-[0_0_24px_-6px_rgba(244,63,142,0.8)]"
                >
                  <Link
                    to="/anime/watch/$id"
                    params={{ id: String(anime.anilistId) }}
                    search={{
                      ep: primaryWatchEp,
                      lang: primaryWatchLang,
                      from: detailPath,
                    }}
                  >
                    <Play className="size-4 fill-current" />
                    {latestResume
                      ? t("anime_resumeEp", { ep: latestResume.episode })
                      : t("anime_watchEp", { ep: primaryWatchEp })}
                  </Link>
                </Button>
              ) : null}

              <Button
                type="button"
                variant={inLibrary ? "secondary" : "outline"}
                size="lg"
                disabled={libraryBusy}
                onClick={() => void toggleLibrary()}
                className="gap-2"
              >
                {libraryBusy ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : inLibrary ? (
                  <BookmarkCheck className="size-4 text-primary" />
                ) : (
                  <Bookmark className="size-4" />
                )}
                {inLibrary ? t("title_inLibrary") : t("title_addToLibrary")}
              </Button>

              <Button
                type="button"
                variant="outline"
                size="lg"
                onClick={() => setListDialogOpen(true)}
                className="gap-2"
              >
                <ListPlus className="size-4" />
                {t("lists_addToList")}
              </Button>
            </div>

            {latestResume ? (
              <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-accent/35 bg-accent/10 px-3 py-1.5 text-xs text-accent">
                <Clock className="size-3.5" />
                <span>
                  {t("anime_epShort", { ep: latestResume.episode })} ·{" "}
                  {formatWatchPosition(latestResume.marker)}
                </span>
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-[1fr_300px]">
        <section className="min-w-0 space-y-2 rounded-2xl border border-border/80 bg-card/75 p-5">
          <h2 className="font-display text-lg font-semibold text-foreground">
            {t("title_synopsis")}
          </h2>
          <p className="whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
            {anime.synopsis || "—"}
          </p>
        </section>

        <aside className="min-w-0 space-y-3 rounded-2xl border border-border/80 bg-card/75 p-5 text-sm">
          <h2 className="font-display text-lg font-semibold text-foreground">
            {t("title_details")}
          </h2>
          <dl className="space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">{t("anime_format")}</dt>
              <dd className="flex items-center gap-1 font-medium text-foreground">
                {anime.format === "MOVIE" ? (
                  <Film className="size-3.5 text-accent" />
                ) : (
                  <Tv className="size-3.5 text-accent" />
                )}
                {formatLabel}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-muted-foreground">{t("anime_status")}</dt>
              <dd className="font-medium text-foreground">{statusLabel}</dd>
            </div>
            {seasonLabel ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t("anime_season")}</dt>
                <dd className="font-medium text-foreground">{seasonLabel}</dd>
              </div>
            ) : null}
            {anime.releaseDate ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t("anime_releaseDate")}</dt>
                <dd className="font-medium text-foreground">{anime.releaseDate}</dd>
              </div>
            ) : null}
            {locale === "it" && anime.itaAvailable ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t("anime_itaAvailability")}</dt>
                <dd className="font-medium text-foreground">
                  {[
                    anime.itaAvailable.sub ? t("anime_playerSubIta") : null,
                    anime.itaAvailable.dub ? t("anime_playerDubIta") : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "—"}
                </dd>
              </div>
            ) : null}
            {anime.durationMinutes > 0 ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t("anime_duration")}</dt>
                <dd className="font-medium text-foreground">
                  {t("anime_durationMin", { min: anime.durationMinutes })}
                </dd>
              </div>
            ) : null}
            {anime.rating ? (
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t("anime_rating")}</dt>
                <dd className="font-medium text-foreground">{anime.rating}</dd>
              </div>
            ) : null}
            {anime.studios.length > 0 ? (
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t("anime_studios")}</dt>
                <dd className="text-right font-medium text-foreground">
                  {anime.studios.join(", ")}
                </dd>
              </div>
            ) : null}
          </dl>
        </aside>
      </div>

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="font-display text-2xl font-bold text-foreground">
              {t("anime_episodesTitle")}
            </h2>
            {totalEpisodes > 0 ? (
              <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs font-semibold text-muted-foreground">
                {t("anime_watchedProgress", { watched: watchedCount, total: totalEpisodes })}
              </span>
            ) : null}
          </div>

          {totalEpisodes > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {episodeChunks.length > 1 ? (
                <form onSubmit={handleJumpToEpisode} className="flex items-center gap-1.5">
                  <Input
                    type="number"
                    min={1}
                    max={10000}
                    value={jumpInput}
                    onChange={(ev) => setJumpInput(ev.target.value)}
                    placeholder={t("anime_jumpEpisodePlaceholder")}
                    className="h-8 w-28 text-base sm:text-xs"
                  />
                </form>
              ) : null}

              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={bulkBusy}
                onClick={() => void toggleChunkWatched()}
                className="gap-1.5 text-xs"
              >
                {bulkBusy ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <CheckCircle2 className="size-3.5 text-accent" />
                )}
                {allChunkWatched ? t("anime_unmarkBlockWatched") : t("anime_markBlockWatched")}
              </Button>
            </div>
          ) : null}
        </div>

        {totalEpisodes > 0 ? (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
            <div
              className="h-full bg-gradient-to-r from-primary to-accent transition-all duration-300"
              style={{ width: `${Math.round((watchedCount / totalEpisodes) * 100)}%` }}
            />
          </div>
        ) : null}

        {episodeChunks.length > 1 ? (
          <ScrollableRow>
            {episodeChunks.map((chunk, idx) => (
              <button
                key={chunk.label}
                type="button"
                onClick={() => setChunkIndex(idx)}
                className={`shrink-0 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${
                  idx === safeChunkIdx
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border/80 bg-card text-muted-foreground hover:border-primary/50 hover:text-foreground"
                }`}
              >
                {chunk.label}
              </button>
            ))}
          </ScrollableRow>
        ) : null}

        {currentEpisodes.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
            {t("anime_noEpisodesYet")}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {currentEpisodes.map((ep) => {
              const isWatched = watchedEpSet.has(ep.number);
              const marker = markerByEpisode.get(ep.number) ?? 0;
              const preferredLang = ep.available.sub ? "sub" : "dub";

              return (
                <div
                  key={ep.number}
                  className={`group flex min-w-0 items-center gap-3 rounded-xl border p-3 transition-all ${
                    isWatched
                      ? "border-accent/40 bg-card/65"
                      : "border-border/80 bg-card hover:border-primary/60"
                  }`}
                >
                  <Link
                    to="/anime/watch/$id"
                    params={{ id: String(anime.anilistId) }}
                    search={{
                      ep: ep.number,
                      lang: preferredLang,
                      from: detailPath,
                    }}
                    className="flex min-w-0 flex-1 items-center gap-3"
                  >
                    <div className="relative flex size-11 shrink-0 items-center justify-center rounded-lg border border-primary/35 bg-primary/15 font-display text-sm font-bold text-primary transition-colors group-hover:bg-primary group-hover:text-primary-foreground">
                      <span>{ep.number}</span>
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="truncate text-sm font-semibold text-card-foreground group-hover:text-primary">
                        {ep.title
                          ? `${ep.number}. ${ep.title}`
                          : t("anime_epShort", { ep: ep.number })}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        {ep.available.sub ? (
                          <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-semibold text-accent">
                            SUB
                          </span>
                        ) : null}
                        {ep.available.dub ? (
                          <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                            DUB
                          </span>
                        ) : null}
                        {ep.runtimeSeconds ? (
                          <span className="text-muted-foreground">
                            {Math.round(ep.runtimeSeconds / 60)}m
                          </span>
                        ) : null}
                        {marker > 0 ? (
                          <span className="font-medium text-accent">
                            · {formatWatchPosition(marker)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </Link>

                  <button
                    type="button"
                    disabled={watchedBusy === String(ep.number)}
                    onClick={() => void toggleEpisodeWatched(ep.number)}
                    aria-label={isWatched ? t("anime_playerWatched") : t("anime_playerMarkWatched")}
                    title={isWatched ? t("anime_playerWatched") : t("anime_playerMarkWatched")}
                    className={`flex size-8 shrink-0 items-center justify-center rounded-full border transition-colors ${
                      isWatched
                        ? "border-accent/60 bg-accent/20 text-accent hover:bg-accent/30"
                        : "border-border/70 bg-background/40 text-muted-foreground hover:border-primary/60 hover:text-primary"
                    }`}
                  >
                    {watchedBusy === String(ep.number) ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : isWatched ? (
                      <CheckCircle2 className="size-4" />
                    ) : (
                      <Circle className="size-4" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {anime.recommendations.length > 0 ? (
        <section className="space-y-4">
          <h2 className="font-display text-2xl font-bold text-foreground">
            {t("anime_recommendations")}
          </h2>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
            {anime.recommendations.map((rec) => (
              <AnimeCard key={rec.anilistId} anime={rec} backTo={from ?? "/anime"} />
            ))}
          </div>
        </section>
      ) : null}

      <Dialog open={listDialogOpen} onOpenChange={setListDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("lists_addToList")}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            {(customLists ?? []).length > 0 ? (
              <div className="space-y-2">
                {(customLists ?? []).map((list) => {
                  const contains = list.items.some((item) => item.slug === slug);
                  return (
                    <button
                      key={list.id}
                      type="button"
                      disabled={listBusyId === list.id}
                      onClick={() => void toggleListItem(list.id, contains)}
                      className={`flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
                        contains
                          ? "border-primary/60 bg-primary/15 text-foreground"
                          : "border-border bg-card text-card-foreground hover:border-primary/40"
                      }`}
                    >
                      <span className="truncate font-medium">{list.name}</span>
                      {listBusyId === list.id ? (
                        <Loader2 className="size-4 shrink-0 animate-spin" />
                      ) : contains ? (
                        <Check className="size-4 shrink-0 text-primary" />
                      ) : (
                        <Plus className="size-4 shrink-0 text-muted-foreground" />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t("lists_emptySub")}</p>
            )}

            <form onSubmit={handleQuickCreateList} className="flex gap-2">
              <Input
                value={newListName}
                onChange={(ev) => setNewListName(ev.target.value)}
                placeholder={t("lists_newNamePlaceholder")}
                className="text-base sm:text-sm"
              />
              <Button type="submit" disabled={creatingList || !newListName.trim()}>
                {creatingList ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  t("lists_createAndAdd")
                )}
              </Button>
            </form>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
