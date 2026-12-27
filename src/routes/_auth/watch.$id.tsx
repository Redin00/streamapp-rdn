import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, createFileRoute, notFound } from "@tanstack/react-router";
import { queryOptions, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  FlaskConical,
  Languages,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  Server,
  SkipBack,
  SkipForward,
  Users,
} from "lucide-react";
import { z } from "zod";

import { HlsPlayer, type HlsPlayerHandle } from "@/components/HlsPlayer";
import { AdBlockPrompt, useAdBlockPrompt } from "@/components/AdBlockPrompt";
import {
  type BingeClockSnapshot,
  DEFAULT_EXP_AUDIO_OFFSET,
  ExperimentalAudioOverlay,
} from "@/components/ExperimentalAudioOverlay";
import { WatchTogetherDialog } from "@/components/WatchTogetherDialog";
import { ScrollableRow } from "@/components/ScrollableRow";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBrowserInfo } from "@/hooks/use-browser-info";
import {
  historyQuery,
  profileStatsQuery,
  scopedHistoryQuery,
  watchedQuery,
} from "@/lib/auth/queries";
import type { WatchEntry } from "@/lib/auth/types";
import {
  getWatchMarker,
  markWatched,
  recordPlay,
  updateWatchMarker,
} from "@/lib/library.functions";
import { getOrCreateGuestId, useWatchParty } from "@/lib/party/party-client";
import { createPartyRoom, getPartyRoom } from "@/lib/party/party.functions";
import type { PartyMedia } from "@/lib/party/types";
import { sanitizeBackTarget } from "@/lib/navigation";
import { getPlayerConfig, getStreamSource, getTitle } from "@/lib/streaming.functions";
import {
  buildEmbedUrl,
  formatPlaybackTime,
  getDefaultProviderForLang,
  getEnabledProviders,
  parsePlaybackTime,
  sendBingeCommand,
} from "@/lib/streaming/player";
import type { PlayerProviderId } from "@/lib/streaming/types";
import { useTranslation } from "@/lib/i18n-hook";

const titleQuery = (id: string, lang: "it" | "en") =>
  queryOptions({
    queryKey: ["title", id, lang],
    queryFn: () => getTitle({ data: { id, lang } }),
  });

const playerQuery = queryOptions({
  queryKey: ["player-config"],
  queryFn: () => getPlayerConfig(),
});

interface PlayerEventData {
  event?: string | undefined;
  currentTime?: number | undefined;
  duration?: number | undefined;
  time?: number | undefined;
  seconds?: number | undefined;
  position?: number | undefined;
  offset?: number | undefined;
  value?: number | undefined;
  video_id?: string | undefined;
}

interface PlayerMessagePayload {
  type?: string | undefined;
  event?: PlayerEventData | string | undefined;
  data?: PlayerEventData | undefined;
  info?: PlayerEventData | undefined;
  payload?: PlayerEventData | undefined;
  currentTime?: number | undefined;
  duration?: number | undefined;
  time?: number | undefined;
  seconds?: number | undefined;
  position?: number | undefined;
  value?: number | undefined;
}

export const Route = createFileRoute("/_auth/watch/$id")({
  validateSearch: (
    search: Record<string, unknown>,
  ): {
    s?: number | undefined;
    e?: number | undefined;
    party?: string | undefined;
    from?: string | undefined;
  } => {
    const parsed = z
      .object({
        s: z.coerce.number().int().positive().optional(),
        e: z.coerce.number().int().positive().optional(),
        party: z.string().optional(),
        from: z.string().max(500).optional(),
      })
      .safeParse(search);
    if (!parsed.success) return {};
    const safeFrom = sanitizeBackTarget(parsed.data.from);
    return {
      s: parsed.data.s,
      e: parsed.data.e,
      party: parsed.data.party,
      ...(safeFrom ? { from: safeFrom } : {}),
    };
  },
  loader: async ({ context, params }) => {
    const lang = (context as { initialLocale?: "it" | "en" }).initialLocale ?? "it";
    const [title] = await Promise.all([
      context.queryClient.ensureQueryData(titleQuery(params.id, lang)),
      context.queryClient.ensureQueryData(playerQuery),
    ]);
    if (!title) throw notFound();
    return { name: title.name };
  },
  head: ({ loaderData }) => ({
    meta: [
      {
        title: loaderData
          ? `Watch ${loaderData.name} - StreamApp - Rdn`
          : "Watch - StreamApp - Rdn",
      },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: WatchPage,
});

function WatchPage() {
  const { id } = Route.useParams();
  const { s, e, party: searchPartyCode, from } = Route.useSearch();
  const safeFrom = sanitizeBackTarget(from);
  const { viewer } = Route.useRouteContext();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { t, locale } = useTranslation();
  const { data: title } = useSuspenseQuery(titleQuery(id, locale));
  const { data: player } = useSuspenseQuery(playerQuery);
  const { data: watchedList } = useQuery(watchedQuery);

  const watchedSet = useMemo(() => {
    const set = new Set<string>();
    const targetSlug = title?.slug;
    if (!targetSlug) return set;
    for (const item of watchedList ?? []) {
      if (item.slug === targetSlug) {
        set.add(`${item.season}:${item.episode}`);
      }
    }
    return set;
  }, [watchedList, title?.slug]);

  const markedWatchedRef = useRef<string | null>(null);

  const isSeries = title?.type === "tv";
  const activeSeason = isSeries
    ? (title?.seasons.find((x) => x.number === s) ?? title?.seasons[0])
    : undefined;
  const activeEpisode = isSeries
    ? (activeSeason?.episodes.find((x) => x.number === e) ?? activeSeason?.episodes[0])
    : undefined;

  const nextEpisode = useMemo(() => {
    if (!activeSeason || !activeEpisode) return null;
    const currentIndex = activeSeason.episodes.findIndex(
      (ep) => ep.number === activeEpisode.number,
    );
    if (currentIndex >= 0 && currentIndex < activeSeason.episodes.length - 1) {
      const nextEp = activeSeason.episodes[currentIndex + 1];
      if (nextEp) {
        return {
          seasonNumber: activeSeason.number,
          episodeNumber: nextEp.number,
          name: nextEp.name,
        };
      }
    }
    if (title && title.seasons) {
      const currentSeasonIndex = title.seasons.findIndex((sn) => sn.number === activeSeason.number);
      if (currentSeasonIndex >= 0 && currentSeasonIndex < title.seasons.length - 1) {
        const nextSeason = title.seasons[currentSeasonIndex + 1];
        if (nextSeason && nextSeason.episodes && nextSeason.episodes.length > 0) {
          const firstEp = nextSeason.episodes[0];
          if (firstEp) {
            return {
              seasonNumber: nextSeason.number,
              episodeNumber: firstEp.number,
              name: firstEp.name,
            };
          }
        }
      }
    }
    return null;
  }, [title, activeSeason, activeEpisode]);

  const [hlsFailed, setHlsFailed] = useState(false);
  useEffect(() => setHlsFailed(false), [id, s, e]);

  const { browser: detectedBrowser, adblockActive, isIos } = useBrowserInfo();
  const adBlockPrompt = useAdBlockPrompt({ browser: detectedBrowser, adblockActive });

  // Default audio language automatically follows the site's selected language (it/en)
  const siteLang = locale === "en" ? "en" : "it";
  const [selectedLang, setSelectedLang] = useState<string>(siteLang);
  const partyLangRef = useRef<string>(siteLang);

  const enabledProviders = useMemo(() => getEnabledProviders(player), [player]);
  const defaultProviderId: PlayerProviderId = useMemo(
    () => getDefaultProviderForLang(player, siteLang),
    [player, siteLang],
  );
  const [selectedProvider, setSelectedProvider] = useState<PlayerProviderId>(defaultProviderId);

  // Ensure selectedProvider stays valid if /admin disables the current server
  useEffect(() => {
    if (enabledProviders.length === 0) return;
    if (!enabledProviders.some((p) => p.id === selectedProvider)) {
      const fallback = getDefaultProviderForLang(player, selectedLang);
      setSelectedProvider(fallback);
    }
  }, [enabledProviders, selectedProvider, player, selectedLang]);

  const activeProviderConfig =
    enabledProviders.find((p) => p.id === selectedProvider) ?? enabledProviders[0];

  const embedUrl = title?.tmdbId
    ? buildEmbedUrl(player, {
        tmdbId: title.tmdbId,
        type: title.type,
        season: activeSeason?.number,
        episode: activeEpisode?.number,
        lang: selectedLang,
        provider: selectedProvider,
        inParty: Boolean(searchPartyCode),
      })
    : null;

  const streamQuery = useQuery({
    queryKey: [
      "stream",
      title?.tmdbId,
      title?.type,
      activeSeason?.number,
      activeEpisode?.number,
      selectedLang,
    ],
    queryFn: () => {
      if (!title?.tmdbId) return null;
      return getStreamSource({
        data: {
          tmdbId: title.tmdbId,
          type: title.type,
          season: activeSeason?.number,
          episode: activeEpisode?.number,
          lang: selectedLang,
        },
      });
    },
    enabled: Boolean(title?.tmdbId && selectedProvider === "vixsrc" && !embedUrl),
    retry: false,
    staleTime: 5 * 60 * 1000,
  });

  const playlistUrl =
    selectedProvider === "vixsrc" && !embedUrl ? (streamQuery.data?.playlistUrl ?? null) : null;

  // --- Experimental Vixsrc Italian mini-iframe audio overlay for BingeAPI ---
  const vixsrcEnabled = enabledProviders.some((p) => p.id === "vixsrc");
  const [expAudioEnabled, setExpAudioEnabled] = useState(false);
  const expAudioEnabledRef = useRef(false);
  expAudioEnabledRef.current = expAudioEnabled;
  const [expAudioOffset, setExpAudioOffset] = useState(DEFAULT_EXP_AUDIO_OFFSET);
  const [expAudioAutoFollow, setExpAudioAutoFollow] = useState(true);
  const expAudioAutoFollowRef = useRef(true);
  expAudioAutoFollowRef.current = expAudioAutoFollow && !isIos;
  const [expBingeClock, setExpBingeClock] = useState<BingeClockSnapshot>({
    time: 0,
    telemetryAt: 0,
    isPlaying: false,
  });
  const [expUserPauseTick, setExpUserPauseTick] = useState(0);
  const [expUserPlayTick, setExpUserPlayTick] = useState(0);
  const [expUserSeekTick, setExpUserSeekTick] = useState(0);
  const expLastTimeUpdateAtRef = useRef(0);
  // Suppresses echo back into ExperimentalAudioOverlay when the overlay itself pauses/seeks/plays BingeAPI
  const expCommandSuppressUntilRef = useRef(0);
  const expPauseSuppressUntilRef = useRef(0);
  const expPlaySuppressUntilRef = useRef(0);

  const expOffsetKey = `exp-audio-offset:${id}:${activeSeason?.number ?? 0}:${activeEpisode?.number ?? 0}`;

  useEffect(() => {
    try {
      const rawOffset = localStorage.getItem(expOffsetKey);
      const parsed = rawOffset !== null ? Number.parseFloat(rawOffset) : DEFAULT_EXP_AUDIO_OFFSET;
      setExpAudioOffset(
        Number.isFinite(parsed) ? Math.min(120, Math.max(-120, parsed)) : DEFAULT_EXP_AUDIO_OFFSET,
      );
      const rawAuto = localStorage.getItem("exp-audio-autofollow");
      if (rawAuto !== null) setExpAudioAutoFollow(rawAuto === "1");
    } catch {
      // Ignore storage errors
    }
  }, [expOffsetKey]);

  useEffect(() => {
    if (selectedProvider !== "bingeapi" && expAudioEnabled) {
      setExpAudioEnabled(false);
    }
  }, [selectedProvider, expAudioEnabled]);

  const handleToggleExpAudio = useCallback(() => {
    setExpAudioEnabled((prev) => {
      const next = !prev;
      if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
        sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, next ? "mute" : "unmute");
      }
      if (next) {
        setExpBingeClock((prev) => ({
          time: latestSecondsRef.current ?? prev.time,
          telemetryAt: prev.telemetryAt,
          isPlaying: isLocalPlayingRef.current,
        }));
      }
      return next;
    });
  }, []);

  const handleExpOffsetChange = useCallback(
    (nextOffset: number) => {
      setExpAudioOffset(nextOffset);
      try {
        localStorage.setItem(expOffsetKey, String(nextOffset));
      } catch {
        // Ignore storage errors
      }
    },
    [expOffsetKey],
  );

  const handleExpAutoFollowChange = useCallback((nextVal: boolean) => {
    setExpAudioAutoFollow(nextVal);
    try {
      localStorage.setItem("exp-audio-autofollow", nextVal ? "1" : "0");
    } catch {
      // Ignore storage errors
    }
  }, []);

  const handleExpMuteBinge = useCallback(() => {
    if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
    }
  }, []);

  const handleExpSyncBingePause = useCallback(() => {
    if (activeProviderRef.current !== "bingeapi") return;
    const until = Date.now() + 1800;
    expCommandSuppressUntilRef.current = until;
    expPauseSuppressUntilRef.current = until;
    if (bingeReadyRef.current) {
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
    }
    setExpBingeClock((prev) => ({
      ...prev,
      isPlaying: false,
    }));
  }, []);

  const handleExpSyncBingePlay = useCallback(() => {
    if (activeProviderRef.current !== "bingeapi") return;
    const until = Date.now() + 2000;
    expCommandSuppressUntilRef.current = until;
    expPlaySuppressUntilRef.current = until;
    if (bingeReadyRef.current) {
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "play");
    }
  }, []);

  const handleExpSyncBingeLiveSeek = useCallback((targetSeconds: number) => {
    if (activeProviderRef.current !== "bingeapi") return;
    const safe = Math.max(0, targetSeconds);
    const until = Date.now() + 2400;
    expCommandSuppressUntilRef.current = until;
    expPlaySuppressUntilRef.current = until;
    if (bingeReadyRef.current) {
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", safe);
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "play");
    } else {
      pendingBingeSeekRef.current = {
        time: safe,
        autoplay: true,
        attempts: 0,
        lastSentAt: 0,
        createdAt: Date.now(),
        activeSince: Date.now(),
      };
    }
  }, []);

  // --- resume position ---

  const [marker, setMarker] = useState<number | null>(null);
  const [markerLoaded, setMarkerLoaded] = useState(false);
  const markerLoadedRef = useRef(false);
  markerLoadedRef.current = markerLoaded;
  const saveDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPersistedAtRef = useRef<number>(0);
  const lastPersistedSecRef = useRef<number>(-1);
  const hasValidPlaybackProgressRef = useRef<boolean>(false);
  const playLoggedRef = useRef(false);
  const latestSecondsRef = useRef<number | null>(null);
  const [hasPlayerTelemetry, setHasPlayerTelemetry] = useState(false);
  const hasTelemetryRef = useRef(false);
  const bingeReadyRef = useRef(false);

  // Re-send mute command to BingeAPI whenever experimental overlay is active
  useEffect(() => {
    if (expAudioEnabled && selectedProvider === "bingeapi" && bingeReadyRef.current) {
      sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
    }
  }, [expAudioEnabled, selectedProvider, hasPlayerTelemetry]);
  const activeProviderRef = useRef<PlayerProviderId>(selectedProvider);
  activeProviderRef.current = selectedProvider;
  const activeEmbedUrlRef = useRef<string | null>(embedUrl);
  const pendingBingeSeekRef = useRef<{
    time: number;
    autoplay?: boolean | undefined;
    attempts: number;
    lastSentAt: number;
    createdAt: number;
    /** Starts counting only once playback/timeupdate begins so waiting to press Play never expires resume. */
    activeSince: number | null;
    isResume?: boolean | undefined;
  } | null>(null);
  const [bingeServerName, setBingeServerName] = useState<string | null>(null);
  const [fallbackTimerRunning, setFallbackTimerRunning] = useState(false);
  const [displaySeconds, setDisplaySeconds] = useState(0);
  const [seekInput, setSeekInput] = useState("");
  const currentMediaInfoRef = useRef<{
    tmdbId: number | null;
    type: "movie" | "tv";
    season: number | undefined;
    episode: number | undefined;
  }>({
    tmdbId: title?.tmdbId ?? null,
    type: title?.type ?? "movie",
    season: activeSeason?.number,
    episode: activeEpisode?.number,
  });
  currentMediaInfoRef.current = {
    tmdbId: title?.tmdbId ?? null,
    type: title?.type ?? "movie",
    season: activeSeason?.number,
    episode: activeEpisode?.number,
  };

  const playbackDurationSeconds = (activeEpisode?.duration || title?.runtime || 0) * 60;

  const slug = title?.slug ?? "";
  const season = activeSeason?.number ?? 0;
  const episode = activeEpisode?.number ?? 0;

  function clearCompletedMarker() {
    setMarker(null);
    queryClient.setQueryData<WatchEntry[] | null>(
      historyQuery.queryKey,
      (current) =>
        current?.map((entry) =>
          entry.slug === slug && entry.season === season && entry.episode === episode
            ? { ...entry, marker: 0 }
            : entry,
        ) ?? null,
    );
  }

  // Check search param first
  const [partyCode, setPartyCode] = useState<string | null>(() => {
    if (searchPartyCode) return searchPartyCode.trim().toUpperCase();
    return null;
  });
  const [isCreatingParty, setIsCreatingParty] = useState(false);
  const [partyDialogOpen, setPartyDialogOpen] = useState(Boolean(searchPartyCode));
  const [isLocalPlaying, setIsLocalPlaying] = useState(false);
  const isLocalPlayingRef = useRef(isLocalPlaying);
  const isRoomPausedRef = useRef(false);
  const [isPausedByRemote, setIsPausedByRemote] = useState(false);
  const isPausedByRemoteRef = useRef(false);
  const [isEnded, setIsEnded] = useState(false);
  const isEndedRef = useRef(false);
  const remoteSeekDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localSeekDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localPlayDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pauseDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSeekEventAtRef = useRef<number>(0);
  const lastSeekActivityAtRef = useRef<number>(0);
  const lastKnownDurationRef = useRef<number>(0);
  useEffect(() => {
    isLocalPlayingRef.current = isLocalPlaying;
  }, [isLocalPlaying]);
  useEffect(() => {
    isPausedByRemoteRef.current = isPausedByRemote;
  }, [isPausedByRemote]);

  const [vixsrcEmbedUrl, setVixsrcEmbedUrl] = useState<string | null>(null);
  activeEmbedUrlRef.current = vixsrcEmbedUrl ?? embedUrl;
  // Incremented to force the iframe to fully remount when remote sync requires a reload
  const [vixsrcIframeKey, setVixsrcIframeKey] = useState(0);
  const REMOTE_SUPPRESS_MS = 500; // ms, covers unloading previous iframe teardown during remote sync

  const hlsPlayerRef = useRef<HlsPlayerHandle>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const playerContainerRef = useRef<HTMLDivElement>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isCssFullscreen, setIsCssFullscreen] = useState(false);
  const [isUserActive, setIsUserActive] = useState(true);
  const isUserActiveRef = useRef(true);
  const userActivityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toggleFullscreen = useCallback(async () => {
    try {
      const doc = document as Document & {
        webkitFullscreenElement?: Element | null;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      const container = playerContainerRef.current as
        | (HTMLDivElement & {
            webkitRequestFullscreen?: () => Promise<void> | void;
          })
        | null;

      if (isCssFullscreen) {
        setIsCssFullscreen(false);
        setIsFullscreen(false);
        return;
      }

      const activeFs = document.fullscreenElement || doc.webkitFullscreenElement;
      if (!activeFs) {
        if (container?.requestFullscreen) {
          await container.requestFullscreen();
        } else if (container?.webkitRequestFullscreen) {
          await container.webkitRequestFullscreen();
        } else {
          // iOS iPhone fallback where Fullscreen API on div is not supported
          setIsCssFullscreen(true);
          setIsFullscreen(true);
        }
      } else {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
      }
    } catch {
      // Fallback to CSS fullscreen on mobile browsers that reject requestFullscreen
      setIsCssFullscreen((prev) => {
        const next = !prev;
        setIsFullscreen(next);
        return next;
      });
    }
  }, [isCssFullscreen]);

  const handleUserActivity = useCallback(() => {
    if (!isUserActiveRef.current) {
      isUserActiveRef.current = true;
      setIsUserActive(true);
    }
    if (userActivityTimerRef.current) {
      clearTimeout(userActivityTimerRef.current);
    }
    if (isFullscreen) {
      userActivityTimerRef.current = setTimeout(() => {
        isUserActiveRef.current = false;
        setIsUserActive(false);
      }, 2500);
    }
  }, [isFullscreen]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const active = Boolean(document.fullscreenElement);
      setIsFullscreen(active);
      if (!active) {
        isUserActiveRef.current = true;
        setIsUserActive(true);
        if (userActivityTimerRef.current) {
          clearTimeout(userActivityTimerRef.current);
          userActivityTimerRef.current = null;
        }
      }
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, []);

  useEffect(() => {
    if (!isFullscreen) {
      isUserActiveRef.current = true;
      setIsUserActive(true);
      if (userActivityTimerRef.current) {
        clearTimeout(userActivityTimerRef.current);
        userActivityTimerRef.current = null;
      }
      return;
    }

    // Entering fullscreen: show controls initially and start inactivity countdown
    handleUserActivity();

    const onGlobalActivity = () => {
      handleUserActivity();
    };

    window.addEventListener("mousemove", onGlobalActivity, { passive: true });
    window.addEventListener("pointermove", onGlobalActivity, { passive: true });
    window.addEventListener("keydown", onGlobalActivity, { passive: true });
    window.addEventListener("touchstart", onGlobalActivity, { passive: true });

    return () => {
      window.removeEventListener("mousemove", onGlobalActivity);
      window.removeEventListener("pointermove", onGlobalActivity);
      window.removeEventListener("keydown", onGlobalActivity);
      window.removeEventListener("touchstart", onGlobalActivity);
      if (userActivityTimerRef.current) {
        clearTimeout(userActivityTimerRef.current);
        userActivityTimerRef.current = null;
      }
    };
  }, [isFullscreen, handleUserActivity]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const active = document.activeElement;
      const isInput =
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active?.getAttribute("contenteditable") === "true";
      if (isInput) return;

      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleFullscreen]);

  const lastBroadcastMediaRef = useRef<string>("");
  // Timestamp of the last remote-triggered iframe reload (ms). Events fired by the
  // newly loaded player within REMOTE_SUPPRESS_MS of this timestamp will not be re-broadcast.
  const remoteActionRef = useRef<{ type: string | null; ts: number }>({ type: null, ts: 0 });
  const lastRemoteReloadRef = useRef<number>(0);

  // Tracks startup state of the currently mounted Vixsrc iframe so startup play/seek/pause
  // events (even after a 3-6s 2-stage load or browser autoplay block) never trigger echo loops
  const iframeStartupRef = useRef<{
    key: number;
    mountedAt: number;
    targetTime: number;
    expectedAutoplay: boolean;
    hasStartedPlaying: boolean;
    playingSince: number;
  }>({
    key: 0,
    mountedAt: 0,
    targetTime: 0,
    expectedAutoplay: false,
    hasStartedPlaying: false,
    playingSince: 0,
  });

  const lastReloadMetaRef = useRef<{
    mediaKey: string;
    targetTime: number;
    autoplay: boolean;
    lang: string;
    provider: PlayerProviderId;
    ts: number;
  } | null>(null);

  // Helper to safely re-generate the iframe embed URL and remount the iframe for the active provider
  const reloadPlayer = useCallback(
    (
      startAt?: number,
      autoplay?: boolean,
      forcedLang?: string,
      isRemoteTriggered = false,
      forcedProvider?: PlayerProviderId,
    ) => {
      if (!title?.tmdbId || !player) return;
      const numericStart =
        typeof startAt === "number" && Number.isFinite(startAt) && startAt >= 0
          ? Math.floor(startAt)
          : undefined;
      const providerToUse = forcedProvider ?? selectedProvider;
      // In Vixsrc (vixsrc-1BuQSlV5.js), on("ready") runs:
      //   const e = a.get("startAt"); e ? n.seek(parseInt(e)) : n.play(!1);
      // If startAt is omitted, Vixsrc calls n.play(false) which pauses the player.
      // Passing startAt >= 1 when autoplay=true forces Vixsrc to seek and play.
      const effectiveStartAt =
        providerToUse === "vixsrc"
          ? autoplay === true
            ? Math.max(1, numericStart ?? 1)
            : numericStart
          : numericStart !== undefined && numericStart > 0
            ? numericStart
            : undefined;
      const langToUse = forcedLang || selectedLang || (locale === "en" ? "en" : "it");
      const mediaKey = `${title.tmdbId}:${activeSeason?.number ?? 0}:${activeEpisode?.number ?? 0}`;
      const now = Date.now();

      // Deduplicate rapid identical reloads (e.g. initial room load + poll arriving 100ms apart)
      const prevMeta = lastReloadMetaRef.current;
      if (
        prevMeta &&
        prevMeta.mediaKey === mediaKey &&
        prevMeta.provider === providerToUse &&
        prevMeta.lang === langToUse &&
        prevMeta.autoplay === Boolean(autoplay) &&
        Math.abs(prevMeta.targetTime - (numericStart ?? 0)) <= 2 &&
        now - prevMeta.ts < 2200
      ) {
        return;
      }

      const nextUrl = buildEmbedUrl(player, {
        tmdbId: title.tmdbId,
        type: title.type,
        season: activeSeason?.number,
        episode: activeEpisode?.number,
        startAt: effectiveStartAt,
        autoplay,
        lang: langToUse,
        provider: providerToUse,
        inParty: Boolean(partyRef.current.room || searchPartyCode),
      });
      if (nextUrl) {
        lastRemoteReloadRef.current = isRemoteTriggered ? now : 0;
        lastReloadMetaRef.current = {
          mediaKey,
          targetTime: numericStart ?? 0,
          autoplay: Boolean(autoplay),
          lang: langToUse,
          provider: providerToUse,
          ts: now,
        };
        if (numericStart !== undefined) {
          latestSecondsRef.current = numericStart;
          setDisplaySeconds(numericStart);
        }
        hasTelemetryRef.current = false;
        setHasPlayerTelemetry(false);
        bingeReadyRef.current = false;
        setBingeServerName(null);
        activeEmbedUrlRef.current = nextUrl;
        if (
          providerToUse === "bingeapi" &&
          ((numericStart !== undefined && numericStart > 0) || autoplay !== undefined)
        ) {
          const isResume =
            !isRemoteTriggered &&
            !partyRef.current.room &&
            autoplay === undefined &&
            numericStart !== undefined &&
            numericStart > 0;
          pendingBingeSeekRef.current = {
            time: numericStart ?? 0,
            autoplay,
            attempts: 0,
            lastSentAt: 0,
            createdAt: now,
            activeSince: isResume ? null : now,
            isResume,
          };
        } else {
          pendingBingeSeekRef.current = null;
        }
        setVixsrcEmbedUrl(nextUrl);
        setVixsrcIframeKey((k) => {
          const nextKey = k + 1;
          iframeStartupRef.current = {
            key: nextKey,
            mountedAt: now,
            targetTime: numericStart ?? 0,
            expectedAutoplay: Boolean(autoplay),
            hasStartedPlaying: false,
            playingSince: 0,
          };
          return nextKey;
        });
      }
    },
    [
      title,
      player,
      activeSeason?.number,
      activeEpisode?.number,
      selectedLang,
      selectedProvider,
      locale,
      searchPartyCode,
    ],
  );

  const isLeavingPartyRef = useRef(false);

  useEffect(() => {
    if (isLeavingPartyRef.current) {
      if (!searchPartyCode) {
        isLeavingPartyRef.current = false;
      }
      return;
    }
    if (searchPartyCode) {
      const clean = searchPartyCode.trim().toUpperCase();
      if (clean !== partyCode) {
        setPartyCode(clean);
      }
      try {
        sessionStorage.setItem("cinemagic_watch_party", clean);
      } catch {}
    }
  }, [searchPartyCode, partyCode]);

  useEffect(() => {
    if (partyCode) {
      try {
        sessionStorage.setItem("cinemagic_watch_party", partyCode);
      } catch {}
    }
  }, [partyCode]);

  const onRemotePlay = useCallback(
    (time: number, _isSyncTick = false) => {
      // Do not interrupt an active local experimental-audio pause-hold on periodic sync ticks
      if (
        _isSyncTick &&
        expAudioEnabledRef.current &&
        Date.now() < expCommandSuppressUntilRef.current
      ) {
        return;
      }
      if (pauseDebounceRef.current) {
        clearTimeout(pauseDebounceRef.current);
        pauseDebounceRef.current = null;
      }
      if (localSeekDebounceRef.current) {
        clearTimeout(localSeekDebounceRef.current);
        localSeekDebounceRef.current = null;
      }
      if (localPlayDebounceRef.current) {
        clearTimeout(localPlayDebounceRef.current);
        localPlayDebounceRef.current = null;
      }
      const wasPaused =
        isRoomPausedRef.current || isPausedByRemoteRef.current || !isLocalPlayingRef.current;
      isRoomPausedRef.current = false;
      setIsPausedByRemote(false);
      isPausedByRemoteRef.current = false;
      setIsEnded(false);
      isEndedRef.current = false;
      if (playlistUrl && !hlsFailed) {
        setIsLocalPlaying(true);
        isLocalPlayingRef.current = true;
        latestSecondsRef.current = time;
        remoteActionRef.current = { type: "play", ts: Date.now() };
        const cur = hlsPlayerRef.current?.getCurrentTime() ?? 0;
        if (Math.abs(cur - time) > 2.0) {
          hlsPlayerRef.current?.seek(time);
        }
        hlsPlayerRef.current?.play();
      } else if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
        // Bidirectional zero-reload control via BingeAPI postMessage
        const cur = latestSecondsRef.current ?? 0;
        setIsLocalPlaying(true);
        isLocalPlayingRef.current = true;
        remoteActionRef.current = { type: "play", ts: Date.now() };
        latestSecondsRef.current = time;
        setDisplaySeconds(Math.floor(Math.max(0, time)));

        if (expAudioEnabledRef.current && expAudioAutoFollowRef.current) {
          const bigJump = Math.abs(cur - time) > (_isSyncTick ? 4.0 : 2.5);
          if (wasPaused || bigJump) {
            // Keep BingeAPI muted/positioned at `time` and trigger Vixsrc mini-player to start & lock
            const until = Date.now() + 2400;
            expCommandSuppressUntilRef.current = until;
            expPauseSuppressUntilRef.current = until;
            expPlaySuppressUntilRef.current = until;
            sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
            if (time > 0 && Math.abs(cur - time) > 1.5) {
              sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", time);
            }
            sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
            pendingBingeSeekRef.current = null;
            setExpBingeClock((prev) => ({
              time,
              telemetryAt: prev.telemetryAt,
              isPlaying: false,
            }));
            setExpUserPlayTick((tk) => tk + 1);
            return;
          }
        }

        if (time > 0 && Math.abs(cur - time) > 2.0) {
          pendingBingeSeekRef.current = {
            time,
            autoplay: true,
            attempts: 1,
            lastSentAt: Date.now(),
            createdAt: Date.now(),
            activeSince: Date.now(),
          };
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", time);
        } else {
          pendingBingeSeekRef.current = null;
        }
        sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "play");
      } else {
        const cur = latestSecondsRef.current ?? 0;
        setIsLocalPlaying(true);
        isLocalPlayingRef.current = true;
        remoteActionRef.current = { type: "play", ts: Date.now() };
        latestSecondsRef.current = time;
        setDisplaySeconds(Math.floor(Math.max(0, time)));

        if (wasPaused) {
          lastReloadMetaRef.current = null;
          reloadPlayer(time, true, undefined, true);
        } else if (Math.abs(cur - time) > 3.0) {
          reloadPlayer(time, true, undefined, true);
        }
      }
    },
    [playlistUrl, hlsFailed, reloadPlayer],
  );

  const onRemotePause = useCallback(
    (time: number) => {
      if (pauseDebounceRef.current) {
        clearTimeout(pauseDebounceRef.current);
        pauseDebounceRef.current = null;
      }
      if (remoteSeekDebounceRef.current) {
        clearTimeout(remoteSeekDebounceRef.current);
        remoteSeekDebounceRef.current = null;
      }
      if (localSeekDebounceRef.current) {
        clearTimeout(localSeekDebounceRef.current);
        localSeekDebounceRef.current = null;
      }
      if (localPlayDebounceRef.current) {
        clearTimeout(localPlayDebounceRef.current);
        localPlayDebounceRef.current = null;
      }
      pendingSeekEventAtRef.current = 0;
      lastReloadMetaRef.current = null;
      isRoomPausedRef.current = true;
      setIsPausedByRemote(true);
      isPausedByRemoteRef.current = true;
      setIsLocalPlaying(false);
      isLocalPlayingRef.current = false;
      setFallbackTimerRunning(false);
      latestSecondsRef.current = time;
      setDisplaySeconds(Math.floor(Math.max(0, time)));
      remoteActionRef.current = { type: "pause", ts: Date.now() };
      if (playlistUrl && !hlsFailed) {
        hlsPlayerRef.current?.pause();
        const cur = hlsPlayerRef.current?.getCurrentTime() ?? 0;
        if (Math.abs(cur - time) > 1.5) {
          hlsPlayerRef.current?.seek(time);
        }
      } else if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
        // Keep exact paused frame visible via bidirectional postMessage (no unmount/reload)
        const cur = latestSecondsRef.current ?? 0;
        sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
        if (Math.abs(cur - time) > 1.5) {
          pendingBingeSeekRef.current = {
            time,
            autoplay: false,
            attempts: 1,
            lastSentAt: Date.now(),
            createdAt: Date.now(),
            activeSince: Date.now(),
          };
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", time);
        } else {
          pendingBingeSeekRef.current = null;
        }
        if (expAudioEnabledRef.current && expAudioAutoFollowRef.current) {
          const until = Date.now() + 1800;
          expCommandSuppressUntilRef.current = until;
          expPauseSuppressUntilRef.current = until;
          setExpBingeClock((prev) => ({
            time,
            telemetryAt: prev.telemetryAt,
            isPlaying: false,
          }));
          setExpUserPauseTick((tk) => tk + 1);
        }
      }
    },
    [playlistUrl, hlsFailed],
  );

  const onRemoteSeek = useCallback(
    (time: number) => {
      if (!Number.isFinite(time) || time < 0) return;
      if (pauseDebounceRef.current) {
        clearTimeout(pauseDebounceRef.current);
        pauseDebounceRef.current = null;
      }
      if (localSeekDebounceRef.current) {
        clearTimeout(localSeekDebounceRef.current);
        localSeekDebounceRef.current = null;
      }
      if (localPlayDebounceRef.current) {
        clearTimeout(localPlayDebounceRef.current);
        localPlayDebounceRef.current = null;
      }
      pendingSeekEventAtRef.current = 0;
      latestSecondsRef.current = time;
      setDisplaySeconds(Math.floor(Math.max(0, time)));
      setIsEnded(false);
      isEndedRef.current = false;
      remoteActionRef.current = { type: "seek", ts: Date.now() };
      if (playlistUrl && !hlsFailed) {
        hlsPlayerRef.current?.seek(time);
      } else if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
        if (expAudioEnabledRef.current && expAudioAutoFollowRef.current) {
          const until = Date.now() + 2400;
          expCommandSuppressUntilRef.current = until;
          expPauseSuppressUntilRef.current = until;
          expPlaySuppressUntilRef.current = until;
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", time);
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
          pendingBingeSeekRef.current = null;
          setExpBingeClock((prev) => ({
            time,
            telemetryAt: prev.telemetryAt,
            isPlaying: !isRoomPausedRef.current,
          }));
          setExpUserSeekTick((tk) => tk + 1);
          return;
        }
        pendingBingeSeekRef.current = {
          time,
          autoplay: !isRoomPausedRef.current,
          attempts: 1,
          lastSentAt: Date.now(),
          createdAt: Date.now(),
          activeSince: Date.now(),
        };
        sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", time);
      } else {
        if (remoteSeekDebounceRef.current) {
          clearTimeout(remoteSeekDebounceRef.current);
        }
        remoteSeekDebounceRef.current = setTimeout(() => {
          remoteSeekDebounceRef.current = null;
          if (!isPausedByRemoteRef.current) {
            reloadPlayer(time, !isRoomPausedRef.current, undefined, true);
          }
        }, 180);
      }
    },
    [playlistUrl, hlsFailed, reloadPlayer],
  );

  const onRemoteMediaChange = useCallback(
    (media: PartyMedia, roomCode?: string, incomingTime?: number) => {
      const isDifferentSlug = Boolean(media.slug && media.slug !== slug);
      const targetSeason = media.type === "tv" ? (media.season ?? 1) : undefined;
      const targetEpisode = media.type === "tv" ? (media.episode ?? 1) : undefined;
      const currentSeason = activeSeason?.number;
      const currentEpisode = activeEpisode?.number;

      const isDifferentEpisode =
        media.type === "tv" && (targetSeason !== currentSeason || targetEpisode !== currentEpisode);

      if (isDifferentSlug || isDifferentEpisode) {
        latestSecondsRef.current = 0;
        setIsEnded(false);
        isEndedRef.current = false;
        const code = (roomCode || partyCode || searchPartyCode || "").trim().toUpperCase();
        if (code) {
          try {
            sessionStorage.setItem("cinemagic_watch_party", code);
          } catch {}
        }
        void navigate({
          to: "/watch/$id",
          params: { id: media.slug },
          search: {
            s: targetSeason,
            e: targetEpisode,
            party: code || undefined,
          },
        });
        return;
      }

      const nextProvider =
        media.provider &&
        media.provider !== selectedProvider &&
        enabledProviders.some((p) => p.id === media.provider)
          ? media.provider
          : undefined;
      const nextLang = media.lang && media.lang !== selectedLang ? media.lang : undefined;

      if (nextProvider || nextLang) {
        if (nextProvider) {
          setSelectedProvider(nextProvider);
        }
        if (nextLang) {
          partyLangRef.current = nextLang;
          setSelectedLang(nextLang);
        }
        const roomStateTime = partyRef.current.room?.state?.time;
        const cur =
          typeof incomingTime === "number" && Number.isFinite(incomingTime) && incomingTime >= 0
            ? incomingTime
            : typeof roomStateTime === "number" &&
                Number.isFinite(roomStateTime) &&
                roomStateTime > 0
              ? roomStateTime
              : (latestSecondsRef.current ?? 0);
        const shouldPlay = partyRef.current.room?.state?.isPlaying ?? isLocalPlayingRef.current;
        latestSecondsRef.current = cur;
        setDisplaySeconds(Math.floor(Math.max(0, cur)));
        lastReloadMetaRef.current = null;
        reloadPlayer(
          cur > 0 ? cur : undefined,
          shouldPlay,
          nextLang ?? selectedLang,
          true,
          nextProvider ?? selectedProvider,
        );
      }
    },
    [
      slug,
      activeSeason,
      activeEpisode,
      navigate,
      partyCode,
      searchPartyCode,
      selectedLang,
      selectedProvider,
      enabledProviders,
      reloadPlayer,
    ],
  );

  const getCurrentTime = useCallback(() => {
    if (playlistUrl && !hlsFailed && hlsPlayerRef.current) {
      return hlsPlayerRef.current.getCurrentTime();
    }
    return latestSecondsRef.current ?? 0;
  }, [playlistUrl, hlsFailed]);

  const getIsPlaying = useCallback(() => {
    if (playlistUrl && !hlsFailed && hlsPlayerRef.current) {
      return hlsPlayerRef.current.getIsPlaying();
    }
    return isLocalPlayingRef.current;
  }, [playlistUrl, hlsFailed]);

  const onRoomNotFound = useCallback(() => {
    setPartyCode(null);
    isRoomPausedRef.current = false;
    setIsPausedByRemote(false);
    isPausedByRemoteRef.current = false;
    setIsEnded(false);
    isEndedRef.current = false;
    try {
      sessionStorage.removeItem("cinemagic_watch_party");
    } catch {}
    void navigate({
      to: "/watch/$id",
      params: { id },
      search: {
        s: activeSeason?.number,
        e: activeEpisode?.number,
        party: undefined,
      },
      replace: true,
    });
  }, [id, activeSeason?.number, activeEpisode?.number, navigate]);

  const party = useWatchParty({
    roomCode: partyCode,
    viewer,
    onRemotePlay,
    onRemotePause,
    onRemoteSeek,
    onRemoteMediaChange,
    onRoomNotFound,
    getCurrentTime,
    getIsPlaying,
  });
  const partyRef = useRef(party);
  partyRef.current = party;

  const isRoomMatchingMedia = Boolean(
    party.room?.media &&
    party.room.media.slug === slug &&
    (party.room.media.type !== "tv" ||
      ((party.room.media.season ?? 1) === (activeSeason?.number ?? 1) &&
        (party.room.media.episode ?? 1) === (activeEpisode?.number ?? 1))),
  );

  const currentMediaKey = `${slug}:${season}:${episode}`;
  const activeMediaKeyRef = useRef(currentMediaKey);
  useEffect(() => {
    if (activeMediaKeyRef.current !== currentMediaKey) {
      activeMediaKeyRef.current = currentMediaKey;
      latestSecondsRef.current = null;
      hasValidPlaybackProgressRef.current = false;
      lastPersistedAtRef.current = 0;
      lastPersistedSecRef.current = -1;
      lastKnownDurationRef.current = 0;
      lastReloadMetaRef.current = null;
      lastRemoteReloadRef.current = 0;
      pendingBingeSeekRef.current = null;
      pendingSeekEventAtRef.current = 0;
      lastSeekActivityAtRef.current = 0;
      if (pauseDebounceRef.current) {
        clearTimeout(pauseDebounceRef.current);
        pauseDebounceRef.current = null;
      }
      if (localSeekDebounceRef.current) {
        clearTimeout(localSeekDebounceRef.current);
        localSeekDebounceRef.current = null;
      }
      if (localPlayDebounceRef.current) {
        clearTimeout(localPlayDebounceRef.current);
        localPlayDebounceRef.current = null;
      }
      setIsEnded(false);
      isEndedRef.current = false;
    }
  }, [currentMediaKey]);

  // Guest auto-synchronizes to room's movie/episode/language once upon initially joining the room
  const initialRoomSyncedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!party.room) {
      initialRoomSyncedRef.current = null;
      return;
    }
    if (party.isHost) return;
    if (initialRoomSyncedRef.current === party.room.code) return;
    initialRoomSyncedRef.current = party.room.code;

    const media = party.room.media;
    if (!media || !media.slug) return;

    const isDifferentSlug = media.slug !== slug;
    const targetSeason = media.type === "tv" ? (media.season ?? 1) : undefined;
    const targetEpisode = media.type === "tv" ? (media.episode ?? 1) : undefined;
    const currentSeason = activeSeason?.number;
    const currentEpisode = activeEpisode?.number;
    const isDifferentEpisode =
      media.type === "tv" && (targetSeason !== currentSeason || targetEpisode !== currentEpisode);

    if (isDifferentSlug || isDifferentEpisode) {
      latestSecondsRef.current = 0;
      setIsEnded(false);
      isEndedRef.current = false;
      console.info("Syncing guest to room media:", media.slug, targetSeason, targetEpisode);
      const code = (party.room.code || partyCode || searchPartyCode || "").trim().toUpperCase();
      if (code) {
        try {
          sessionStorage.setItem("cinemagic_watch_party", code);
        } catch {}
      }
      void navigate({
        to: "/watch/$id",
        params: { id: media.slug },
        search: {
          s: targetSeason,
          e: targetEpisode,
          party: code || undefined,
        },
      });
      return;
    }

    const isDifferentLang = Boolean(media.lang && media.lang !== selectedLang);
    const isDifferentProvider = Boolean(
      media.provider &&
      media.provider !== selectedProvider &&
      enabledProviders.some((p) => p.id === media.provider),
    );
    if (isDifferentLang || isDifferentProvider) {
      const nextLang = isDifferentLang && media.lang ? media.lang : selectedLang;
      const nextProvider =
        isDifferentProvider && media.provider ? media.provider : selectedProvider;
      if (isDifferentLang && media.lang) {
        setSelectedLang(media.lang);
        partyLangRef.current = media.lang;
      }
      if (isDifferentProvider && media.provider) {
        setSelectedProvider(media.provider);
      }
      const cur = Math.max(0, party.room.state?.time ?? 0);
      const shouldPlay = Boolean(party.room.state?.isPlaying);
      latestSecondsRef.current = cur;
      setDisplaySeconds(Math.floor(cur));
      lastReloadMetaRef.current = null;
      reloadPlayer(cur > 0 ? cur : undefined, shouldPlay, nextLang, true, nextProvider);
    }
  }, [
    party.room,
    party.isHost,
    slug,
    activeSeason?.number,
    activeEpisode?.number,
    navigate,
    partyCode,
    searchPartyCode,
    selectedLang,
    selectedProvider,
    enabledProviders,
    isLocalPlaying,
    reloadPlayer,
  ]);

  // Broadcast media changes ONLY when navigating to a different movie/episode.
  // Explicit server and language switches are broadcasted directly by
  // handleProviderChange and handleLanguageChange so joining guests never
  // overwrite the host's room provider/language with their own browser defaults.
  useEffect(() => {
    if (!party.room || !title) return;
    const mediaKey = `${slug}:${season}:${episode}`;
    if (lastBroadcastMediaRef.current === mediaKey) return;

    const prevMedia = party.room.media;
    const isSameAsRoomMedia =
      prevMedia &&
      prevMedia.slug === slug &&
      (title.type !== "tv" ||
        ((prevMedia.season ?? 1) === (activeSeason?.number ?? 1) &&
          (prevMedia.episode ?? 1) === (activeEpisode?.number ?? 1)));

    if (isSameAsRoomMedia) {
      lastBroadcastMediaRef.current = mediaKey;
      return;
    }

    lastBroadcastMediaRef.current = mediaKey;

    // Switching to a different episode or title always resets the room timestamp to 0
    latestSecondsRef.current = 0;
    setDisplaySeconds(0);
    setIsEnded(false);
    isEndedRef.current = false;
    isRoomPausedRef.current = true;
    setIsPausedByRemote(true);
    isPausedByRemoteRef.current = true;
    setIsLocalPlaying(false);
    isLocalPlayingRef.current = false;
    setFallbackTimerRunning(false);
    lastReloadMetaRef.current = null;

    party.sendChangeMedia(
      {
        slug,
        tmdbId: title.tmdbId,
        type: title.type,
        season: activeSeason?.number,
        episode: activeEpisode?.number,
        titleName: title.name,
        lang: selectedLang,
        provider: selectedProvider,
      },
      0,
    );
  }, [
    party.room,
    party.sendChangeMedia,
    slug,
    season,
    episode,
    selectedLang,
    selectedProvider,
    title,
    activeSeason,
    activeEpisode,
  ]);

  const handleLanguageChange = useCallback(
    (newLang: string) => {
      const nextProvider = getDefaultProviderForLang(player, newLang);
      setSelectedLang(newLang);
      partyLangRef.current = newLang;
      if (nextProvider !== selectedProvider) {
        setSelectedProvider(nextProvider);
        hasTelemetryRef.current = false;
        setHasPlayerTelemetry(false);
        setFallbackTimerRunning(false);
      }

      const curTime = latestSecondsRef.current ?? party.room?.state?.time ?? 0;
      if (party.room && title) {
        party.sendChangeMedia(
          {
            slug,
            tmdbId: title.tmdbId,
            type: title.type,
            season: activeSeason?.number,
            episode: activeEpisode?.number,
            titleName: title.name,
            lang: newLang,
            provider: nextProvider,
          },
          curTime,
        );
      }

      lastReloadMetaRef.current = null;
      reloadPlayer(
        curTime > 0 ? curTime : undefined,
        party.room ? isLocalPlaying : isLocalPlaying ? true : undefined,
        newLang,
        false,
        nextProvider,
      );
    },
    [
      player,
      party.room,
      party.sendChangeMedia,
      title,
      slug,
      activeSeason?.number,
      activeEpisode?.number,
      selectedProvider,
      reloadPlayer,
      isLocalPlaying,
    ],
  );

  const handleProviderChange = useCallback(
    (newProvider: PlayerProviderId) => {
      if (newProvider === selectedProvider) return;
      setSelectedProvider(newProvider);
      hasTelemetryRef.current = false;
      setHasPlayerTelemetry(false);
      setFallbackTimerRunning(false);

      const curTime = latestSecondsRef.current ?? party.room?.state?.time ?? marker ?? 0;
      if (party.room && title) {
        party.sendChangeMedia(
          {
            slug,
            tmdbId: title.tmdbId,
            type: title.type,
            season: activeSeason?.number,
            episode: activeEpisode?.number,
            titleName: title.name,
            lang: selectedLang,
            provider: newProvider,
          },
          curTime,
        );
      }

      lastReloadMetaRef.current = null;
      reloadPlayer(
        curTime > 0 ? curTime : undefined,
        party.room ? isLocalPlayingRef.current : isLocalPlayingRef.current ? true : undefined,
        selectedLang,
        false,
        newProvider,
      );
    },
    [
      selectedProvider,
      party.room,
      party.sendChangeMedia,
      title,
      slug,
      activeSeason?.number,
      activeEpisode?.number,
      selectedLang,
      marker,
      reloadPlayer,
    ],
  );

  // Automatically update video audio language when the site's locale is switched
  const prevLocaleRef = useRef(locale);
  useEffect(() => {
    if (prevLocaleRef.current !== locale) {
      prevLocaleRef.current = locale;
      if (!party.room || party.isHost) {
        handleLanguageChange(locale);
      }
    }
  }, [locale, party.room, party.isHost, handleLanguageChange]);

  const handleCreateParty = async () => {
    if (!title || isCreatingParty) return;
    setIsCreatingParty(true);
    party.setError(null);
    try {
      const rawTime = latestSecondsRef.current;
      const initialTime =
        typeof rawTime === "number" && Number.isFinite(rawTime) && rawTime >= 0 ? rawTime : 0;

      const guestId = getOrCreateGuestId();
      const res = await createPartyRoom({
        data: {
          media: {
            slug,
            tmdbId: title.tmdbId ?? null,
            type: title.type === "tv" ? "tv" : "movie",
            season: activeSeason?.number ?? null,
            episode: activeEpisode?.number ?? null,
            titleName: title.name,
            lang: selectedLang,
            provider: selectedProvider,
          },
          initialTime,
          isPlaying: isLocalPlayingRef.current,
          guestId,
          guestName: viewer?.name,
          guestColor: viewer?.color,
          guestAvatar: viewer?.profilePicture,
        },
      });

      if (!res.ok || !res.room) {
        party.setError(res.message || t("party_createError"));
        return;
      }

      // Immediately set the room so UI transitions to the active room view without delay
      party.setRoom(res.room);
      party.setCurrentAccountId(res.room.hostId);
      isRoomPausedRef.current = !res.room.state.isPlaying;
      setIsPausedByRemote(false);
      isPausedByRemoteRef.current = false;
      const cleanCode = res.room.code.trim().toUpperCase();
      setPartyCode(cleanCode);
      try {
        sessionStorage.setItem("cinemagic_watch_party", cleanCode);
      } catch {}
      void navigate({
        to: "/watch/$id",
        params: { id },
        search: {
          s: activeSeason?.number,
          e: activeEpisode?.number,
          party: cleanCode,
        },
        replace: true,
      });
    } catch (err) {
      console.error("Failed to create watch party:", err);
      party.setError(err instanceof Error ? err.message : t("party_createException"));
    } finally {
      setIsCreatingParty(false);
    }
  };

  const handleJoinParty = async (code: string) => {
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) return;
    party.setError(null);
    setPartyCode(cleanCode);
    try {
      sessionStorage.setItem("cinemagic_watch_party", cleanCode);
    } catch {}

    // Fetch room state via REST so UI loads immediately and guest syncs to host's media
    try {
      const res = await getPartyRoom({ data: { code: cleanCode } });
      if (!res.ok || !res.room) {
        party.setError(res.message || t("party_notFound"));
        return;
      }

      party.setRoom(res.room);
      setPartyDialogOpen(false);
      let joinedProvider = selectedProvider;
      if (
        res.room.media?.provider &&
        enabledProviders.some((p) => p.id === res.room?.media?.provider)
      ) {
        joinedProvider = res.room.media.provider;
        setSelectedProvider(joinedProvider);
      }
      if (res.room.media?.lang && res.room.media.lang !== selectedLang) {
        setSelectedLang(res.room.media.lang);
        partyLangRef.current = res.room.media.lang;
      }
      const targetMedia = res.room.media;
      if (targetMedia && targetMedia.slug) {
        const isDiffSlug = targetMedia.slug !== slug;
        const targetSeason = targetMedia.type === "tv" ? (targetMedia.season ?? 1) : undefined;
        const targetEpisode = targetMedia.type === "tv" ? (targetMedia.episode ?? 1) : undefined;
        const isDiffEp =
          targetMedia.type === "tv" &&
          (targetSeason !== activeSeason?.number || targetEpisode !== activeEpisode?.number);

        if (isDiffSlug || isDiffEp) {
          latestSecondsRef.current = 0;
          void navigate({
            to: "/watch/$id",
            params: { id: targetMedia.slug },
            search: {
              s: targetSeason,
              e: targetEpisode,
              party: cleanCode,
            },
          });
          return;
        }
      }
      if (res.room.state) {
        initialVixsrcLoadedRef.current = `${slug}:${season}:${episode}`;
        const roomTime = Math.max(0, res.room.state.time || 0);
        latestSecondsRef.current = roomTime;
        setDisplaySeconds(Math.floor(roomTime));
        if (res.room.state.isPlaying) {
          isRoomPausedRef.current = false;
          setIsPausedByRemote(false);
          isPausedByRemoteRef.current = false;
          setIsLocalPlaying(true);
          isLocalPlayingRef.current = true;
          lastReloadMetaRef.current = null;
          reloadPlayer(roomTime, true, res.room.media?.lang || undefined, true, joinedProvider);
        } else {
          isRoomPausedRef.current = true;
          setIsPausedByRemote(true);
          isPausedByRemoteRef.current = true;
          setIsLocalPlaying(false);
          isLocalPlayingRef.current = false;
        }
      }
    } catch (err) {
      party.setError(err instanceof Error ? err.message : t("party_joinException"));
      return;
    }

    void navigate({
      to: "/watch/$id",
      params: { id },
      search: {
        s: activeSeason?.number,
        e: activeEpisode?.number,
        party: cleanCode,
      },
      replace: true,
    });
  };

  const handleLeaveParty = useCallback(() => {
    isLeavingPartyRef.current = true;
    isRoomPausedRef.current = false;
    setIsPausedByRemote(false);
    isPausedByRemoteRef.current = false;
    setIsEnded(false);
    isEndedRef.current = false;
    try {
      sessionStorage.removeItem("cinemagic_watch_party");
    } catch {}
    void party.leaveParty();
    setPartyCode(null);
    setPartyDialogOpen(false);
    void navigate({
      to: "/watch/$id",
      params: { id },
      search: (prev) => ({
        ...prev,
        party: undefined,
      }),
      replace: true,
    });
  }, [id, navigate, party]);

  // Initialize embed iframe URL once when media and marker are ready
  const initialVixsrcLoadedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!title?.tmdbId || !player || !markerLoaded) return;
    const mediaKey = `${slug}:${season}:${episode}`;
    if (initialVixsrcLoadedRef.current === mediaKey) return;
    // If waiting for party room to load from URL search param, wait until party.room is loaded
    if (searchPartyCode && !party.room && !party.error) return;

    initialVixsrcLoadedRef.current = mediaKey;
    const initialStart = party.room
      ? isRoomMatchingMedia && party.room.state?.time && party.room.state.time > 0
        ? party.room.state.time
        : undefined
      : (marker ?? undefined);
    const roomLang =
      party.room && isRoomMatchingMedia && party.room.media?.lang
        ? party.room.media.lang
        : selectedLang;
    const roomProvider =
      party.room &&
      isRoomMatchingMedia &&
      party.room.media?.provider &&
      enabledProviders.some((p) => p.id === party.room?.media?.provider)
        ? party.room.media.provider
        : selectedProvider;
    if (party.room && isRoomMatchingMedia) {
      if (roomLang !== selectedLang) {
        setSelectedLang(roomLang);
        partyLangRef.current = roomLang;
      }
      if (roomProvider !== selectedProvider) {
        setSelectedProvider(roomProvider);
      }
    }
    if (initialStart !== undefined && Number.isFinite(initialStart)) {
      latestSecondsRef.current = initialStart;
      setDisplaySeconds(Math.floor(Math.max(0, initialStart)));
    } else {
      setDisplaySeconds(0);
    }
    const effectiveRoomPlaying = party.room
      ? Boolean(isRoomMatchingMedia && party.room.state.isPlaying)
      : false;
    const initialAutoplay = party.room ? effectiveRoomPlaying : undefined;
    if (party.room) {
      setIsLocalPlaying(effectiveRoomPlaying);
      isLocalPlayingRef.current = effectiveRoomPlaying;
      isRoomPausedRef.current = !effectiveRoomPlaying;
      setIsPausedByRemote(!effectiveRoomPlaying);
      isPausedByRemoteRef.current = !effectiveRoomPlaying;
      if (!effectiveRoomPlaying) {
        lastReloadMetaRef.current = null;
      }
    }
    reloadPlayer(initialStart, initialAutoplay, roomLang, Boolean(party.room), roomProvider);
  }, [
    title?.tmdbId,
    player,
    markerLoaded,
    slug,
    season,
    episode,
    searchPartyCode,
    party.room,
    party.error,
    isRoomMatchingMedia,
    marker,
    selectedLang,
    selectedProvider,
    enabledProviders,
    reloadPlayer,
  ]);

  // Load the marker from the server first; fall back to a localStorage copy
  // that was saved as a cross-session safety net when the service was down.
  useEffect(() => {
    if (!title) return;

    let cancelled = false;
    setMarker(null);
    setMarkerLoaded(false);
    hasValidPlaybackProgressRef.current = false;
    lastPersistedAtRef.current = 0;
    lastPersistedSecRef.current = -1;

    (async () => {
      const watched = await getWatchMarker({
        data: { slug, season, episode },
      });
      if (cancelled) return;
      let saved = watched?.marker;
      if (saved === undefined || saved === null) {
        try {
          const local = localStorage.getItem(`watch-marker:${slug}:${season}:${episode}`);
          if (local !== null) {
            const parsed = parseInt(local, 10);
            if (!Number.isNaN(parsed) && parsed > 0) saved = parsed;
          }
        } catch {
          // localStorage unavailable — ignore.
        }
      }
      setMarker(saved !== undefined && saved !== null ? saved : null);
      setMarkerLoaded(true);
    })();

    return () => {
      cancelled = true;
    };
  }, [title, slug, season, episode]);

  function upsertHistoryCache(clamped: number, bumpWatchedAt: boolean) {
    if (!title) return;
    const snapshot = {
      id: title.id,
      slug: title.slug,
      name: title.name,
      type: title.type,
      year: title.year,
      score: title.score,
      posterUrl: title.posterUrl,
      backdropUrl: title.backdropUrl,
      genres: title.genres,
      seasonsCount: title.seasonsCount,
      runtime: title.runtime,
    };
    const applyEntryUpdate = (current: WatchEntry[] | null | undefined) => {
      if (!current) return current;
      const existing = current.find(
        (entry) => entry.slug === slug && entry.season === season && entry.episode === episode,
      );
      const nextEntry: WatchEntry = {
        slug,
        season,
        episode,
        title: snapshot,
        watchedAt: bumpWatchedAt ? Date.now() : (existing?.watchedAt ?? Date.now()),
        marker: clamped,
      };
      if (!bumpWatchedAt && existing) {
        return current.map((entry) =>
          entry.slug === slug && entry.season === season && entry.episode === episode
            ? nextEntry
            : entry,
        );
      }
      const rest = current.filter(
        (entry) => !(entry.slug === slug && entry.season === season && entry.episode === episode),
      );
      return [nextEntry, ...rest];
    };
    queryClient.setQueryData<WatchEntry[] | null>(historyQuery.queryKey, applyEntryUpdate);
    queryClient.setQueryData<WatchEntry[] | null>(
      scopedHistoryQuery("cinema").queryKey,
      applyEntryUpdate,
    );
  }

  // Record a play row the moment playback has a resolvable source, so the
  // title shows up in "recently watched" and resume can find a marker row
  // even if the user stops before the throttled marker write fires.
  useEffect(() => {
    if (!title || (!playlistUrl && !embedUrl)) return;

    let cancelled = false;
    playLoggedRef.current = false;

    (async () => {
      const res = await recordPlay({
        data: { slug, title, season, episode },
      });
      if (cancelled) return;
      playLoggedRef.current = true;
      if (res.ok) {
        void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [title, playlistUrl, embedUrl, slug, season, episode, queryClient]);

  // Flush final valid playback position on unmount/episode change (never overwrite a saved
  // marker with 0 if the user left before playback actually started).
  useEffect(() => {
    return () => {
      if (saveDebounceRef.current) {
        clearTimeout(saveDebounceRef.current);
        saveDebounceRef.current = null;
      }
      const seconds = latestSecondsRef.current;
      if (
        markerLoadedRef.current &&
        hasValidPlaybackProgressRef.current &&
        seconds !== null &&
        Number.isFinite(seconds) &&
        title
      ) {
        const clamped = Math.max(0, Math.round(seconds));
        upsertHistoryCache(clamped, clamped > 0);
        void updateWatchMarker({
          data: { slug, title, season, episode, marker: clamped },
        }).finally(() => {
          void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
          void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
        });
        try {
          const key = `watch-marker:${slug}:${season}:${episode}`;
          localStorage.setItem(key, String(clamped));
        } catch {
          // Ignore quota/storage errors — the server write is the source of truth.
        }
      }
      latestSecondsRef.current = null;
      hasValidPlaybackProgressRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug, title, season, episode]);

  function saveCompletedMarkerToStorage() {
    clearCompletedMarker();
    if (!title) return;
    if (saveDebounceRef.current) clearTimeout(saveDebounceRef.current);
    saveDebounceRef.current = null;
    lastPersistedAtRef.current = Date.now();
    lastPersistedSecRef.current = 0;
    upsertHistoryCache(0, false);
    void updateWatchMarker({
      data: { slug, title, season, episode, marker: 0 },
    });
    try {
      const key = `watch-marker:${slug}:${season}:${episode}`;
      localStorage.setItem(key, "0");
    } catch {
      // Ignore quota/storage errors — the server write is the source of truth.
    }
  }

  function markPlaybackCompleted() {
    saveCompletedMarkerToStorage();
    if (!title) return;
    const wSeason = isSeries ? season : 0;
    const wEpisode = isSeries ? episode : 0;
    const key = `${slug}:${wSeason}:${wEpisode}`;
    if (markedWatchedRef.current === key) return;
    markedWatchedRef.current = key;
    const durationMinutes = Math.round(activeEpisode?.duration || title.runtime || 0);
    void markWatched({
      data: {
        slug,
        season: wSeason,
        episode: wEpisode,
        durationMinutes,
      },
    }).then((res) => {
      if (res.ok) {
        void queryClient.invalidateQueries({ queryKey: watchedQuery.queryKey });
        void queryClient.invalidateQueries({ queryKey: historyQuery.queryKey });
        void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
      }
    });
  }

  function persistMarker(seconds: number, immediate = false) {
    if (!markerLoadedRef.current || !title) return;
    // Never overwrite a saved Continue Watching marker with pre-seek 0s packets while resuming
    const pending = pendingBingeSeekRef.current;
    if (pending && pending.time > 3 && Math.abs(seconds - pending.time) > 5) {
      return;
    }

    latestSecondsRef.current = seconds;
    hasValidPlaybackProgressRef.current = true;

    const effectiveDuration =
      lastKnownDurationRef.current >= 60
        ? lastKnownDurationRef.current
        : playbackDurationSeconds >= 60
          ? playbackDurationSeconds
          : 0;
    const isCompleted = effectiveDuration > 0 && seconds > 30 && seconds >= effectiveDuration - 10;
    const markerValue = isCompleted ? 0 : seconds;
    if (isCompleted) {
      clearCompletedMarker();
    }

    const commitSave = (forceImmediate: boolean) => {
      if (saveDebounceRef.current) {
        clearTimeout(saveDebounceRef.current);
        saveDebounceRef.current = null;
      }
      if (!title) return;
      const latest = latestSecondsRef.current ?? markerValue;
      const latestCompleted =
        effectiveDuration > 0 && latest > 30 && latest >= effectiveDuration - 10;
      const clamped = Math.max(0, Math.round(latestCompleted ? 0 : latest));
      const nowMs = Date.now();
      if (
        !forceImmediate &&
        clamped === lastPersistedSecRef.current &&
        nowMs - lastPersistedAtRef.current < 15_000
      ) {
        return;
      }
      lastPersistedAtRef.current = nowMs;
      lastPersistedSecRef.current = clamped;
      upsertHistoryCache(clamped, clamped > 0);
      void updateWatchMarker({
        data: { slug, title, season, episode, marker: clamped },
      }).then((res) => {
        if (res.ok) {
          void queryClient.invalidateQueries({ queryKey: profileStatsQuery.queryKey });
        }
      });
      try {
        const key = `watch-marker:${slug}:${season}:${episode}`;
        localStorage.setItem(key, String(clamped));
      } catch {
        // Ignore quota/storage errors — the server write is the source of truth.
      }
    };

    if (immediate) {
      commitSave(true);
      return;
    }

    // Periodic throttle (every 5s) instead of reset-debounce so frequent BingeAPI timeupdates
    // (250-1000ms) never starve persistence during continuous playback.
    const elapsed = Date.now() - lastPersistedAtRef.current;
    if (elapsed >= 5000) {
      commitSave(false);
    } else if (!saveDebounceRef.current) {
      saveDebounceRef.current = setTimeout(() => {
        saveDebounceRef.current = null;
        commitSave(false);
      }, 5000 - elapsed);
    }
  }

  function flushMarker() {
    const seconds = latestSecondsRef.current;
    if (
      !markerLoadedRef.current ||
      !hasValidPlaybackProgressRef.current ||
      seconds === null ||
      !title
    ) {
      return;
    }
    persistMarker(seconds, true);
  }

  useEffect(() => {
    if (!markerLoaded) return;

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushMarker();
      }
    };

    window.addEventListener("pagehide", flushMarker);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushMarker);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markerLoaded, slug, title, season, episode]);

  const persistMarkerRef = useRef(persistMarker);
  persistMarkerRef.current = persistMarker;
  const saveCompletedMarkerRef = useRef(markPlaybackCompleted);
  saveCompletedMarkerRef.current = markPlaybackCompleted;

  // Clean up all pending playback sync timers only on component unmount
  useEffect(() => {
    return () => {
      if (pauseDebounceRef.current) clearTimeout(pauseDebounceRef.current);
      if (localSeekDebounceRef.current) clearTimeout(localSeekDebounceRef.current);
      if (localPlayDebounceRef.current) clearTimeout(localPlayDebounceRef.current);
      if (remoteSeekDebounceRef.current) clearTimeout(remoteSeekDebounceRef.current);
    };
  }, []);

  // Auto-start fallback resume clock when user clicks inside a silent cross-origin iframe
  useEffect(() => {
    if (hasPlayerTelemetry || !embedUrl || (playlistUrl && !hlsFailed)) return;
    const onWindowBlur = () => {
      if (
        document.activeElement === iframeRef.current &&
        !isPausedByRemoteRef.current &&
        !isEndedRef.current
      ) {
        setFallbackTimerRunning(true);
      }
    };
    window.addEventListener("blur", onWindowBlur);
    return () => window.removeEventListener("blur", onWindowBlur);
  }, [hasPlayerTelemetry, embedUrl, playlistUrl, hlsFailed]);

  // Smart fallback clock: tracks estimated elapsed time and saves resume markers
  // for secondary embed mirrors that emit no postMessage telemetry.
  useEffect(() => {
    if (!markerLoaded || hasPlayerTelemetry || !embedUrl || (playlistUrl && !hlsFailed)) return;
    const shouldTick = party.room
      ? isLocalPlaying && !isPausedByRemote && !isEnded
      : fallbackTimerRunning;
    if (!shouldTick) return;

    let ticks = 0;
    const interval = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const base = latestSecondsRef.current ?? 0;
      const rawNext = Math.floor(base + 1);
      const nextSec =
        playbackDurationSeconds > 0 ? Math.min(rawNext, playbackDurationSeconds) : rawNext;
      latestSecondsRef.current = nextSec;
      setDisplaySeconds(nextSec);
      ticks += 1;
      if (ticks % 5 === 0) {
        persistMarkerRef.current(nextSec, false);
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [
    markerLoaded,
    hasPlayerTelemetry,
    embedUrl,
    playlistUrl,
    hlsFailed,
    party.room,
    isLocalPlaying,
    isPausedByRemote,
    isEnded,
    fallbackTimerRunning,
    playbackDurationSeconds,
  ]);

  // Keep guest fallback clock aligned to host SYNC_TICK without reloading the iframe
  useEffect(() => {
    if (!party.room || party.isHost || hasPlayerTelemetry) return;
    const roomTime = party.room.state?.time;
    if (typeof roomTime !== "number" || !Number.isFinite(roomTime) || roomTime < 0) return;
    if (Math.abs((latestSecondsRef.current ?? 0) - roomTime) > 3) {
      latestSecondsRef.current = roomTime;
      setDisplaySeconds(Math.floor(roomTime));
    }
  }, [party.room, party.isHost, hasPlayerTelemetry]);

  const applyManualSeek = useCallback(
    (targetSec: number) => {
      const clamped = Math.max(0, Math.floor(targetSec));
      const finalSec =
        playbackDurationSeconds > 0 ? Math.min(clamped, playbackDurationSeconds) : clamped;
      latestSecondsRef.current = finalSec;
      setDisplaySeconds(finalSec);
      persistMarkerRef.current(finalSec, true);
      if (party.room) {
        setIsEnded(false);
        isEndedRef.current = false;
        party.sendSeek(finalSec);
        if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", finalSec);
        } else if (!isPausedByRemoteRef.current) {
          lastReloadMetaRef.current = null;
          reloadPlayer(finalSec, !isRoomPausedRef.current, undefined, false);
        }
      } else if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
        sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", finalSec);
      } else {
        lastReloadMetaRef.current = null;
        reloadPlayer(finalSec, fallbackTimerRunning || undefined, undefined, false);
      }
    },
    [playbackDurationSeconds, party, reloadPlayer, fallbackTimerRunning],
  );

  const handleManualTogglePlay = useCallback(() => {
    const cur = Math.max(0, Math.floor(latestSecondsRef.current ?? displaySeconds ?? 0));
    if (party.room) {
      if (isPausedByRemoteRef.current || !isLocalPlayingRef.current) {
        isRoomPausedRef.current = false;
        setIsPausedByRemote(false);
        isPausedByRemoteRef.current = false;
        setIsLocalPlaying(true);
        isLocalPlayingRef.current = true;
        setIsEnded(false);
        isEndedRef.current = false;
        lastReloadMetaRef.current = null;
        party.isRemoteSyncingRef.current = false;
        party.sendPlay(cur);
        if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "play");
        } else {
          reloadPlayer(cur, true, undefined, false);
        }
      } else {
        isRoomPausedRef.current = true;
        setIsPausedByRemote(true);
        isPausedByRemoteRef.current = true;
        setIsLocalPlaying(false);
        isLocalPlayingRef.current = false;
        persistMarkerRef.current(cur, true);
        party.sendPause(cur);
        if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
        }
      }
    } else {
      setFallbackTimerRunning((prev) => {
        if (prev) {
          persistMarkerRef.current(cur, true);
        }
        return !prev;
      });
    }
  }, [displaySeconds, party, reloadPlayer]);

  const handleManualSeekSubmit = useCallback(
    (ev: React.FormEvent<HTMLFormElement>) => {
      ev.preventDefault();
      const parsed = parsePlaybackTime(seekInput);
      if (parsed === null) return;
      applyManualSeek(parsed);
      setSeekInput("");
    },
    [seekInput, applyManualSeek],
  );

  // Listen for player events (play, pause, seek, ended, timeupdate) from embed players (BingeAPI, Vixsrc)
  useEffect(() => {
    if (!markerLoaded) return;

    const toValidSeconds = (v: unknown): number | null => {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
      if (typeof v === "string") {
        const p = parseFloat(v);
        if (Number.isFinite(p) && p >= 0) return p;
      }
      return null;
    };

    const parsePlayerMessage = (
      rawData: unknown,
    ): {
      eventName: string;
      seconds: number | null;
      totalDuration: number | null;
      pauseReason: string;
      oldState: string;
    } | null => {
      let data = rawData;
      if (typeof data === "string") {
        const trimmed = data.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          try {
            data = JSON.parse(trimmed);
          } catch {
            return null;
          }
        } else {
          const lower = trimmed.toLowerCase();
          if (lower.startsWith("time:")) {
            const parsed = parseFloat(lower.slice(5));
            return Number.isFinite(parsed) && parsed >= 0
              ? {
                  eventName: "timeupdate",
                  seconds: parsed,
                  totalDuration: null,
                  pauseReason: "",
                  oldState: "",
                }
              : null;
          }
          if (
            lower === "pause" ||
            lower === "play" ||
            lower === "playing" ||
            lower === "start" ||
            lower === "seeking" ||
            lower === "seek" ||
            lower === "seeked" ||
            lower === "ended" ||
            lower === "finish" ||
            lower === "complete"
          ) {
            return {
              eventName: lower,
              seconds: null,
              totalDuration: null,
              pauseReason: "",
              oldState: "",
            };
          }
          return null;
        }
      }

      if (!data || typeof data !== "object") return null;
      const rawRecord = data as Record<string, unknown>;

      // Handle BingeAPI official bidirectional player events (`source: "bingeapi_player"`)
      if (rawRecord["source"] === "bingeapi_player" && typeof rawRecord["event"] === "string") {
        const ev = rawRecord["event"].toLowerCase();
        const info = rawRecord["info"];
        const infoObj = info && typeof info === "object" ? (info as Record<string, unknown>) : null;
        const extractTime = (val: unknown, obj: Record<string, unknown> | null) =>
          toValidSeconds(val) ??
          (obj
            ? (toValidSeconds(obj["currentTime"]) ??
              toValidSeconds(obj["time"]) ??
              toValidSeconds(obj["position"]) ??
              toValidSeconds(obj["seconds"]))
            : null);
        const extractDur = (val: unknown, obj: Record<string, unknown> | null) =>
          toValidSeconds(val) ?? (obj ? toValidSeconds(obj["duration"]) : null);

        if (ev === "duration") {
          return {
            eventName: "duration",
            seconds: null,
            totalDuration: extractDur(info, infoObj),
            pauseReason: "",
            oldState: "",
          };
        }
        if (ev === "time" || ev === "timeupdate") {
          const sec = extractTime(info, infoObj);
          return sec !== null
            ? {
                eventName: "timeupdate",
                seconds: sec,
                totalDuration: extractDur(null, infoObj),
                pauseReason: "",
                oldState: "",
              }
            : null;
        }
        if (ev === "seek" || ev === "seeked") {
          return {
            eventName: "seeked",
            seconds: extractTime(info, infoObj),
            totalDuration: null,
            pauseReason: "",
            oldState: "",
          };
        }
        if (ev === "play" || ev === "playing" || ev === "pause" || ev === "ended") {
          return {
            eventName: ev === "playing" ? "play" : ev,
            seconds: extractTime(info, infoObj),
            totalDuration: null,
            pauseReason: "",
            oldState: "",
          };
        }
        if (ev === "serverchange") {
          if (typeof info === "string" && info.trim()) {
            setBingeServerName(info.trim());
          }
          return {
            eventName: "serverchange",
            seconds: null,
            totalDuration: null,
            pauseReason: "",
            oldState: "",
          };
        }
        return null;
      }

      const record = data as PlayerMessagePayload;

      let eventName = "";
      let seconds: number | null = null;
      let totalDuration: number | null = null;

      if (typeof record.event === "object" && record.event !== null) {
        const evObj = record.event;
        if (typeof evObj.event === "string") eventName = evObj.event.toLowerCase();
        seconds =
          toValidSeconds(evObj.position) ??
          toValidSeconds(evObj.currentTime) ??
          toValidSeconds(evObj.offset);
        totalDuration = toValidSeconds(evObj.duration);
      } else if (typeof record.event === "string") {
        eventName = record.event.toLowerCase();
      }

      if (typeof record.data === "object" && record.data !== null) {
        const dataObj = record.data;
        if (!eventName && typeof dataObj.event === "string") {
          eventName = dataObj.event.toLowerCase();
        }
        if (seconds === null) {
          seconds =
            toValidSeconds(dataObj.position) ??
            toValidSeconds(dataObj.currentTime) ??
            toValidSeconds(dataObj.offset);
        }
        if (totalDuration === null) {
          totalDuration = toValidSeconds(dataObj.duration);
        }
      }

      if (!eventName && typeof record.type === "string" && record.type !== "PLAYER_EVENT") {
        eventName = record.type.toLowerCase();
      }

      const evAny = record.event as Record<string, unknown> | undefined;
      const dataAny = record.data as Record<string, unknown> | undefined;
      const nestedMeta =
        evAny && typeof evAny["data"] === "object" && evAny["data"] !== null
          ? (evAny["data"] as Record<string, unknown>)
          : dataAny && typeof dataAny["data"] === "object" && dataAny["data"] !== null
            ? (dataAny["data"] as Record<string, unknown>)
            : (dataAny ?? evAny ?? null);

      const pauseReason =
        nestedMeta && typeof nestedMeta["pauseReason"] === "string"
          ? nestedMeta["pauseReason"].toLowerCase()
          : "";
      const oldState =
        nestedMeta && typeof nestedMeta["oldstate"] === "string"
          ? nestedMeta["oldstate"].toLowerCase()
          : "";

      if (seconds === null) {
        const candidates = [
          evAny && typeof evAny["data"] === "object"
            ? (evAny["data"] as Record<string, unknown>)
            : null,
          dataAny && typeof dataAny["data"] === "object"
            ? (dataAny["data"] as Record<string, unknown>)
            : null,
          evAny,
          dataAny,
          record,
          record.info,
          record.payload,
        ];
        for (const cand of candidates) {
          if (cand && typeof cand === "object") {
            const c = cand as PlayerEventData;
            const valid =
              toValidSeconds(c.position) ??
              toValidSeconds(c.offset) ??
              toValidSeconds(c.currentTime) ??
              toValidSeconds(c.time) ??
              toValidSeconds(c.seconds) ??
              toValidSeconds(c.value);
            if (valid !== null) {
              seconds = valid;
              break;
            }
          }
        }
      }

      if (totalDuration === null) {
        const candidates = [record, record.data, record.event, record.info, record.payload];
        for (const cand of candidates) {
          if (cand && typeof cand === "object") {
            const c = cand as PlayerEventData;
            const valid = toValidSeconds(c.duration);
            if (valid !== null && valid > 0) {
              totalDuration = valid;
              break;
            }
          }
        }
      }

      if (!eventName && seconds === null) return null;
      return { eventName, seconds, totalDuration, pauseReason, oldState };
    };

    const handlePlayerMessage = (event: MessageEvent) => {
      // Ignore self-dispatched messages; allow nested player iframes inside the embed provider
      if (event.source === window) return;

      const raw = event.data;
      if (!raw) return;

      // Ignore React DevTools / webpack / unrelated messages
      if (
        typeof raw === "object" &&
        "source" in raw &&
        typeof (raw as Record<string, unknown>)["source"] === "string" &&
        String((raw as Record<string, unknown>)["source"]).startsWith("react-devtools")
      ) {
        return;
      }

      // Strictly ignore cross-origin messages from secondary iframes (e.g. Vixsrc mini-player)
      // while BingeAPI is the primary active player.
      if (activeProviderRef.current === "bingeapi" && activeEmbedUrlRef.current) {
        try {
          if (new URL(activeEmbedUrlRef.current).origin !== event.origin) {
            return;
          }
        } catch {
          return;
        }
      }

      const parsed = parsePlayerMessage(raw);
      if (!parsed) return;
      const { eventName, seconds, totalDuration, pauseReason, oldState } = parsed;

      const isBingeMsg =
        typeof raw === "object" && (raw as Record<string, unknown>)["source"] === "bingeapi_player";
      if (isBingeMsg) {
        bingeReadyRef.current = true;
        if (!hasTelemetryRef.current) {
          hasTelemetryRef.current = true;
          setHasPlayerTelemetry(true);
          setFallbackTimerRunning(false);
        }
        if (
          expAudioEnabledRef.current &&
          (eventName === "play" || eventName === "duration" || eventName === "serverchange")
        ) {
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
        }
        // Apply pending resume / room-join seek & autoplay reliably across BingeAPI startup:
        // - For solo resume, do NOT expire while waiting for the user to press Play; start the
        //   convergence window only once BingeAPI actually starts emitting play/timeupdate.
        // - Reset cleanly on internal BingeAPI `serverchange` failover so resume never drops.
        // - Block pre-seek 0s updates from clobbering the saved Continue Watching marker.
        const pending = pendingBingeSeekRef.current;
        if (pending) {
          const nowMs = Date.now();
          if (eventName === "serverchange") {
            pending.lastSentAt = 0;
            pending.attempts = 0;
            if (pending.isResume) {
              pending.activeSince = null;
            }
            return;
          }
          if (eventName === "duration") {
            if (totalDuration !== null && totalDuration > 0) {
              lastKnownDurationRef.current = totalDuration;
            }
            // Send an eager pre-play seek once without consuming playback convergence attempts
            if (pending.time > 0 && pending.lastSentAt === 0) {
              pending.lastSentAt = nowMs;
              sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "seek", pending.time);
              if (pending.autoplay === true) {
                sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "play");
              } else if (pending.autoplay === false) {
                sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
              }
            }
            return;
          }
          if (
            (eventName === "seeked" || eventName === "seek") &&
            pending.attempts >= 1 &&
            nowMs - pending.lastSentAt >= 1200 &&
            seconds !== null
          ) {
            if (Math.abs(seconds - pending.time) <= 4.5 || pending.isResume) {
              pendingBingeSeekRef.current = null;
            }
          }
          if (pendingBingeSeekRef.current) {
            if (
              pending.activeSince === null &&
              (eventName === "play" || eventName === "timeupdate")
            ) {
              pending.activeSince = nowMs;
            }
            const converged =
              seconds !== null && (pending.time <= 0 || Math.abs(seconds - pending.time) <= 4.0);
            const expired =
              pending.attempts >= 8 ||
              (pending.activeSince !== null && nowMs - pending.activeSince > 20_000);

            if (converged || expired) {
              pendingBingeSeekRef.current = null;
            } else if (
              (eventName === "play" && nowMs - pending.lastSentAt >= 350) ||
              (eventName === "timeupdate" && nowMs - pending.lastSentAt >= 1000)
            ) {
              pending.attempts += 1;
              pending.lastSentAt = nowMs;
              lastRemoteReloadRef.current = nowMs;
              if (pending.time > 0) {
                sendBingeCommand(
                  iframeRef.current,
                  activeEmbedUrlRef.current,
                  "seek",
                  pending.time,
                );
              }
              if (pending.autoplay === true) {
                sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "play");
              } else if (pending.autoplay === false) {
                sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "pause");
              }
              return;
            } else if (
              eventName === "timeupdate" &&
              pending.time > 3 &&
              seconds !== null &&
              Math.abs(seconds - pending.time) > 5
            ) {
              // Still converging — ignore pre-seek 0s update so room/marker isn't clobbered
              return;
            }
          }
        }
        if (eventName === "duration") {
          if (totalDuration !== null && totalDuration > 0) {
            lastKnownDurationRef.current = totalDuration;
          }
          return;
        }
        if (eventName === "serverchange") {
          return;
        }
      }

      const isPlaybackSignal =
        seconds !== null ||
        eventName === "play" ||
        eventName === "playing" ||
        eventName === "start" ||
        eventName === "pause" ||
        eventName === "seek" ||
        eventName === "seeked" ||
        eventName === "seeking" ||
        eventName === "timeupdate" ||
        eventName === "time" ||
        eventName === "ended" ||
        eventName === "complete" ||
        eventName === "finish";

      if (isPlaybackSignal) {
        if (!hasTelemetryRef.current) {
          hasTelemetryRef.current = true;
          setHasPlayerTelemetry(true);
          setFallbackTimerRunning(false);
        }
        if (
          expAudioEnabledRef.current &&
          (eventName === "play" || eventName === "duration" || eventName === "serverchange")
        ) {
          sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "mute");
        }
        if (seconds !== null) {
          setDisplaySeconds(Math.floor(seconds));
        }
      }

      if (totalDuration !== null && totalDuration > 0) {
        lastKnownDurationRef.current = totalDuration;
      }

      const scheduleLocalSeekBroadcast = (sec: number) => {
        if (!Number.isFinite(sec) || sec < 0) return;
        latestSecondsRef.current = sec;
        persistMarkerRef.current(sec, true);
        lastSeekActivityAtRef.current = Date.now();
        if (pauseDebounceRef.current) {
          clearTimeout(pauseDebounceRef.current);
          pauseDebounceRef.current = null;
        }
        const activeParty = partyRef.current;
        const suppressBroadcast =
          !activeParty.room ||
          activeParty.isRemoteSyncingRef.current ||
          Date.now() < expCommandSuppressUntilRef.current ||
          Date.now() - lastRemoteReloadRef.current < REMOTE_SUPPRESS_MS ||
          (remoteActionRef.current.type === "seek" &&
            Date.now() - remoteActionRef.current.ts < REMOTE_SUPPRESS_MS);
        if (suppressBroadcast) return;

        if (localSeekDebounceRef.current) {
          clearTimeout(localSeekDebounceRef.current);
        }
        localSeekDebounceRef.current = setTimeout(() => {
          localSeekDebounceRef.current = null;
          const p = partyRef.current;
          if (
            !p.room ||
            p.isRemoteSyncingRef.current ||
            Date.now() - lastRemoteReloadRef.current < REMOTE_SUPPRESS_MS
          ) {
            return;
          }
          const finalSec = latestSecondsRef.current ?? sec;
          lastSeekActivityAtRef.current = Date.now();
          p.sendSeek(finalSec);
        }, 400);
      };

      const scheduleLocalPlayBroadcast = () => {
        if (pauseDebounceRef.current) {
          clearTimeout(pauseDebounceRef.current);
          pauseDebounceRef.current = null;
        }
        if (!partyRef.current.room || Date.now() < expCommandSuppressUntilRef.current) return;
        if (localPlayDebounceRef.current) {
          clearTimeout(localPlayDebounceRef.current);
        }
        const waitMs =
          pendingSeekEventAtRef.current > 0 && Date.now() - pendingSeekEventAtRef.current < 1500
            ? 450
            : 200;
        localPlayDebounceRef.current = setTimeout(() => {
          localPlayDebounceRef.current = null;
          const p = partyRef.current;
          if (
            !p.room ||
            p.isRemoteSyncingRef.current ||
            Date.now() - lastRemoteReloadRef.current < REMOTE_SUPPRESS_MS
          ) {
            return;
          }
          // Cancel any overlapping seek debounce; PLAY carries the latest timestamp
          if (localSeekDebounceRef.current) {
            clearTimeout(localSeekDebounceRef.current);
            localSeekDebounceRef.current = null;
          }
          const targetSec = latestSecondsRef.current ?? 0;
          p.sendPlay(targetSec);
        }, waitMs);
      };

      const scheduleDebouncedPause = (curSec: number) => {
        // Local pause-hold triggered by ExperimentalAudioOverlay must never pause the Watch Party room
        if (Date.now() < expCommandSuppressUntilRef.current) return;
        if (localPlayDebounceRef.current) {
          clearTimeout(localPlayDebounceRef.current);
          localPlayDebounceRef.current = null;
        }
        if (pauseDebounceRef.current) {
          clearTimeout(pauseDebounceRef.current);
        }
        pauseDebounceRef.current = setTimeout(() => {
          pauseDebounceRef.current = null;
          if (isEndedRef.current || Date.now() < expCommandSuppressUntilRef.current) return;
          // Flush or supersede any pending local seek since sendPause carries targetSec cleanly
          if (localSeekDebounceRef.current) {
            clearTimeout(localSeekDebounceRef.current);
            localSeekDebounceRef.current = null;
          }
          const targetSec = latestSecondsRef.current ?? curSec;
          const knownDur = lastKnownDurationRef.current;
          if (knownDur >= 60 && targetSec > 30 && targetSec >= knownDur - 3) {
            setIsEnded(true);
            isEndedRef.current = true;
            setIsLocalPlaying(false);
            isLocalPlayingRef.current = false;
            saveCompletedMarkerRef.current();
            return;
          }
          const p = partyRef.current;
          isRoomPausedRef.current = true;
          if (p.room && (hlsFailed || !playlistUrl)) {
            setIsPausedByRemote(true);
            isPausedByRemoteRef.current = true;
            lastReloadMetaRef.current = null;
          }
          setIsLocalPlaying(false);
          isLocalPlayingRef.current = false;
          if (Number.isFinite(targetSec) && targetSec >= 0) {
            persistMarkerRef.current(targetSec, true);
          }
          const suppressBroadcast =
            p.isRemoteSyncingRef.current ||
            Date.now() < expCommandSuppressUntilRef.current ||
            (lastRemoteReloadRef.current > 0 &&
              Date.now() - lastRemoteReloadRef.current < REMOTE_SUPPRESS_MS) ||
            (remoteActionRef.current.type === "pause" &&
              Date.now() - remoteActionRef.current.ts < REMOTE_SUPPRESS_MS);
          if (!suppressBroadcast && p.room && Number.isFinite(targetSec)) {
            p.sendPause(targetSec);
          }
        }, 350);
      };

      // 1. Video completion
      if (eventName === "ended" || eventName === "complete" || eventName === "finish") {
        if (pauseDebounceRef.current) {
          clearTimeout(pauseDebounceRef.current);
          pauseDebounceRef.current = null;
        }
        if (localSeekDebounceRef.current) {
          clearTimeout(localSeekDebounceRef.current);
          localSeekDebounceRef.current = null;
        }
        if (localPlayDebounceRef.current) {
          clearTimeout(localPlayDebounceRef.current);
          localPlayDebounceRef.current = null;
        }
        pendingSeekEventAtRef.current = 0;
        setIsEnded(true);
        isEndedRef.current = true;
        setIsLocalPlaying(false);
        isLocalPlayingRef.current = false;
        saveCompletedMarkerRef.current();
        return;
      }

      // Update saved marker to 0 if near the actual end, without resetting latestSecondsRef
      const knownDur = lastKnownDurationRef.current;
      if (seconds !== null && knownDur >= 60 && seconds > 30 && seconds >= knownDur - 8) {
        saveCompletedMarkerRef.current();
      }

      // 2. Seek events (Vixsrc sends "seeked" with currentTime=NaN -> seconds=null!)
      if (eventName === "seeked" || eventName === "seek" || eventName === "seeking") {
        if (pauseDebounceRef.current) {
          clearTimeout(pauseDebounceRef.current);
          pauseDebounceRef.current = null;
        }
        setIsEnded(false);
        isEndedRef.current = false;
        lastSeekActivityAtRef.current = Date.now();

        const startup = iframeStartupRef.current;
        const inStartupSettle =
          !startup.hasStartedPlaying ||
          (startup.playingSince > 0 && Date.now() - startup.playingSince < 2000);
        if (inStartupSettle && (seconds === null || Math.abs(seconds - startup.targetTime) <= 5)) {
          return;
        }

        if (seconds !== null && Number.isFinite(seconds) && seconds >= 0) {
          pendingSeekEventAtRef.current = 0;
          scheduleLocalSeekBroadcast(seconds);
          if (expAudioEnabledRef.current) {
            setExpBingeClock((prev) => ({
              time: seconds,
              telemetryAt: Date.now(),
              isPlaying: prev.isPlaying,
            }));
            if (Date.now() >= expPlaySuppressUntilRef.current) {
              setExpUserSeekTick((tk) => tk + 1);
            }
          }
        } else {
          // Do NOT broadcast latestSecondsRef (that is the old pre-seek timestamp);
          // wait for the upcoming timeupdate carrying the true post-seek currentTime.
          pendingSeekEventAtRef.current = Date.now();
        }
        return;
      }

      // 3. Pause events
      if (eventName === "pause") {
        const curSec = seconds ?? latestSecondsRef.current ?? 0;
        const isNearEnd =
          isEndedRef.current || (knownDur >= 60 && curSec > 30 && curSec >= knownDur - 3);

        if (isNearEnd) {
          setIsEnded(true);
          isEndedRef.current = true;
          setIsLocalPlaying(false);
          isLocalPlayingRef.current = false;
          saveCompletedMarkerRef.current();
          return;
        }

        if (!iframeStartupRef.current.hasStartedPlaying) {
          // Ignore startup/blocked-autoplay pause (oldstate="idle"), but honor real pauses if player was already playing
          if (oldState === "playing" || pauseReason === "interaction") {
            iframeStartupRef.current.hasStartedPlaying = true;
            iframeStartupRef.current.playingSince = Date.now();
            iframeStartupRef.current.expectedAutoplay = false;
          } else {
            return;
          }
        }

        if (
          Number.isFinite(curSec) &&
          curSec >= 0 &&
          Date.now() - lastRemoteReloadRef.current >= REMOTE_SUPPRESS_MS
        ) {
          latestSecondsRef.current = curSec;
        }

        scheduleDebouncedPause(curSec);
        if (expAudioEnabledRef.current) {
          setExpBingeClock({
            time: curSec,
            telemetryAt: Date.now(),
            isPlaying: false,
          });
          if (Date.now() >= expPauseSuppressUntilRef.current) {
            setExpUserPauseTick((tk) => tk + 1);
          }
        }
        return;
      }

      // 4. Play events
      if (eventName === "play" || eventName === "playing" || eventName === "start") {
        if (pauseDebounceRef.current) {
          clearTimeout(pauseDebounceRef.current);
          pauseDebounceRef.current = null;
        }
        const wasRoomPaused = isRoomPausedRef.current;
        setIsEnded(false);
        isEndedRef.current = false;
        isRoomPausedRef.current = false;
        setIsPausedByRemote(false);
        isPausedByRemoteRef.current = false;
        setIsLocalPlaying(true);
        isLocalPlayingRef.current = true;

        const startup = iframeStartupRef.current;
        if (!startup.hasStartedPlaying) {
          startup.hasStartedPlaying = true;
          startup.playingSince = Date.now();
          const wasExpectedAutoplay = startup.expectedAutoplay;
          startup.expectedAutoplay = false;
          if (wasExpectedAutoplay && !wasRoomPaused) {
            if (expAudioEnabledRef.current) {
              const playSec =
                seconds !== null && Number.isFinite(seconds) && seconds >= 0
                  ? seconds
                  : (latestSecondsRef.current ?? 0);
              setExpBingeClock({
                time: playSec,
                telemetryAt: Date.now(),
                isPlaying: true,
              });
              if (Date.now() >= expPlaySuppressUntilRef.current) {
                setExpUserPlayTick((tk) => tk + 1);
              }
            }
            // Startup autoplay (or delayed mobile tap after blocked autoplay) in an already-playing room
            return;
          }
        }

        const p = partyRef.current;
        const isSuppressed =
          p.isRemoteSyncingRef.current ||
          Date.now() - lastRemoteReloadRef.current < REMOTE_SUPPRESS_MS ||
          (remoteActionRef.current.type === "play" &&
            Date.now() - remoteActionRef.current.ts < REMOTE_SUPPRESS_MS);
        if (isSuppressed) {
          return;
        }

        if (seconds !== null && Date.now() - lastRemoteReloadRef.current >= REMOTE_SUPPRESS_MS) {
          latestSecondsRef.current = seconds;
        }
        if (expAudioEnabledRef.current) {
          const playSec =
            seconds !== null && Number.isFinite(seconds) && seconds >= 0
              ? seconds
              : (latestSecondsRef.current ?? 0);
          setExpBingeClock({
            time: playSec,
            telemetryAt: Date.now(),
            isPlaying: true,
          });
          if (Date.now() >= expPlaySuppressUntilRef.current) {
            setExpUserPlayTick((tk) => tk + 1);
          }
        }

        // Only broadcast PLAY if the room was actually paused (avoid echo during scrub/buffering
        // or local experimental-audio pause-hold releases)
        if (wasRoomPaused && p.room && Date.now() >= expCommandSuppressUntilRef.current) {
          scheduleLocalPlayBroadcast();
        }
        return;
      }

      // 5. Timeupdate events (Vixsrc's primary source of valid currentTime!)
      if (eventName === "timeupdate" || eventName === "time" || seconds !== null) {
        if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return;

        const startup = iframeStartupRef.current;
        // Ignore pre-seek 0s emitted while a newly mounted iframe is still seeking to targetTime
        if (
          !startup.hasStartedPlaying &&
          startup.targetTime > 3 &&
          seconds < 3 &&
          Date.now() - startup.mountedAt < 8000
        ) {
          return;
        }

        if (!startup.hasStartedPlaying) {
          if (
            Date.now() - startup.mountedAt < 1800 &&
            startup.targetTime > 3 &&
            Math.abs(seconds - startup.targetTime) > 10
          ) {
            return;
          }
          if (
            Date.now() - lastRemoteReloadRef.current >= REMOTE_SUPPRESS_MS &&
            (!startup.expectedAutoplay ||
              (seconds > 0 && Math.abs(seconds - startup.targetTime) <= 10))
          ) {
            startup.hasStartedPlaying = true;
            startup.playingSince = Date.now();
            startup.expectedAutoplay = false;
          }
        }

        // Ignore trailing timeupdate messages from an unloading iframe during remote reload (first 500ms)
        if (lastRemoteReloadRef.current > 0 && Date.now() - lastRemoteReloadRef.current < 500) {
          return;
        }

        const prevSec = latestSecondsRef.current;
        latestSecondsRef.current = seconds;
        persistMarkerRef.current(seconds, false);
        if (expAudioEnabledRef.current && Date.now() - expLastTimeUpdateAtRef.current >= 120) {
          expLastTimeUpdateAtRef.current = Date.now();
          setExpBingeClock({
            time: seconds,
            telemetryAt: Date.now(),
            isPlaying: isLocalPlayingRef.current,
          });
        }

        const p = partyRef.current;
        const hasPendingSeekEvent =
          pendingSeekEventAtRef.current > 0 && Date.now() - pendingSeekEventAtRef.current < 2500;
        const jumpedBackward = prevSec !== null && prevSec > 0 && seconds < prevSec - 2.0;
        const jumpedForward = prevSec !== null && seconds > prevSec + 3.5;
        if (
          expAudioEnabledRef.current &&
          (jumpedBackward || jumpedForward) &&
          Date.now() >= expPlaySuppressUntilRef.current
        ) {
          setExpBingeClock({
            time: seconds,
            telemetryAt: Date.now(),
            isPlaying: isLocalPlayingRef.current,
          });
          setExpUserSeekTick((tk) => tk + 1);
        }
        const isNearStartupTarget =
          startup.playingSince > 0 &&
          Date.now() - startup.playingSince < 2000 &&
          Math.abs(seconds - startup.targetTime) <= 6;

        if (
          p.room &&
          startup.hasStartedPlaying &&
          !isNearStartupTarget &&
          !p.isRemoteSyncingRef.current &&
          !(
            remoteActionRef.current.type === "seek" &&
            Date.now() - remoteActionRef.current.ts < REMOTE_SUPPRESS_MS
          ) &&
          (hasPendingSeekEvent || jumpedBackward || jumpedForward)
        ) {
          pendingSeekEventAtRef.current = 0;
          if (pauseDebounceRef.current) {
            clearTimeout(pauseDebounceRef.current);
            pauseDebounceRef.current = null;
          }
          if (localPlayDebounceRef.current) {
            // Pending PLAY broadcast will carry this updated seconds value
            return;
          }
          scheduleLocalSeekBroadcast(seconds);
        }
      }
    };

    window.addEventListener("message", handlePlayerMessage);
    return () => {
      window.removeEventListener("message", handlePlayerMessage);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markerLoaded]);

  if (!title) return null;

  const showFallbackNotice = hlsFailed || (streamQuery.isFetched && !playlistUrl);

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <Link
            to="/title/$id"
            params={{ id }}
            search={safeFrom ? { from: safeFrom } : {}}
            className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" />
            {t("watch_backToDetails")}
          </Link>
          <h1 className="break-words font-display text-xl font-semibold text-foreground sm:text-2xl">
            {title.name}
          </h1>
          {activeSeason && activeEpisode ? (
            <p className="truncate text-sm text-muted-foreground">
              S{activeSeason.number} - E{activeEpisode.number} - {activeEpisode.name}
            </p>
          ) : null}
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
          {enabledProviders.length > 1 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1 px-2.5 text-xs font-medium sm:gap-1.5 sm:px-3"
                  title={t("watch_selectServer")}
                >
                  <Server className="size-3.5 shrink-0" />
                  <span>
                    {t("watch_serverLabel")}: {activeProviderConfig?.label ?? selectedProvider}
                  </span>
                  <ChevronDown className="size-3 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {enabledProviders.map((prov) => (
                  <DropdownMenuItem key={prov.id} onClick={() => handleProviderChange(prov.id)}>
                    {prov.label} {selectedProvider === prov.id && "✓"}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-8 gap-1 px-2.5 text-xs font-medium sm:gap-1.5 sm:px-3"
                title={t("watch_selectAudioLang")}
              >
                <Languages className="size-3.5 shrink-0" />
                <span>
                  {t("watch_audioLabel")}:{" "}
                  {selectedLang === "it"
                    ? "Italiano"
                    : selectedLang === "en"
                      ? "English"
                      : selectedLang.toUpperCase()}
                </span>
                <ChevronDown className="size-3 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => handleLanguageChange("it")}>
                🇮🇹 Italiano {selectedLang === "it" && "✓"}
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => handleLanguageChange("en")}>
                🇬🇧 English {selectedLang === "en" && "✓"}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {selectedProvider === "bingeapi" && vixsrcEnabled && title?.tmdbId ? (
            <Button
              type="button"
              variant={expAudioEnabled ? "default" : "outline"}
              size="sm"
              onClick={handleToggleExpAudio}
              title={t("expAudio_toggleTitle")}
              className={`h-8 gap-1 px-2.5 text-xs font-medium sm:gap-1.5 sm:px-3 ${
                expAudioEnabled
                  ? "border-amber-500/70 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30"
                  : ""
              }`}
            >
              <FlaskConical className="size-3.5 shrink-0" />
              <span>{t("expAudio_toggleBtn")}</span>
            </Button>
          ) : null}

          <Button
            variant="outline"
            size="sm"
            onClick={() => setPartyDialogOpen(true)}
            className={`h-8 gap-1.5 px-2.5 text-xs transition-colors sm:gap-2 sm:px-3 ${
              party.room
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20"
                : ""
            }`}
          >
            <Users className="size-3.5 shrink-0" />
            {party.room ? (
              <span className="flex items-center gap-1.5">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
                  <span className="relative inline-flex size-2 rounded-full bg-emerald-500"></span>
                </span>
                <span>
                  {t("party_inParty")} ({party.members.length})
                </span>
              </span>
            ) : (
              <span>{t("party_title")}</span>
            )}
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={toggleFullscreen}
            className="h-8 gap-1.5 px-2.5 text-xs font-medium sm:px-3"
            title={isFullscreen ? t("watch_exitFullscreenTooltip") : t("watch_fullscreenTooltip")}
          >
            {isFullscreen ? <Minimize className="size-3.5" /> : <Maximize className="size-3.5" />}
            <span className="hidden sm:inline">
              {isFullscreen ? t("watch_exitFullscreen") : t("watch_fullscreen")}
            </span>
          </Button>
        </div>
      </div>

      <WatchTogetherDialog
        open={partyDialogOpen}
        onOpenChange={setPartyDialogOpen}
        room={party.room}
        members={party.members}
        currentAccountId={party.currentAccountId}
        isHost={party.isHost}
        isConnected={party.isConnected}
        isConnecting={party.isConnecting}
        isCreating={isCreatingParty}
        error={party.error}
        chatMessages={party.chatMessages}
        onCreateParty={handleCreateParty}
        onJoinParty={handleJoinParty}
        onLeaveParty={handleLeaveParty}
        onSendChat={party.sendChat}
      />

      {playlistUrl && !hlsFailed ? (
        <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-border bg-black">
          <HlsPlayer
            ref={hlsPlayerRef}
            src={playlistUrl}
            title={`${title.name} player`}
            onFatal={() => setHlsFailed(true)}
            onTimeUpdate={(seconds) => persistMarker(seconds)}
            onPlay={(sec) => {
              setIsLocalPlaying(true);
              if (!party.isRemoteSyncingRef.current && party.room) {
                party.sendPlay(sec);
              }
            }}
            onPause={(sec) => {
              setIsLocalPlaying(false);
              if (!party.isRemoteSyncingRef.current && party.room) {
                party.sendPause(sec);
              }
            }}
            onSeek={(sec) => {
              if (!party.isRemoteSyncingRef.current && party.room) {
                party.sendSeek(sec);
              }
            }}
            onEnded={() => {
              setIsEnded(true);
              isEndedRef.current = true;
              setIsLocalPlaying(false);
              isLocalPlayingRef.current = false;
              markPlaybackCompleted();
            }}
            initialSeconds={
              party.room
                ? isRoomMatchingMedia && party.room.state?.time && party.room.state.time > 0
                  ? party.room.state.time
                  : undefined
                : (marker ?? undefined)
            }
          />
          {isEnded ? (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/85 backdrop-blur-sm transition-all">
              {title.backdropUrl ? (
                <img
                  src={title.backdropUrl}
                  alt=""
                  className="pointer-events-none absolute inset-0 size-full select-none object-cover opacity-20 blur-sm filter"
                />
              ) : null}
              <div className="relative z-10 mx-4 flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border/80 bg-card/95 p-6 text-center shadow-2xl">
                <div className="rounded-full bg-emerald-500/10 p-3 text-emerald-400">
                  <CheckCircle2 className="size-6" />
                </div>
                <div className="space-y-1">
                  <h3 className="text-base font-semibold text-foreground">
                    {activeEpisode ? t("watch_episodeEnded") : t("watch_playbackCompleted")}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {nextEpisode
                      ? party.room
                        ? t("watch_nextEpisodePrompt", { episode: nextEpisode.episodeNumber })
                        : t("watch_nextEpisodePromptSolo", { episode: nextEpisode.episodeNumber })
                      : t("watch_completedPrompt")}
                  </p>
                </div>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  {nextEpisode ? (
                    <Button
                      size="sm"
                      className="gap-2 font-medium"
                      onClick={() => {
                        setIsEnded(false);
                        isEndedRef.current = false;
                        setIsPausedByRemote(false);
                        const code = (party.room?.code || partyCode || searchPartyCode || "")
                          .trim()
                          .toUpperCase();
                        void navigate({
                          to: "/watch/$id",
                          params: { id: slug },
                          search: {
                            s: nextEpisode.seasonNumber,
                            e: nextEpisode.episodeNumber,
                            party: code || undefined,
                            ...(safeFrom ? { from: safeFrom } : {}),
                          },
                        });
                      }}
                    >
                      <Play className="size-4 fill-current" />
                      {t("watch_nextEpisodeBtn", { episode: nextEpisode.episodeNumber })}
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="outline"
                    className="gap-1.5"
                    onClick={() => {
                      setIsEnded(false);
                      isEndedRef.current = false;
                      isRoomPausedRef.current = false;
                      setIsPausedByRemote(false);
                      isPausedByRemoteRef.current = false;
                      setIsLocalPlaying(true);
                      isLocalPlayingRef.current = true;
                      latestSecondsRef.current = 0;
                      if (party.room) {
                        party.isRemoteSyncingRef.current = false;
                        party.sendPlay(0);
                      }
                      hlsPlayerRef.current?.seek(0);
                      void hlsPlayerRef.current?.play();
                    }}
                  >
                    <RotateCcw className="size-3.5" />
                    {t("watch_restartBtn")}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : streamQuery.isLoading || !markerLoaded ? (
        <div className="flex aspect-video w-full items-center justify-center rounded-xl border border-border bg-black">
          <Loader2 className="size-6 animate-spin text-muted-foreground" />
        </div>
      ) : embedUrl ? (
        <div className="space-y-2">
          {showFallbackNotice ? (
            <p className="text-xs text-muted-foreground">{t("watch_unavailable")}</p>
          ) : null}
          {selectedProvider === "vixsrc" && adBlockPrompt.shouldShow ? (
            <AdBlockPrompt browser={adBlockPrompt.info.browser} />
          ) : null}
          <div
            ref={playerContainerRef}
            onMouseMove={handleUserActivity}
            onPointerMove={handleUserActivity}
            onMouseDown={handleUserActivity}
            onTouchStart={handleUserActivity}
            className={`group relative w-full overflow-hidden bg-black transition-all ${
              isCssFullscreen
                ? `fixed inset-0 z-50 h-[100dvh] w-full rounded-none border-none ${!isUserActive ? "cursor-none" : ""}`
                : isFullscreen
                  ? `h-screen rounded-none border-none ${!isUserActive ? "cursor-none" : ""}`
                  : "aspect-video rounded-xl border border-border"
            }`}
          >
            {!isEnded &&
              (!party.room ||
                !isPausedByRemote ||
                (selectedProvider === "bingeapi" && hasPlayerTelemetry)) && (
                <iframe
                  key={vixsrcIframeKey}
                  ref={iframeRef}
                  src={vixsrcEmbedUrl ?? embedUrl}
                  title={`${title.name} player`}
                  className="size-full"
                  allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                  allowFullScreen
                  referrerPolicy="origin"
                />
              )}

            {/* In fullscreen, transparent overlay that hides cursor when idle and wakes up on mouse movement */}
            {isFullscreen && (
              <div
                onMouseMove={handleUserActivity}
                onPointerMove={handleUserActivity}
                onMouseDown={handleUserActivity}
                onTouchStart={handleUserActivity}
                className={`absolute inset-0 z-10 bg-transparent transition-opacity duration-300 ${
                  !isUserActive
                    ? "pointer-events-auto cursor-none"
                    : "pointer-events-none cursor-default"
                }`}
                aria-hidden="true"
              />
            )}

            {/* Quick fullscreen toggle button on player container */}
            <button
              type="button"
              onClick={toggleFullscreen}
              className={`absolute top-3 right-3 z-30 rounded-lg bg-black/60 p-2 text-white/80 backdrop-blur transition-opacity duration-300 hover:bg-black/90 hover:text-white ${
                isFullscreen
                  ? isUserActive
                    ? "opacity-100 pointer-events-auto"
                    : "opacity-0 pointer-events-none"
                  : "opacity-0 group-hover:opacity-100 focus:opacity-100 pointer-events-auto"
              }`}
              title={isFullscreen ? t("watch_exitFullscreenTooltip") : t("watch_fullscreenTooltip")}
            >
              {isFullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
            </button>

            {(isEnded ||
              (party.room &&
                isPausedByRemote &&
                !(selectedProvider === "bingeapi" && hasPlayerTelemetry))) && (
              <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/85 backdrop-blur-sm transition-all">
                {title.backdropUrl ? (
                  <img
                    src={title.backdropUrl}
                    alt=""
                    className="absolute inset-0 size-full object-cover opacity-20 filter blur-sm pointer-events-none select-none"
                  />
                ) : null}
                <div className="relative z-10 flex flex-col items-center gap-3 rounded-xl border border-border/80 bg-card/95 p-6 text-center shadow-2xl max-w-sm mx-4">
                  {isEnded ? (
                    <>
                      <div className="rounded-full bg-emerald-500/10 p-3 text-emerald-400">
                        <CheckCircle2 className="size-6" />
                      </div>
                      <div className="space-y-1">
                        <h3 className="text-base font-semibold text-foreground">
                          {activeEpisode ? t("watch_episodeEnded") : t("watch_playbackCompleted")}
                        </h3>
                        <p className="text-xs text-muted-foreground">
                          {nextEpisode
                            ? party.room
                              ? t("watch_nextEpisodePrompt", { episode: nextEpisode.episodeNumber })
                              : t("watch_nextEpisodePromptSolo", {
                                  episode: nextEpisode.episodeNumber,
                                })
                            : t("watch_completedPrompt")}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
                        {nextEpisode && (
                          <Button
                            size="sm"
                            className="gap-2 font-medium"
                            onClick={() => {
                              setIsEnded(false);
                              isEndedRef.current = false;
                              setIsPausedByRemote(false);
                              const code = (party.room?.code || partyCode || searchPartyCode || "")
                                .trim()
                                .toUpperCase();
                              void navigate({
                                to: "/watch/$id",
                                params: { id: slug },
                                search: {
                                  s: nextEpisode.seasonNumber,
                                  e: nextEpisode.episodeNumber,
                                  party: code || undefined,
                                  ...(safeFrom ? { from: safeFrom } : {}),
                                },
                              });
                            }}
                          >
                            <Play className="size-4 fill-current" />
                            {t("watch_nextEpisodeBtn", { episode: nextEpisode.episodeNumber })}
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          className="gap-1.5"
                          onClick={() => {
                            setIsEnded(false);
                            isEndedRef.current = false;
                            isRoomPausedRef.current = false;
                            setIsPausedByRemote(false);
                            isPausedByRemoteRef.current = false;
                            setIsLocalPlaying(true);
                            isLocalPlayingRef.current = true;
                            latestSecondsRef.current = 0;
                            lastReloadMetaRef.current = null;
                            if (party.room) {
                              party.isRemoteSyncingRef.current = false;
                              party.sendPlay(0);
                            }
                            if (activeProviderRef.current === "bingeapi" && bingeReadyRef.current) {
                              sendBingeCommand(
                                iframeRef.current,
                                activeEmbedUrlRef.current,
                                "seek",
                                0,
                              );
                              sendBingeCommand(
                                iframeRef.current,
                                activeEmbedUrlRef.current,
                                "play",
                              );
                            } else {
                              reloadPlayer(0, true);
                            }
                          }}
                        >
                          <RotateCcw className="size-3.5" />
                          {t("watch_restartBtn")}
                        </Button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="rounded-full bg-primary/10 p-3 text-primary">
                        <Pause className="size-6 animate-pulse" />
                      </div>
                      <div className="space-y-1">
                        <h3 className="text-base font-semibold text-foreground">
                          {t("watch_pausedTitle")}
                        </h3>
                        <p className="text-xs text-muted-foreground">{t("watch_pausedDesc")}</p>
                      </div>
                      <div className="flex items-center gap-2 mt-1">
                        <Button
                          size="sm"
                          className="gap-2 font-medium"
                          onClick={() => {
                            const cur = latestSecondsRef.current ?? party.room?.state?.time ?? 0;
                            isRoomPausedRef.current = false;
                            setIsPausedByRemote(false);
                            isPausedByRemoteRef.current = false;
                            setIsLocalPlaying(true);
                            isLocalPlayingRef.current = true;
                            lastReloadMetaRef.current = null;
                            party.isRemoteSyncingRef.current = false;
                            party.sendPlay(cur);
                            if (!playlistUrl || hlsFailed) {
                              reloadPlayer(cur, true);
                            }
                          }}
                        >
                          <Play className="size-4 fill-current" />
                          {t("watch_resumeTogether")}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          className="gap-1.5"
                          onClick={toggleFullscreen}
                          title={isFullscreen ? t("watch_exitFullscreen") : t("watch_fullscreen")}
                        >
                          {isFullscreen ? (
                            <Minimize className="size-4" />
                          ) : (
                            <Maximize className="size-4" />
                          )}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {!hasPlayerTelemetry && (Boolean(party.room) || selectedProvider !== "vixsrc") ? (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card/80 px-3 py-2 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="font-medium text-muted-foreground">
                  {party.room ? t("watch_manualPartySync") : t("watch_manualResumeMode")}
                </span>
                <span className="rounded bg-muted px-2 py-0.5 font-mono text-foreground">
                  {formatPlaybackTime(displaySeconds)}
                </span>
                {!party.room && marker && marker > 0 && !fallbackTimerRunning ? (
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                    {t("watch_resumeAtHint", { time: formatPlaybackTime(marker) })}
                  </span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleManualTogglePlay}
                  className="h-7 gap-1 px-2 text-xs"
                >
                  {(party.room ? isLocalPlaying && !isPausedByRemote : fallbackTimerRunning) ? (
                    <>
                      <Pause className="size-3" />
                      <span>{party.room ? t("watch_pauseParty") : t("watch_pauseTimer")}</span>
                    </>
                  ) : (
                    <>
                      <Play className="size-3" />
                      <span>{party.room ? t("watch_playParty") : t("watch_startTimer")}</span>
                    </>
                  )}
                </Button>

                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => applyManualSeek((latestSecondsRef.current ?? displaySeconds) - 15)}
                  className="h-7 gap-1 px-2 text-xs"
                  title="-15s"
                >
                  <SkipBack className="size-3" />
                  <span>-15s</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => applyManualSeek((latestSecondsRef.current ?? displaySeconds) + 15)}
                  className="h-7 gap-1 px-2 text-xs"
                  title="+15s"
                >
                  <SkipForward className="size-3" />
                  <span>+15s</span>
                </Button>

                <form onSubmit={handleManualSeekSubmit} className="flex items-center gap-1">
                  <input
                    type="text"
                    value={seekInput}
                    onChange={(ev) => setSeekInput(ev.target.value)}
                    placeholder={t("watch_timePlaceholder")}
                    className="h-7 w-16 rounded-md border border-border bg-background px-2 font-mono text-base text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none sm:text-xs"
                    aria-label={t("watch_timePlaceholder")}
                  />
                  <Button type="submit" size="sm" variant="secondary" className="h-7 px-2 text-xs">
                    {party.room ? t("watch_syncTime") : t("watch_setTime")}
                  </Button>
                </form>

                {!party.room && displaySeconds > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setFallbackTimerRunning(false);
                      latestSecondsRef.current = 0;
                      setDisplaySeconds(0);
                      saveCompletedMarkerToStorage();
                    }}
                    className="h-7 px-2 text-xs text-muted-foreground"
                    title={t("watch_resetTime")}
                  >
                    <RotateCcw className="size-3" />
                  </Button>
                ) : null}
              </div>
            </div>
          ) : hasPlayerTelemetry && selectedProvider !== "vixsrc" ? (
            <p className="inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-500">
              <CheckCircle2 className="size-3" />
              <span>
                {t("watch_autoSyncActive")}
                {bingeServerName ? ` · ${bingeServerName}` : ""}
              </span>
            </p>
          ) : null}

          {expAudioEnabled && selectedProvider === "bingeapi" && title.tmdbId ? (
            <ExperimentalAudioOverlay
              player={player}
              tmdbId={title.tmdbId}
              type={title.type}
              season={activeSeason?.number}
              episode={activeEpisode?.number}
              bingeClock={expBingeClock}
              userPauseTick={expUserPauseTick}
              userPlayTick={expUserPlayTick}
              userSeekTick={expUserSeekTick}
              offsetSeconds={expAudioOffset}
              autoFollow={isIos ? false : expAudioAutoFollow}
              isIos={isIos}
              onOffsetChange={handleExpOffsetChange}
              onAutoFollowChange={handleExpAutoFollowChange}
              onSyncBingePause={handleExpSyncBingePause}
              onSyncBingePlay={handleExpSyncBingePlay}
              onSyncBingeLiveSeek={handleExpSyncBingeLiveSeek}
              onRequestMuteBinge={handleExpMuteBinge}
              onDisable={() => {
                setExpAudioEnabled(false);
                if (bingeReadyRef.current) {
                  sendBingeCommand(iframeRef.current, activeEmbedUrlRef.current, "unmute");
                }
              }}
            />
          ) : null}
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-card p-10 text-center">
          <p className="text-sm font-medium text-card-foreground">{t("title_unavailable")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {title.tmdbId ? t("watch_noHostConfigured") : t("watch_noExternalId")}
          </p>
        </div>
      )}

      {activeSeason && activeSeason.episodes.length > 0 ? (
        <section className="space-y-4">
          <ScrollableRow>
            {title.seasons.map((sn) => (
              <Link
                key={sn.number}
                to="/watch/$id"
                params={{ id }}
                search={{
                  s: sn.number,
                  e: undefined,
                  party: partyCode ?? undefined,
                  ...(safeFrom ? { from: safeFrom } : {}),
                }}
                className={`shrink-0 rounded-full border px-4 py-1.5 text-xs font-medium transition-colors ${
                  sn.number === activeSeason.number
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border text-muted-foreground hover:border-primary/50"
                }`}
              >
                {sn.name}
              </Link>
            ))}
          </ScrollableRow>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {activeSeason.episodes.map((ep) => {
              const isEpWatched = watchedSet.has(`${activeSeason.number}:${ep.number}`);
              return (
                <Link
                  key={ep.id}
                  to="/watch/$id"
                  params={{ id }}
                  search={{
                    s: activeSeason.number,
                    e: ep.number,
                    party: partyCode ?? undefined,
                    ...(safeFrom ? { from: safeFrom } : {}),
                  }}
                  className={`flex min-w-0 items-center gap-3 rounded-lg border p-3 transition-colors ${
                    ep.number === activeEpisode?.number
                      ? "border-primary bg-primary/10"
                      : isEpWatched
                        ? "border-emerald-500/30 bg-card/80 hover:border-primary/50"
                        : "border-border bg-card hover:border-primary/50"
                  }`}
                >
                  <span className="w-6 shrink-0 font-display text-sm text-muted-foreground">
                    {ep.number}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm text-card-foreground">
                    {ep.name}
                  </span>
                  {isEpWatched ? (
                    <CheckCircle2 className="size-4 shrink-0 text-emerald-400" />
                  ) : null}
                </Link>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
