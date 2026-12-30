import { queryOptions, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Loader2,
  Maximize2,
  Minimize2,
  Play,
  Radio,
  RefreshCw,
  Server,
  Sparkles,
  Subtitles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";

import { HlsPlayer } from "@/components/HlsPlayer";
import { ScrollableRow } from "@/components/ScrollableRow";
import { Button } from "@/components/ui/button";
import { getAnimeConfig, getAnimeSeries, resolveAnimeItaStream } from "@/lib/anime.functions";
import {
  type AnimeAudioLang,
  type AnimeItaProviderId,
  type AnimeProviderId,
  animeToTitleSummary,
  buildAnimeEmbedUrl,
  getDefaultAnimeProvider,
  getEnabledAnimeProviders,
  isItaAnimeProvider,
  parseAnimeId,
} from "@/lib/anime/types";
import {
  historyQuery,
  profileStatsQuery,
  scopedHistoryQuery,
  watchedQuery,
} from "@/lib/auth/queries";
import type { WatchEntry } from "@/lib/auth/types";
import { useTranslation } from "@/lib/i18n-hook";
import {
  formatWatchPosition,
  getWatchMarker,
  markWatched,
  recordPlay,
  removeLocalWatchMarker,
  unmarkWatched,
  updateWatchMarker,
} from "@/lib/library.functions";
import { sanitizeBackTarget } from "@/lib/navigation";
import type { TitleSummary } from "@/lib/streaming/types";

const watchSearchSchema = z.object({
  ep: z.coerce.number().int().min(1).max(10000).optional().catch(1),
  lang: z.enum(["sub", "dub"]).optional().catch("sub"),
  provider: z.enum(["anipm", "animeworld"]).optional().catch(undefined),
  from: z.string().optional().catch(undefined),
});

const CHUNK_SIZE = 50;
const SAVE_INTERVAL_MS = 5000;

const animeConfigQuery = queryOptions({
  queryKey: ["anime-config"],
  queryFn: () => getAnimeConfig(),
  staleTime: 60_000,
});

const animeSeriesWatchQuery = (anilistId: number, lang: "it" | "en") =>
  queryOptions({
    queryKey: ["anime-series", anilistId, lang],
    queryFn: () => getAnimeSeries({ data: { id: anilistId, lang } }),
    staleTime: 5 * 60_000,
  });

function localMarkerKey(slug: string, accountId: number, ep: number): string {
  return accountId > 0
    ? `watch-marker:${slug}:u${accountId}:s1:e${ep}`
    : `watch-marker:${slug}:s1:e${ep}`;
}

function readLocalMarker(slug: string, accountId: number, ep: number): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem(localMarkerKey(slug, accountId, ep));
    if (!raw) return 0;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function writeLocalMarker(slug: string, accountId: number, ep: number, sec: number): void {
  if (typeof window === "undefined") return;
  try {
    const rounded = Math.max(0, Math.floor(sec));
    if (rounded > 0) {
      window.localStorage.setItem(localMarkerKey(slug, accountId, ep), String(rounded));
      if (accountId > 0) {
        window.localStorage.removeItem(`watch-marker:${slug}:s1:e${ep}`);
      }
    } else {
      removeLocalWatchMarker(slug, 1, ep);
    }
  } catch {
    // ignore storage errors
  }
}

export const Route = createFileRoute("/_auth/anime/watch/$id")({
  validateSearch: watchSearchSchema,
  head: () => ({
    meta: [{ title: "StreamApp · アニメ Watch Anime" }],
  }),
  loader: async ({ context, params }) => {
    const anilistId = parseAnimeId(params.id);
    if (!anilistId) return;
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    await Promise.all([
      context.queryClient.ensureQueryData(animeConfigQuery),
      context.queryClient.ensureQueryData(animeSeriesWatchQuery(anilistId, lang)),
      context.queryClient.ensureQueryData(scopedHistoryQuery("anime")),
      context.queryClient.ensureQueryData(watchedQuery),
    ]);
  },
  component: AnimeWatchRoute,
});

function AnimeWatchRoute() {
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const { viewer } = Route.useRouteContext();
  const { t } = useTranslation();

  const anilistId = parseAnimeId(id);
  if (!anilistId) {
    return (
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-border bg-card p-8 text-center">
        <h1 className="font-display text-2xl font-bold text-foreground">{t("anime_notFound")}</h1>
        <Button asChild>
          <Link to="/anime">{t("anime_backToAnime")}</Link>
        </Button>
      </div>
    );
  }

  return (
    <AnimeWatchPlayer
      anilistId={anilistId}
      accountId={viewer?.id ?? 0}
      requestedEp={search.ep ?? 1}
      requestedLang={search.lang ?? "sub"}
      requestedProvider={search.provider}
      from={sanitizeBackTarget(search.from, { allowTitle: true })}
    />
  );
}

function AnimeWatchPlayer({
  anilistId,
  accountId,
  requestedEp,
  requestedLang,
  requestedProvider,
  from,
}: {
  anilistId: number;
  accountId: number;
  requestedEp: number;
  requestedLang: AnimeAudioLang;
  requestedProvider: AnimeProviderId | undefined;
  from: string | undefined;
}) {
  const { t, locale } = useTranslation();
  const navigate = useNavigate({ from: "/anime/watch/$id" });
  const queryClient = useQueryClient();

  const { data: config } = useSuspenseQuery(animeConfigQuery);
  const { data: anime } = useSuspenseQuery(animeSeriesWatchQuery(anilistId, locale));
  const { data: watchedList } = useSuspenseQuery(watchedQuery);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const playerShellRef = useRef<HTMLDivElement | null>(null);

  const [hardsub, setHardsub] = useState(false);
  const [syncConnected, setSyncConnected] = useState(false);
  const [liveTimeDisplay, setLiveTimeDisplay] = useState(0);
  const [showNextOverlay, setShowNextOverlay] = useState(false);
  const [watchedBusy, setWatchedBusy] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPseudoFullscreen, setIsPseudoFullscreen] = useState(false);
  const [chunkIndex, setChunkIndex] = useState(0);
  const [forceItaEmbed, setForceItaEmbed] = useState(false);
  const [itaFatal, setItaFatal] = useState(false);

  const enabledProviders = useMemo(() => getEnabledAnimeProviders(config), [config]);
  const defaultProvider = useMemo(() => getDefaultAnimeProvider(config, locale), [config, locale]);
  const activeProvider: AnimeProviderId = useMemo(() => {
    if (requestedProvider && enabledProviders.some((p) => p.id === requestedProvider)) {
      return requestedProvider;
    }
    return defaultProvider;
  }, [requestedProvider, enabledProviders, defaultProvider]);

  const isItaProvider = isItaAnimeProvider(activeProvider);
  const activeProviderLabel =
    enabledProviders.find((p) => p.id === activeProvider)?.label ??
    (activeProvider === "animeworld" ? "AnimeWorld" : "ani.pm");

  const slug = anime?.slug ?? `anime-${anilistId}`;
  const episodes = useMemo(() => anime?.episodeList ?? [], [anime?.episodeList]);

  const currentEpIndex = useMemo(
    () => episodes.findIndex((e) => e.number === requestedEp),
    [episodes, requestedEp],
  );

  const activeEpisode = currentEpIndex >= 0 ? episodes[currentEpIndex] : undefined;
  const activeEpNumber = activeEpisode?.number ?? requestedEp;
  const prevEpisode = useMemo(() => {
    if (currentEpIndex > 0) return episodes[currentEpIndex - 1];
    if (currentEpIndex < 0) return episodes.find((e) => e.number === requestedEp - 1);
    return undefined;
  }, [episodes, currentEpIndex, requestedEp]);
  const nextEpisode = useMemo(() => {
    if (currentEpIndex >= 0 && currentEpIndex < episodes.length - 1) {
      return episodes[currentEpIndex + 1];
    }
    if (currentEpIndex < 0) return episodes.find((e) => e.number === requestedEp + 1);
    return undefined;
  }, [episodes, currentEpIndex, requestedEp]);

  // For ani.pm, clamp to available sub/dub on the episode.
  // For Italian providers, allow selecting both SUB ITA and DUB ITA independently of ani.pm's EN dub availability.
  const effectiveLang: AnimeAudioLang = useMemo(() => {
    if (isItaProvider) return requestedLang;
    if (!activeEpisode) return requestedLang;
    if (requestedLang === "dub" && !activeEpisode.available.dub && activeEpisode.available.sub) {
      return "sub";
    }
    if (requestedLang === "sub" && !activeEpisode.available.sub && activeEpisode.available.dub) {
      return "dub";
    }
    return requestedLang;
  }, [isItaProvider, activeEpisode, requestedLang]);

  const canHardsub = Boolean(
    !isItaProvider &&
    activeEpisode &&
    (effectiveLang === "dub" ? activeEpisode.available.dubHard : activeEpisode.available.subHard),
  );
  const effectiveHardsub = hardsub && canHardsub;

  const itaStreamQuery = useQuery({
    queryKey: ["anime-ita-stream", anilistId, activeEpNumber, activeProvider, effectiveLang],
    queryFn: () =>
      resolveAnimeItaStream({
        data: {
          anilistId,
          episode: activeEpNumber,
          provider: activeProvider as AnimeItaProviderId,
          lang: effectiveLang,
        },
      }),
    enabled: isItaProvider && Boolean(anime),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const itaResult = itaStreamQuery.data;
  const itaStream = itaResult?.ok ? itaResult.stream : null;
  const itaError = itaResult && !itaResult.ok ? itaResult : null;
  const itaAvailableLangs = itaStream?.availableLangs ?? itaError?.availableLangs ?? null;
  const isDirectItaPlayback = Boolean(
    isItaProvider &&
    itaStream &&
    !itaFatal &&
    !forceItaEmbed &&
    (itaStream.playbackType === "hls" || itaStream.playbackType === "mp4"),
  );

  // Keep chunk selector aligned with the active episode
  useEffect(() => {
    if (currentEpIndex >= 0) {
      setChunkIndex(Math.floor(currentEpIndex / CHUNK_SIZE));
    }
  }, [currentEpIndex]);

  const watchedEpSet = useMemo(() => {
    const set = new Set<number>();
    for (const w of watchedList ?? []) {
      if (w.slug === slug && w.episode > 0) set.add(w.episode);
    }
    return set;
  }, [watchedList, slug]);

  const isCurrentWatched = watchedEpSet.has(activeEpNumber);

  const episodeKey = `${slug}:${activeEpNumber}`;

  // Read cached server marker (with localStorage fallback only when no server record exists yet).
  // Never subscribe embedUrl to live history cache updates, otherwise saving every 5s would reload the iframe.
  const readCachedStart = useCallback(
    (targetSlug: string, targetEp: number): number => {
      const cached =
        queryClient.getQueryData<WatchEntry[] | null>(scopedHistoryQuery("anime").queryKey) ?? [];
      const serverEntry = cached.find(
        (entry) => entry.slug === targetSlug && entry.episode === targetEp,
      );
      if (serverEntry !== undefined) {
        return Math.max(0, Math.floor(serverEntry.marker));
      }
      return readLocalMarker(targetSlug, accountId, targetEp);
    },
    [queryClient, accountId],
  );

  const [lockedStart, setLockedStart] = useState<{ key: string; sec: number }>(() => ({
    key: episodeKey,
    sec: readCachedStart(slug, activeEpNumber),
  }));

  useEffect(() => {
    if (lockedStart.key !== episodeKey) {
      setLockedStart({ key: episodeKey, sec: readCachedStart(slug, activeEpNumber) });
    }
  }, [episodeKey, lockedStart.key, readCachedStart, slug, activeEpNumber]);

  const startSec =
    lockedStart.key === episodeKey ? lockedStart.sec : readCachedStart(slug, activeEpNumber);

  // Track what the ani.pm iframe is ALREADY playing so internal player transitions
  // (e.g. clicking Next/Prev or switching SUB/DUB inside the ani.pm UI) sync our route,
  // episode grid, and marker tracking WITHOUT destroying/reloading the iframe.
  const [anipmIframeSeed, setAnipmIframeSeed] = useState<{
    anilistId: number;
    ep: number;
    lang: AnimeAudioLang;
    hardsub: boolean;
    start: number;
    nonce: number;
  }>(() => ({
    anilistId,
    ep: activeEpNumber,
    lang: effectiveLang,
    hardsub: effectiveHardsub,
    start: startSec > 3 ? startSec : 0,
    nonce: 0,
  }));

  const anipmSyncedRef = useRef<{
    anilistId: number;
    ep: number;
    lang: AnimeAudioLang;
    hardsub: boolean;
  }>({
    anilistId,
    ep: activeEpNumber,
    lang: effectiveLang,
    hardsub: effectiveHardsub,
  });

  // Tracks the exact episode number currently owned by telemetry refs (updated synchronously
  // on ani.pm episodechange so late/early postMessage packets never save onto the wrong episode).
  const trackingEpRef = useRef<number>(activeEpNumber);
  const anipmInternalSwitchRef = useRef(false);
  const pendingAnipmSeekRef = useRef<number | null>(null);
  const anipmCmdIdRef = useRef(1);

  const embedUrl = useMemo(() => {
    if (isItaProvider || !config.enabled || !config.domain) return null;
    return buildAnimeEmbedUrl({
      domain: config.domain,
      anilistId: anipmIframeSeed.anilistId,
      episode: anipmIframeSeed.ep,
      lang: anipmIframeSeed.lang,
      hardsub: anipmIframeSeed.hardsub,
      start: anipmIframeSeed.start > 3 ? anipmIframeSeed.start : undefined,
      autoplay: false,
      subtitles: locale === "it" ? "it" : "en",
      accentHex: "f43f8e",
    });
  }, [isItaProvider, config.enabled, config.domain, anipmIframeSeed, locale]);

  const embedOrigin = useMemo(() => {
    if (!embedUrl) return null;
    try {
      return new URL(embedUrl).origin;
    } catch {
      return null;
    }
  }, [embedUrl]);

  const sendAnipmCommand = useCallback(
    (cmd: string, args?: Record<string, unknown>) => {
      if (!embedOrigin || isItaProvider) return false;
      const win = iframeRef.current?.contentWindow;
      if (!win) return false;
      try {
        anipmCmdIdRef.current += 1;
        win.postMessage(
          {
            ns: "anipm.player",
            v: 1,
            cmd,
            id: anipmCmdIdRef.current,
            ...(args ? { args } : {}),
          },
          embedOrigin,
        );
        return true;
      } catch {
        return false;
      }
    },
    [embedOrigin, isItaProvider],
  );

  const snapshot: TitleSummary | null = useMemo(
    () => (anime ? animeToTitleSummary(anime) : null),
    [anime],
  );

  // Keep fresh metadata in refs so background React Query refetches (after staleTime=5m)
  // NEVER re-trigger per-episode reset effects and wipe mid-episode playback tracking.
  const snapshotRef = useRef<TitleSummary | null>(snapshot);
  snapshotRef.current = snapshot;
  const animeRef = useRef(anime);
  animeRef.current = anime;
  const watchedEpSetRef = useRef(watchedEpSet);
  watchedEpSetRef.current = watchedEpSet;

  // Playback telemetry & persistence refs (zero reset-debounce starvation, zero unplayed-0-wipe)
  const liveTimeRef = useRef(0);
  const durationRef = useRef(0);
  const hasValidPlaybackRef = useRef(false);
  const markerLoadedRef = useRef(false);
  const completedRef = useRef(false);
  const startupTargetRef = useRef(startSec);
  const startupAtRef = useRef(Date.now());
  const lastSavedMarkerRef = useRef(-1);
  const lastSaveAtRef = useRef(0);
  const autoMarkedRef = useRef(false);
  const handshakeDoneRef = useRef(false);

  const upsertHistoryCache = useCallback(
    (targetEp: number, markerSec: number, bumpWatchedAt = true) => {
      const snap = snapshotRef.current;
      if (!snap || targetEp <= 0) return;
      const now = Date.now();
      const applyUpdate = (current: WatchEntry[] | null | undefined) => {
        const list = current ?? [];
        const existing = list.find(
          (item) => item.slug === slug && item.season === 1 && item.episode === targetEp,
        );
        const updated: WatchEntry = {
          slug,
          season: 1,
          episode: targetEp,
          title: snap,
          watchedAt: bumpWatchedAt ? now : (existing?.watchedAt ?? now),
          marker: markerSec,
        };
        if (!bumpWatchedAt && existing) {
          return list.map((item) =>
            item.slug === slug && item.season === 1 && item.episode === targetEp ? updated : item,
          );
        }
        const rest = list.filter(
          (item) => !(item.slug === slug && item.season === 1 && item.episode === targetEp),
        );
        return [updated, ...rest];
      };
      queryClient.setQueryData<WatchEntry[] | null>(
        scopedHistoryQuery("anime").queryKey,
        applyUpdate,
      );
      queryClient.setQueryData<WatchEntry[] | null>(historyQuery.queryKey, applyUpdate);
    },
    [queryClient, slug],
  );

  const saveCompletedMarker = useCallback(
    (episodeOverride?: number) => {
      const snap = snapshotRef.current;
      const targetEp = episodeOverride ?? trackingEpRef.current;
      if (!snap || targetEp <= 0) return;
      if (
        episodeOverride === undefined &&
        completedRef.current &&
        lastSavedMarkerRef.current === 0
      ) {
        return;
      }
      if (episodeOverride === undefined || episodeOverride === trackingEpRef.current) {
        completedRef.current = true;
        lastSavedMarkerRef.current = 0;
        lastSaveAtRef.current = Date.now();
      }
      removeLocalWatchMarker(slug, 1, targetEp);
      upsertHistoryCache(targetEp, 0, false);
      void updateWatchMarker({
        data: {
          slug,
          title: snap,
          season: 1,
          episode: targetEp,
          marker: 0,
        },
      }).then((res) => {
        if (res.ok) {
          void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
        }
      });
    },
    [slug, upsertHistoryCache, queryClient],
  );

  const persistMarker = useCallback(
    (force = false, episodeOverride?: number) => {
      const snap = snapshotRef.current;
      const targetEp = episodeOverride ?? trackingEpRef.current;
      if (!snap || targetEp <= 0) return;
      if (!markerLoadedRef.current || !hasValidPlaybackRef.current || completedRef.current) return;
      const sec = Math.floor(liveTimeRef.current);
      if (sec < 3) return;
      const now = Date.now();
      if (!force) {
        if (Math.abs(sec - lastSavedMarkerRef.current) < 3) return;
        if (now - lastSaveAtRef.current < SAVE_INTERVAL_MS) return;
      } else if (sec === lastSavedMarkerRef.current) {
        return;
      }
      lastSavedMarkerRef.current = sec;
      lastSaveAtRef.current = now;
      writeLocalMarker(slug, accountId, targetEp, sec);
      upsertHistoryCache(targetEp, sec, true);
      void updateWatchMarker({
        data: {
          slug,
          title: snap,
          season: 1,
          episode: targetEp,
          marker: sec,
        },
      }).then((res) => {
        if (res.ok) {
          void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
        }
      });
    },
    [slug, accountId, upsertHistoryCache, queryClient],
  );

  const persistMarkerRef = useRef(persistMarker);
  persistMarkerRef.current = persistMarker;

  const triggerAutoMarkWatched = useCallback(
    (episodeOverride?: number) => {
      const currentAnime = animeRef.current;
      const targetEp = episodeOverride ?? trackingEpRef.current;
      if (!currentAnime || targetEp <= 0) return;
      if (episodeOverride === undefined && autoMarkedRef.current) return;
      if (episodeOverride === undefined || episodeOverride === trackingEpRef.current) {
        autoMarkedRef.current = true;
      }
      if (!watchedEpSetRef.current.has(targetEp)) {
        void markWatched({
          data: {
            slug,
            season: 1,
            episode: targetEp,
            durationMinutes: currentAnime.durationMinutes || 24,
          },
        }).then((res) => {
          if (res.ok) {
            void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
            void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
          }
        });
      }
    },
    [slug, queryClient],
  );

  // Sync ani.pm iframe bootstrap ONLY when navigation/controls changed outside the iframe
  // (e.g. clicking an episode in our grid, Prev/Next buttons, browser Back, or switching servers).
  useEffect(() => {
    if (isItaProvider) return;
    const synced = anipmSyncedRef.current;
    if (
      synced.anilistId === anilistId &&
      synced.ep === activeEpNumber &&
      synced.lang === effectiveLang &&
      synced.hardsub === effectiveHardsub
    ) {
      return;
    }
    const resumeAt = readCachedStart(slug, activeEpNumber);
    anipmSyncedRef.current = {
      anilistId,
      ep: activeEpNumber,
      lang: effectiveLang,
      hardsub: effectiveHardsub,
    };
    handshakeDoneRef.current = false;
    setSyncConnected(false);
    setAnipmIframeSeed((prev) => ({
      anilistId,
      ep: activeEpNumber,
      lang: effectiveLang,
      hardsub: effectiveHardsub,
      start: resumeAt > 3 ? resumeAt : 0,
      nonce: prev.nonce + 1,
    }));
  }, [
    isItaProvider,
    anilistId,
    slug,
    activeEpNumber,
    effectiveLang,
    effectiveHardsub,
    readCachedStart,
  ]);

  // Reset per-episode tracking state, fetch authoritative server marker, and record play.
  // Deliberately omits `snapshot`/`anime` from deps so background metadata refetches never wipe progress.
  useEffect(() => {
    let cancelled = false;
    const fromInternalAnipmSwitch = anipmInternalSwitchRef.current;
    anipmInternalSwitchRef.current = false;
    trackingEpRef.current = activeEpNumber;

    const initialGuess = readCachedStart(slug, activeEpNumber);
    liveTimeRef.current = 0;
    durationRef.current = 0;
    hasValidPlaybackRef.current = false;
    markerLoadedRef.current = false;
    completedRef.current = false;
    startupTargetRef.current = initialGuess;
    startupAtRef.current = Date.now();
    lastSavedMarkerRef.current = -1;
    lastSaveAtRef.current = 0;
    autoMarkedRef.current = false;
    pendingAnipmSeekRef.current = null;
    if (!fromInternalAnipmSwitch) {
      handshakeDoneRef.current = false;
      setSyncConnected(false);
    }
    setLiveTimeDisplay(0);
    setShowNextOverlay(false);
    setForceItaEmbed(false);
    setItaFatal(false);

    void (async () => {
      const serverRes = await getWatchMarker({
        data: { slug, season: 1, episode: activeEpNumber },
      });
      if (cancelled) return;
      let resolvedSec: number;
      if (serverRes !== null) {
        // Server is source of truth (including marker=0 after dismiss/completion on another device)
        resolvedSec = Math.max(0, Math.floor(serverRes.marker));
        writeLocalMarker(slug, accountId, activeEpNumber, resolvedSec);
      } else {
        resolvedSec = readLocalMarker(slug, accountId, activeEpNumber);
      }
      markerLoadedRef.current = true;
      startupTargetRef.current = resolvedSec;

      if (!hasValidPlaybackRef.current) {
        setLockedStart((prev) =>
          prev.key === episodeKey && prev.sec === resolvedSec
            ? prev
            : { key: episodeKey, sec: resolvedSec },
        );
      }

      // If ani.pm switched internally (via Next/Prev inside the player) or booted with start=0
      // while our server holds a saved resume marker, seek the live player without reloading it.
      if (!isItaProvider && resolvedSec > 3 && !hasValidPlaybackRef.current) {
        const seedStart = anipmIframeSeed.start;
        if (fromInternalAnipmSwitch || Math.abs(seedStart - resolvedSec) > 5) {
          pendingAnipmSeekRef.current = resolvedSec;
          if (handshakeDoneRef.current && sendAnipmCommand("seek", { time: resolvedSec })) {
            // Also keep pending until playback advances near target or ready fires once
            startupAtRef.current = Date.now();
          }
        }
      }

      const snap = snapshotRef.current;
      if (snap && !cancelled) {
        const played = await recordPlay({
          data: {
            slug,
            title: snap,
            season: 1,
            episode: activeEpNumber,
          },
        });
        if (!cancelled && played.ok && lastSavedMarkerRef.current < 0 && !completedRef.current) {
          void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, activeEpNumber, accountId, episodeKey, isItaProvider, readCachedStart, queryClient]);

  // Reset ITA fallback flags when switching provider or audio language
  useEffect(() => {
    setForceItaEmbed(false);
    setItaFatal(false);
  }, [activeProvider, effectiveLang]);

  const handleProgress = useCallback(
    (timeSec: number, durSec: number, ended: boolean, isManualSeek = false) => {
      if (Number.isFinite(durSec) && durSec > 0) {
        durationRef.current = durSec;
      }

      if (isManualSeek) {
        completedRef.current = false;
        startupTargetRef.current = 0;
        pendingAnipmSeekRef.current = null;
        if (Number.isFinite(timeSec) && timeSec >= 0) {
          liveTimeRef.current = timeSec;
          hasValidPlaybackRef.current = true;
          setLiveTimeDisplay(Math.floor(timeSec));
        }
      } else if (Number.isFinite(timeSec) && timeSec >= 0) {
        // Ignore pre-seek 0..2s packets emitted while the player is still jumping to the saved resume point
        if (
          !ended &&
          !hasValidPlaybackRef.current &&
          startupTargetRef.current > 3 &&
          timeSec < 3 &&
          Date.now() - startupAtRef.current < 8000
        ) {
          return;
        }
        if (
          pendingAnipmSeekRef.current !== null &&
          Math.abs(timeSec - pendingAnipmSeekRef.current) <= 5
        ) {
          pendingAnipmSeekRef.current = null;
        }
        // Avoid overwriting real liveTime with a synthetic 0 emitted on media end
        if (!(timeSec === 0 && liveTimeRef.current > 10 && ended)) {
          liveTimeRef.current = timeSec;
        }
        if (timeSec >= 2) {
          hasValidPlaybackRef.current = true;
          setLiveTimeDisplay(Math.floor(timeSec));
        }
      }

      const dur = durationRef.current;
      const reachedEnd =
        ended || (dur > 60 && liveTimeRef.current > 30 && liveTimeRef.current >= dur - 15);
      if (reachedEnd) {
        triggerAutoMarkWatched();
        saveCompletedMarker();
        if (ended) {
          setShowNextOverlay(true);
        }
        return;
      }

      persistMarker(false);
    },
    [persistMarker, saveCompletedMarker, triggerAutoMarkWatched],
  );

  // Flush marker on tab hide, page unload, or episode unmount (scoped to epAtMount so internal
  // episodechange transitions never double-flush onto the wrong episode).
  useEffect(() => {
    const epAtMount = activeEpNumber;
    const flush = () => {
      if (trackingEpRef.current === epAtMount) {
        persistMarkerRef.current(true, epAtMount);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      flush();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [slug, activeEpNumber]);

  // Synchronize route, episode grid, and marker tracking when ani.pm changes episode or language
  // internally (e.g. clicking Next/Prev or SUB/DUB inside the embedded ani.pm player).
  const syncFromAnipmState = useCallback(
    (stateObj: Record<string, unknown> | undefined): boolean => {
      if (!stateObj) return false;

      const rawEp = Number(stateObj["episode"]);
      const reportedEp = Number.isInteger(rawEp) && rawEp >= 1 ? rawEp : null;
      const rawLang = stateObj["lang"];
      const reportedLang: AnimeAudioLang | null =
        rawLang === "sub" || rawLang === "dub" ? rawLang : null;
      const reportedHardsub = typeof stateObj["hardsub"] === "boolean" ? stateObj["hardsub"] : null;

      const prevEp = trackingEpRef.current;
      const epChanged = reportedEp !== null && reportedEp !== prevEp;
      const langChanged = reportedLang !== null && reportedLang !== effectiveLang;
      const hardsubChanged = reportedHardsub !== null && reportedHardsub !== effectiveHardsub;

      if (!epChanged && !langChanged && !hardsubChanged) {
        return false;
      }

      const nextEp = reportedEp ?? prevEp;
      const nextLang = reportedLang ?? effectiveLang;
      const nextHardsub = reportedHardsub ?? effectiveHardsub;

      if (epChanged) {
        // Flush or complete the PREVIOUS episode before switching trackingEpRef
        const dur = durationRef.current;
        if (dur > 60 && liveTimeRef.current > 30 && liveTimeRef.current >= dur - 25) {
          triggerAutoMarkWatched(prevEp);
          saveCompletedMarker(prevEp);
        } else {
          persistMarkerRef.current(true, prevEp);
        }

        // Switch tracking synchronously so any immediately following timeupdate belongs to nextEp
        trackingEpRef.current = nextEp;
        anipmInternalSwitchRef.current = true;
        liveTimeRef.current = 0;
        durationRef.current = 0;
        hasValidPlaybackRef.current = false;
        markerLoadedRef.current = false;
        completedRef.current = false;
        lastSavedMarkerRef.current = -1;
        lastSaveAtRef.current = 0;
        autoMarkedRef.current = false;
        startupAtRef.current = Date.now();
        setLiveTimeDisplay(0);
        setShowNextOverlay(false);
      }

      anipmSyncedRef.current = {
        anilistId,
        ep: nextEp,
        lang: nextLang,
        hardsub: nextHardsub,
      };

      if (hardsubChanged) {
        setHardsub(nextHardsub);
      }

      if (epChanged || langChanged) {
        void navigate({
          search: {
            ep: nextEp,
            lang: nextLang,
            ...(requestedProvider ? { provider: requestedProvider } : {}),
            ...(from ? { from } : {}),
          },
          replace: !epChanged,
        });
      }

      return epChanged;
    },
    [
      anilistId,
      effectiveLang,
      effectiveHardsub,
      requestedProvider,
      from,
      navigate,
      saveCompletedMarker,
      triggerAutoMarkWatched,
    ],
  );

  // Two-way ani.pm postMessage listener (SDK v1 + legacy fallback)
  useEffect(() => {
    if (!embedOrigin || isItaProvider) return;

    function applyPendingAnipmSeek() {
      const target = pendingAnipmSeekRef.current;
      if (target !== null && target > 3 && !hasValidPlaybackRef.current) {
        if (sendAnipmCommand("seek", { time: target })) {
          pendingAnipmSeekRef.current = null;
        }
      }
    }

    function onMessage(ev: MessageEvent) {
      if (ev.origin !== embedOrigin) return;
      const raw = ev.data;
      if (!raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;

      // 1. Official anipm.player v1 envelope
      if (msg["ns"] === "anipm.player" && msg["v"] === 1) {
        if (msg["id"] === 0 && msg["ok"] === true) {
          handshakeDoneRef.current = true;
          setSyncConnected(true);
          const result = msg["result"] as Record<string, unknown> | undefined;
          const state = result?.["state"] as Record<string, unknown> | undefined;
          const switched = syncFromAnipmState(state);
          applyPendingAnipmSeek();
          if (!switched && state) {
            const ct = Number(state["currentTime"]);
            const dur = Number(state["duration"]);
            if (Number.isFinite(ct) && ct > 0) handleProgress(ct, dur, false);
          }
          return;
        }

        const eventName = typeof msg["event"] === "string" ? msg["event"] : "";
        const data = (msg["data"] as Record<string, unknown> | undefined) ?? {};
        if (eventName) {
          handshakeDoneRef.current = true;
          setSyncConnected(true);
        }

        if (eventName === "episodechange" || eventName === "languagechange") {
          syncFromAnipmState(data);
          return;
        }

        if (eventName === "loaded" || eventName === "ready") {
          const switched = syncFromAnipmState(data);
          if (!switched) {
            applyPendingAnipmSeek();
          }
          return;
        }

        // Snapshot events (play/playing/pause/seeked/ended) carry `episode`, so check for
        // any episode drift before attributing playback time to the current episode.
        const switched = syncFromAnipmState(data);
        if (switched) return;

        const ct = Number(data["currentTime"]);
        const dur = Number(data["duration"]);
        if (eventName === "timeupdate" || eventName === "play" || eventName === "playing") {
          if (eventName === "play" || eventName === "playing") {
            applyPendingAnipmSeek();
          }
          handleProgress(ct, dur, false);
        } else if (eventName === "pause") {
          handleProgress(ct, dur, false);
          persistMarker(true);
        } else if (eventName === "seeked") {
          handleProgress(ct, dur, false, true);
          persistMarker(true);
        } else if (eventName === "ended") {
          handleProgress(ct, dur, true);
        }
        return;
      }

      // 2. Legacy ani.pm events (emitted even without handshake)
      const legacyEvent = typeof msg["event"] === "string" ? msg["event"] : "";
      if (legacyEvent === "time" || legacyEvent === "complete") {
        setSyncConnected(true);
        const ct = Number(msg["time"]);
        const dur = Number(msg["duration"]);
        handleProgress(ct, dur, legacyEvent === "complete");
        return;
      }

      if (msg["type"] === "watching-log") {
        setSyncConnected(true);
        const ct = Number(msg["currentTime"]);
        const dur = Number(msg["duration"]);
        handleProgress(ct, dur, false);
      }
    }

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    embedOrigin,
    isItaProvider,
    handleProgress,
    persistMarker,
    sendAnipmCommand,
    syncFromAnipmState,
  ]);

  // Handshake helper called when iframe loads
  const startHandshake = useCallback(() => {
    if (!embedOrigin) return;
    let attempts = 0;
    const sendHello = () => {
      if (handshakeDoneRef.current || attempts >= 15) return;
      attempts += 1;
      try {
        iframeRef.current?.contentWindow?.postMessage(
          { ns: "anipm.player", v: 1, cmd: "hello", id: 0, args: { sdk: "1.5.2" } },
          embedOrigin,
        );
      } catch {
        // ignore postMessage errors
      }
      if (!handshakeDoneRef.current && attempts < 15) {
        window.setTimeout(sendHello, 400);
      }
    };
    sendHello();
  }, [embedOrigin]);

  // Fullscreen listener
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  useEffect(() => {
    if (!isPseudoFullscreen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setIsPseudoFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isPseudoFullscreen]);

  function toggleFullscreen() {
    if (isPseudoFullscreen) {
      setIsPseudoFullscreen(false);
      return;
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
      return;
    }
    const target = playerShellRef.current;
    if (target && typeof target.requestFullscreen === "function") {
      void target.requestFullscreen().catch(() => {
        setIsPseudoFullscreen(true);
      });
    } else {
      setIsPseudoFullscreen(true);
    }
  }

  function goToEpisode(epNum: number, langOverride?: AnimeAudioLang) {
    persistMarker(true);
    setShowNextOverlay(false);
    void navigate({
      search: {
        ep: epNum,
        lang: langOverride ?? effectiveLang,
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        ...(from ? { from } : {}),
      },
      replace: false,
    });
  }

  function switchLanguage(nextLang: AnimeAudioLang) {
    if (nextLang === effectiveLang) return;
    persistMarker(true);
    const resumeAt =
      hasValidPlaybackRef.current && liveTimeRef.current > 3
        ? Math.floor(liveTimeRef.current)
        : startSec;
    const safeStart = resumeAt > 3 ? resumeAt : 0;
    handshakeDoneRef.current = false;
    hasValidPlaybackRef.current = false;
    startupTargetRef.current = safeStart;
    startupAtRef.current = Date.now();
    setSyncConnected(false);
    setForceItaEmbed(false);
    setItaFatal(false);
    setLockedStart({ key: episodeKey, sec: safeStart });
    if (!isItaProvider) {
      const nextHardsub = Boolean(
        hardsub &&
        activeEpisode &&
        (nextLang === "dub" ? activeEpisode.available.dubHard : activeEpisode.available.subHard),
      );
      anipmSyncedRef.current = {
        anilistId,
        ep: activeEpNumber,
        lang: nextLang,
        hardsub: nextHardsub,
      };
      setAnipmIframeSeed((prev) => ({
        anilistId,
        ep: activeEpNumber,
        lang: nextLang,
        hardsub: nextHardsub,
        start: safeStart,
        nonce: prev.nonce + 1,
      }));
    }
    void navigate({
      search: {
        ep: activeEpNumber,
        lang: nextLang,
        ...(requestedProvider ? { provider: requestedProvider } : {}),
        ...(from ? { from } : {}),
      },
      replace: true,
    });
  }

  function switchProvider(nextProvider: AnimeProviderId, langOverride?: AnimeAudioLang) {
    if (nextProvider === activeProvider && (!langOverride || langOverride === effectiveLang)) {
      return;
    }
    persistMarker(true);
    const resumeAt =
      hasValidPlaybackRef.current && liveTimeRef.current > 3
        ? Math.floor(liveTimeRef.current)
        : startSec;
    const safeStart = resumeAt > 3 ? resumeAt : 0;
    const targetLang = langOverride ?? effectiveLang;
    handshakeDoneRef.current = false;
    hasValidPlaybackRef.current = false;
    startupTargetRef.current = safeStart;
    startupAtRef.current = Date.now();
    setSyncConnected(false);
    setForceItaEmbed(false);
    setItaFatal(false);
    setLockedStart({ key: episodeKey, sec: safeStart });
    if (!isItaAnimeProvider(nextProvider)) {
      const clampedLang: AnimeAudioLang =
        activeEpisode &&
        targetLang === "dub" &&
        !activeEpisode.available.dub &&
        activeEpisode.available.sub
          ? "sub"
          : activeEpisode &&
              targetLang === "sub" &&
              !activeEpisode.available.sub &&
              activeEpisode.available.dub
            ? "dub"
            : targetLang;
      const nextHardsub = Boolean(
        hardsub &&
        activeEpisode &&
        (clampedLang === "dub" ? activeEpisode.available.dubHard : activeEpisode.available.subHard),
      );
      anipmSyncedRef.current = {
        anilistId,
        ep: activeEpNumber,
        lang: clampedLang,
        hardsub: nextHardsub,
      };
      setAnipmIframeSeed((prev) => ({
        anilistId,
        ep: activeEpNumber,
        lang: clampedLang,
        hardsub: nextHardsub,
        start: safeStart,
        nonce: prev.nonce + 1,
      }));
    }
    void navigate({
      search: {
        ep: activeEpNumber,
        lang: targetLang,
        provider: nextProvider,
        ...(from ? { from } : {}),
      },
      replace: true,
    });
  }

  function toggleHardsub() {
    persistMarker(true);
    const resumeAt =
      hasValidPlaybackRef.current && liveTimeRef.current > 3
        ? Math.floor(liveTimeRef.current)
        : startSec;
    const safeStart = resumeAt > 3 ? resumeAt : 0;
    const nextHardsub = !hardsub && canHardsub;
    handshakeDoneRef.current = false;
    hasValidPlaybackRef.current = false;
    startupTargetRef.current = safeStart;
    startupAtRef.current = Date.now();
    setSyncConnected(false);
    setLockedStart({ key: episodeKey, sec: safeStart });
    if (!isItaProvider) {
      anipmSyncedRef.current = {
        anilistId,
        ep: activeEpNumber,
        lang: effectiveLang,
        hardsub: nextHardsub,
      };
      setAnipmIframeSeed((prev) => ({
        anilistId,
        ep: activeEpNumber,
        lang: effectiveLang,
        hardsub: nextHardsub,
        start: safeStart,
        nonce: prev.nonce + 1,
      }));
    }
    setHardsub((prev) => !prev);
  }

  async function toggleWatchedCurrent() {
    if (!anime) return;
    setWatchedBusy(true);
    const res = isCurrentWatched
      ? await unmarkWatched({ data: { slug, season: 1, episode: activeEpNumber } })
      : await markWatched({
          data: {
            slug,
            season: 1,
            episode: activeEpNumber,
            durationMinutes: anime.durationMinutes || 24,
          },
        });
    setWatchedBusy(false);
    if (res.ok) {
      void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
    }
  }

  const episodeChunks = useMemo(() => {
    const chunks: { label: string; episodes: typeof episodes }[] = [];
    for (let i = 0; i < episodes.length; i += CHUNK_SIZE) {
      const slice = episodes.slice(i, i + CHUNK_SIZE);
      const first = slice[0];
      const last = slice[slice.length - 1];
      if (!first || !last) continue;
      chunks.push({
        label: t("anime_episodeRange", { start: first.number, end: last.number }),
        episodes: slice,
      });
    }
    return chunks;
  }, [episodes, t]);

  if (!anime) {
    return (
      <div className="mx-auto max-w-lg space-y-4 rounded-2xl border border-border bg-card p-8 text-center">
        <h1 className="font-display text-2xl font-bold text-foreground">{t("anime_notFound")}</h1>
        <Button asChild>
          <Link to="/anime">{t("anime_backToAnime")}</Link>
        </Button>
      </div>
    );
  }

  const safeChunkIdx = Math.min(chunkIndex, Math.max(0, episodeChunks.length - 1));
  const visibleEpisodes = episodeChunks[safeChunkIdx]?.episodes ?? [];
  const dubAvailable = isItaProvider
    ? itaAvailableLangs
      ? itaAvailableLangs.dub
      : true
    : Boolean(activeEpisode?.available.dub);
  const subAvailable = isItaProvider
    ? itaAvailableLangs
      ? itaAvailableLangs.sub
      : true
    : activeEpisode
      ? activeEpisode.available.sub
      : true;
  const otherItaProviders = enabledProviders.filter(
    (p) => isItaAnimeProvider(p.id) && p.id !== activeProvider,
  );
  const hasAniPmEnabled = enabledProviders.some((p) => p.id === "anipm");

  let itaErrorMessage: string | null = null;
  if (itaError || itaFatal) {
    const code = itaError?.code ?? "unavailable";
    if (code === "lang_unavailable") {
      const langLabel = effectiveLang === "dub" ? t("anime_playerDubIta") : t("anime_playerSubIta");
      itaErrorMessage = t("anime_playerItaLangUnavailable", {
        lang: langLabel,
        provider: activeProviderLabel,
      });
    } else if (code === "not_found") {
      itaErrorMessage = t("anime_playerItaNotFound", { provider: activeProviderLabel });
    } else if (code === "blocked") {
      itaErrorMessage = t("anime_playerItaBlocked", { provider: activeProviderLabel });
    } else {
      itaErrorMessage = t("anime_playerItaError", { provider: activeProviderLabel });
    }
  }

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="sm" className="gap-1.5">
            <Link
              to="/anime/$id"
              params={{ id: String(anime.anilistId) }}
              search={from && !from.startsWith("/anime/") ? { from } : {}}
            >
              <ArrowLeft className="size-3.5" />
              {t("anime_playerBackToSeries")}
            </Link>
          </Button>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate font-display text-lg font-bold text-foreground sm:text-xl">
                {locale === "it" && anime.italianTitle ? anime.italianTitle : anime.title}
              </h1>
              <span className="shrink-0 rounded-md bg-primary/20 px-2 py-0.5 text-xs font-bold text-primary ring-1 ring-primary/40">
                {t("anime_epShort", { ep: activeEpNumber })}
              </span>
            </div>
            {activeEpisode?.title ? (
              <p className="truncate text-xs text-muted-foreground">{activeEpisode.title}</p>
            ) : anime.nativeTitle ? (
              <p className="truncate text-xs text-muted-foreground">{anime.nativeTitle}</p>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
              syncConnected
                ? "border-accent/45 bg-accent/15 text-accent"
                : "border-border bg-card text-muted-foreground"
            }`}
          >
            <Radio className={`size-3 ${syncConnected ? "animate-pulse" : ""}`} />
            {syncConnected ? t("anime_playerSyncConnected") : t("anime_playerSyncWaiting")}
            {liveTimeDisplay > 0 ? ` · ${formatWatchPosition(liveTimeDisplay)}` : ""}
          </span>

          <Button
            type="button"
            variant={isCurrentWatched ? "secondary" : "outline"}
            size="sm"
            disabled={watchedBusy}
            onClick={() => void toggleWatchedCurrent()}
            className="gap-1.5 text-xs"
          >
            {watchedBusy ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : isCurrentWatched ? (
              <CheckCircle2 className="size-3.5 text-accent" />
            ) : (
              <Circle className="size-3.5" />
            )}
            {isCurrentWatched ? t("anime_playerWatched") : t("anime_playerMarkWatched")}
          </Button>
        </div>
      </div>

      <div
        ref={playerShellRef}
        className={
          isPseudoFullscreen
            ? "fixed inset-0 z-[100] flex flex-col bg-black p-2"
            : "relative overflow-hidden rounded-2xl border border-primary/35 bg-black shadow-[0_24px_70px_-28px_rgba(244,63,142,0.45)]"
        }
      >
        {isPseudoFullscreen ? (
          <div className="mb-2 flex items-center justify-end">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setIsPseudoFullscreen(false)}
              className="gap-1.5"
            >
              <Minimize2 className="size-4" />
              {t("anime_playerExitFullscreen")}
            </Button>
          </div>
        ) : null}

        <div
          className={
            isPseudoFullscreen || isFullscreen
              ? "relative h-full w-full flex-1"
              : "relative aspect-video w-full"
          }
        >
          {isItaProvider ? (
            itaStreamQuery.isPending ? (
              <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
                <Loader2 className="size-8 animate-spin text-primary" />
                <p className="text-sm font-medium text-foreground">
                  {t("anime_playerResolving", { provider: activeProviderLabel })}
                </p>
                {hasAniPmEnabled ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => switchProvider("anipm")}
                  >
                    {t("anime_playerSwitchToAniPm")}
                  </Button>
                ) : null}
              </div>
            ) : itaStream && !itaFatal ? (
              isDirectItaPlayback ? (
                <HlsPlayer
                  key={`${activeProvider}:${effectiveLang}:${itaStream.url}`}
                  src={itaStream.url}
                  mediaType={itaStream.playbackType === "mp4" ? "mp4" : "hls"}
                  title={`${anime.title} — EP ${activeEpNumber}`}
                  initialSeconds={startSec > 3 ? startSec : undefined}
                  onPlay={(sec) => {
                    setSyncConnected(true);
                    handleProgress(sec, durationRef.current, false);
                  }}
                  onTimeUpdate={(sec, dur) => {
                    if (sec > 0) setSyncConnected(true);
                    handleProgress(sec, dur ?? durationRef.current, false);
                  }}
                  onPause={(sec) => {
                    handleProgress(sec, durationRef.current, false);
                    persistMarker(true);
                  }}
                  onSeek={(sec) => {
                    handleProgress(sec, durationRef.current, false, true);
                    persistMarker(true);
                  }}
                  onEnded={() => {
                    handleProgress(
                      durationRef.current || liveTimeRef.current,
                      durationRef.current,
                      true,
                    );
                  }}
                  onFatal={() => {
                    if (itaStream.embedUrl && !forceItaEmbed) {
                      setForceItaEmbed(true);
                    } else {
                      setItaFatal(true);
                    }
                  }}
                />
              ) : (
                <iframe
                  key={`${activeProvider}:embed:${itaStream.embedUrl ?? itaStream.url}`}
                  src={itaStream.embedUrl ?? itaStream.url}
                  title={`${anime.title} — EP ${activeEpNumber} (${activeProviderLabel})`}
                  allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                  allowFullScreen
                  referrerPolicy="origin"
                  className="h-full w-full border-0"
                />
              )
            ) : (
              <div className="flex h-full w-full flex-col items-center justify-center gap-4 p-6 text-center">
                <AlertCircle className="size-8 text-primary" />
                <p className="max-w-md text-sm text-foreground">
                  {itaErrorMessage ?? t("anime_playerUnavailable")}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {itaError?.code === "lang_unavailable" &&
                  effectiveLang === "dub" &&
                  itaAvailableLangs?.sub ? (
                    <Button type="button" size="sm" onClick={() => switchLanguage("sub")}>
                      {t("anime_playerSwitchToSubIta")}
                    </Button>
                  ) : null}
                  {itaError?.code === "lang_unavailable" &&
                  effectiveLang === "sub" &&
                  itaAvailableLangs?.dub ? (
                    <Button type="button" size="sm" onClick={() => switchLanguage("dub")}>
                      {t("anime_playerSwitchToDubIta")}
                    </Button>
                  ) : null}
                  {otherItaProviders.map((prov) => (
                    <Button
                      key={prov.id}
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => switchProvider(prov.id)}
                    >
                      {t("anime_playerTryProvider", { provider: prov.label })}
                    </Button>
                  ))}
                  {hasAniPmEnabled ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => switchProvider("anipm")}
                    >
                      {t("anime_playerSwitchToAniPm")}
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setItaFatal(false);
                      setForceItaEmbed(false);
                      void itaStreamQuery.refetch();
                    }}
                    className="gap-1.5"
                  >
                    <RefreshCw className="size-3.5" />
                    {t("anime_playerRetry")}
                  </Button>
                </div>
              </div>
            )
          ) : embedUrl ? (
            <iframe
              key={`${embedUrl}#${anipmIframeSeed.nonce}`}
              ref={iframeRef}
              src={embedUrl}
              title={`${anime.title} — EP ${activeEpNumber}`}
              onLoad={startHandshake}
              allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
              allowFullScreen
              referrerPolicy="origin"
              className="h-full w-full border-0"
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <Sparkles className="size-8 text-primary" />
              <p>{t("anime_playerUnavailable")}</p>
            </div>
          )}

          {showNextOverlay && nextEpisode ? (
            <div className="absolute inset-0 z-20 flex items-center justify-center bg-background/85 p-4 backdrop-blur-md">
              <div className="w-full max-w-md space-y-4 rounded-2xl border border-primary/50 bg-card p-6 text-center shadow-2xl">
                <p className="text-xs font-semibold uppercase tracking-widest text-accent">
                  {t("anime_playerEpisodeFinished", { ep: activeEpNumber })}
                </p>
                <h2 className="font-display text-xl font-bold text-foreground">
                  {t("anime_playerUpNext", { ep: nextEpisode.number })}
                </h2>
                {nextEpisode.title ? (
                  <p className="text-sm text-muted-foreground">{nextEpisode.title}</p>
                ) : null}
                <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                  <Button
                    type="button"
                    size="lg"
                    onClick={() => goToEpisode(nextEpisode.number)}
                    className="gap-2"
                  >
                    <Play className="size-4 fill-current" />
                    {t("anime_playerWatchNext", { ep: nextEpisode.number })}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="lg"
                    onClick={() => setShowNextOverlay(false)}
                  >
                    {t("anime_playerDismissOverlay")}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/80 bg-card/85 p-3.5">
        <div className="flex flex-wrap items-center gap-2">
          {enabledProviders.length > 1 ? (
            <div
              className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-background/60 p-1"
              aria-label={t("anime_playerProvider")}
            >
              <Server className="ml-1.5 mr-0.5 size-3.5 text-muted-foreground" />
              {enabledProviders.map((prov) => {
                const isActive = prov.id === activeProvider;
                return (
                  <button
                    key={prov.id}
                    type="button"
                    onClick={() => switchProvider(prov.id)}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-bold transition-colors ${
                      isActive
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span>{prov.label}</span>
                    {prov.region === "it" ? (
                      <span
                        className={`rounded px-1 py-0 text-[9px] font-extrabold uppercase ${
                          isActive
                            ? "bg-primary-foreground/20 text-primary-foreground"
                            : "bg-emerald-500/15 text-emerald-400"
                        }`}
                      >
                        ITA
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="inline-flex rounded-lg border border-border bg-background/60 p-1">
            <button
              type="button"
              disabled={!subAvailable}
              onClick={() => switchLanguage("sub")}
              className={`rounded-md px-3 py-1 text-xs font-bold transition-colors disabled:opacity-40 ${
                effectiveLang === "sub"
                  ? "bg-accent text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {isItaProvider ? t("anime_playerSubIta") : t("anime_playerSub")}
            </button>
            <button
              type="button"
              disabled={!dubAvailable}
              onClick={() => switchLanguage("dub")}
              className={`rounded-md px-3 py-1 text-xs font-bold transition-colors disabled:opacity-40 ${
                effectiveLang === "dub"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {isItaProvider ? t("anime_playerDubIta") : t("anime_playerDub")}
            </button>
          </div>

          {canHardsub ? (
            <Button
              type="button"
              variant={effectiveHardsub ? "secondary" : "outline"}
              size="sm"
              onClick={toggleHardsub}
              className="gap-1.5 text-xs"
            >
              <Subtitles className="size-3.5 text-accent" />
              {effectiveHardsub ? t("anime_playerHardsub") : t("anime_playerSoftsub")}
            </Button>
          ) : null}

          {isDirectItaPlayback && itaStream?.embedUrl ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setForceItaEmbed(true)}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {t("anime_playerUseEmbed")}
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!prevEpisode}
            onClick={() => prevEpisode && goToEpisode(prevEpisode.number)}
            className="gap-1 text-xs"
          >
            <ChevronLeft className="size-4" />
            {t("anime_playerPrevEp")}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={!nextEpisode}
            onClick={() => nextEpisode && goToEpisode(nextEpisode.number)}
            className="gap-1 text-xs"
          >
            {t("anime_playerNextEp")}
            <ChevronRight className="size-4" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={toggleFullscreen}
            className="gap-1.5 text-xs"
          >
            {isFullscreen || isPseudoFullscreen ? (
              <Minimize2 className="size-3.5" />
            ) : (
              <Maximize2 className="size-3.5" />
            )}
            <span className="hidden sm:inline">
              {isFullscreen || isPseudoFullscreen
                ? t("anime_playerExitFullscreen")
                : t("anime_playerFullscreen")}
            </span>
          </Button>
        </div>
      </div>

      {isItaProvider && itaStream ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {t("anime_playerItaMatched", {
              provider: activeProviderLabel,
              title: itaStream.matchedTitle,
            })}
          </span>
          <span className="rounded-full border border-border bg-card px-2 py-0.5 font-mono text-[11px]">
            {isDirectItaPlayback
              ? t("anime_playerItaDirect", { format: itaStream.playbackType.toUpperCase() })
              : t("anime_playerItaEmbed")}
          </span>
        </div>
      ) : null}

      <p className="text-xs text-muted-foreground">
        {isItaProvider ? t("anime_playerItaTip") : t("anime_playerTip")}
      </p>

      {episodes.length > 0 ? (
        <section className="space-y-3 rounded-2xl border border-border/80 bg-card/75 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-lg font-semibold text-foreground">
              {t("anime_episodesTitle")}
            </h2>
            <span className="text-xs text-muted-foreground">
              {t("anime_episodeCount", { count: episodes.length })}
            </span>
          </div>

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
                      : "border-border/80 bg-background/50 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {chunk.label}
                </button>
              ))}
            </ScrollableRow>
          ) : null}

          <div className="grid grid-cols-5 gap-2 sm:grid-cols-8 md:grid-cols-10 lg:grid-cols-12">
            {visibleEpisodes.map((ep) => {
              const isActive = ep.number === activeEpNumber;
              const isWatched = watchedEpSet.has(ep.number);
              return (
                <button
                  key={ep.number}
                  type="button"
                  onClick={() => goToEpisode(ep.number)}
                  title={ep.title ?? `EP ${ep.number}`}
                  className={`relative flex h-10 items-center justify-center rounded-lg border font-display text-xs font-bold transition-all ${
                    isActive
                      ? "border-primary bg-primary text-primary-foreground shadow-[0_0_16px_-4px_rgba(244,63,142,0.9)]"
                      : isWatched
                        ? "border-accent/45 bg-accent/15 text-accent hover:border-primary/60"
                        : "border-border/80 bg-background/50 text-foreground hover:border-primary/60 hover:bg-primary/10"
                  }`}
                >
                  <span>{ep.number}</span>
                  {isWatched && !isActive ? (
                    <span className="absolute right-1 top-1 size-1.5 rounded-full bg-accent" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
