import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  FlaskConical,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/lib/i18n-hook";
import { buildEmbedUrl, formatPlaybackTime } from "@/lib/streaming/player";
import type { PlayerConfig, TitleType } from "@/lib/streaming/types";

export interface BingeClockSnapshot {
  time: number;
  updatedAt: number;
  isPlaying: boolean;
}

export interface ExperimentalAudioOverlayProps {
  player: PlayerConfig;
  tmdbId: number;
  type: TitleType;
  season?: number | undefined;
  episode?: number | undefined;
  bingeClock: BingeClockSnapshot;
  userPauseTick: number;
  userPlayTick: number;
  userSeekTick: number;
  offsetSeconds: number;
  autoFollow: boolean;
  onOffsetChange: (offset: number) => void;
  onAutoFollowChange: (value: boolean) => void;
  onSyncBingePause: () => void;
  onSyncBingePlay: () => void;
  onSyncBingeSeekAndPause: (targetSeconds: number) => void;
  onRequestMuteBinge: () => void;
  onDisable: () => void;
}

type SyncPhase = "waiting" | "holding" | "synced" | "paused";

interface ParsedVixEvent {
  eventName: string;
  seconds: number | null;
  oldState: string;
}

/** Typical ms between sending `play` via postMessage and BingeAPI rendering the next frame. */
const BINGE_WAKEUP_LEAD_SEC = 0.14;
/** How far ahead to seek BingeAPI when it falls behind Vixsrc, so Vixsrc walks right into it. */
const OVERSHOOT_LEAD_SEC = 2.4;
/** How many seconds earlier than BingeAPI's paused time to start Vixsrc on reload. */
const VIXSRC_PRELOAD_LEAD_SEC = 2;

function toValidSec(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === "string") {
    const n = Number.parseFloat(val);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function parseVixMessage(raw: unknown): ParsedVixEvent | null {
  let payload: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== "object") return null;
  const rec = payload as Record<string, unknown>;

  let eventName = "";
  let seconds: number | null = null;
  let oldState = "";

  const dataObj =
    rec["data"] && typeof rec["data"] === "object"
      ? (rec["data"] as Record<string, unknown>)
      : null;
  const evObj =
    rec["event"] && typeof rec["event"] === "object"
      ? (rec["event"] as Record<string, unknown>)
      : null;

  if (typeof rec["event"] === "string") eventName = rec["event"].toLowerCase();
  if (!eventName && evObj && typeof evObj["event"] === "string") {
    eventName = evObj["event"].toLowerCase();
  }
  if (!eventName && dataObj && typeof dataObj["event"] === "string") {
    eventName = dataObj["event"].toLowerCase();
  }
  if (!eventName && typeof rec["type"] === "string" && rec["type"] !== "PLAYER_EVENT") {
    eventName = rec["type"].toLowerCase();
  }

  const nestedData =
    dataObj && dataObj["data"] && typeof dataObj["data"] === "object"
      ? (dataObj["data"] as Record<string, unknown>)
      : evObj && evObj["data"] && typeof evObj["data"] === "object"
        ? (evObj["data"] as Record<string, unknown>)
        : null;

  for (const obj of [nestedData, dataObj, evObj, rec]) {
    if (!obj) continue;
    if (!oldState && typeof obj["oldstate"] === "string") {
      oldState = obj["oldstate"].toLowerCase();
    }
    if (seconds === null) {
      seconds =
        toValidSec(obj["currentTime"]) ??
        toValidSec(obj["position"]) ??
        toValidSec(obj["offset"]) ??
        toValidSec(obj["time"]) ??
        toValidSec(obj["seconds"]);
    }
  }

  if (!eventName && seconds === null) return null;
  return { eventName, seconds, oldState };
}

export function ExperimentalAudioOverlay({
  player,
  tmdbId,
  type,
  season,
  episode,
  bingeClock,
  userPauseTick,
  userPlayTick,
  userSeekTick,
  offsetSeconds,
  autoFollow,
  onOffsetChange,
  onAutoFollowChange,
  onSyncBingePause,
  onSyncBingePlay,
  onSyncBingeSeekAndPause,
  onRequestMuteBinge,
  onDisable,
}: ExperimentalAudioOverlayProps) {
  const { t } = useTranslation();

  const [miniVisible, setMiniVisible] = useState(true);
  const [iframeKey, setIframeKey] = useState(0);
  const [offsetDraft, setOffsetDraft] = useState(offsetSeconds.toFixed(1));
  const [vixTime, setVixTime] = useState<number | null>(null);
  const [phase, setPhase] = useState<SyncPhase>("waiting");

  const bingeClockRef = useRef<BingeClockSnapshot>(bingeClock);
  const latestOffsetRef = useRef(offsetSeconds);
  const latestVixClockRef = useRef<{ time: number; updatedAt: number } | null>(null);
  const autoFollowRef = useRef(autoFollow);
  const phaseRef = useRef<SyncPhase>("waiting");
  // Exact BingeAPI paused timestamp we are waiting for Vixsrc to walk up to
  const holdBingeTimeRef = useRef<number>(bingeClock.time);
  const iframeMountedAtRef = useRef(Date.now());
  const expectedStartAtRef = useRef(0);
  const syncedSinceRef = useRef(0);
  const lastCorrectionAtRef = useRef(0);
  const driftStreakRef = useRef<{ dir: number; count: number }>({ dir: 0, count: 0 });
  const overshootCountRef = useRef(0);
  const prevVixTimeRef = useRef<number | null>(null);
  const vixResumedExplicitlyRef = useRef(false);
  const prevUserPauseTickRef = useRef(userPauseTick);
  const prevUserPlayTickRef = useRef(userPlayTick);
  const prevUserSeekTickRef = useRef(userSeekTick);
  const prevOffsetRef = useRef(offsetSeconds);
  const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const offsetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  bingeClockRef.current = bingeClock;
  latestOffsetRef.current = offsetSeconds;
  autoFollowRef.current = autoFollow;
  phaseRef.current = phase;

  const clearReleaseTimer = useCallback(() => {
    if (releaseTimerRef.current) {
      clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  }, []);

  /** Estimate BingeAPI's current live time by extrapolating from its last telemetry packet. */
  const getLiveBingeTime = useCallback((nowMs: number): number => {
    const snap = bingeClockRef.current;
    if (!snap.isPlaying || snap.updatedAt <= 0) return snap.time;
    const ageSec = Math.min(3, Math.max(0, (nowMs - snap.updatedAt) / 1000));
    return snap.time + ageSec;
  }, []);

  /** Estimate Vixsrc's current live time from its last advancing tick. */
  const getLiveVixTime = useCallback((nowMs: number): number | null => {
    const snap = latestVixClockRef.current;
    if (!snap) return null;
    const ageSec = Math.min(3, Math.max(0, (nowMs - snap.updatedAt) / 1000));
    return snap.time + ageSec;
  }, []);

  // Refine holdBingeTimeRef if BingeAPI reports its actual post-seek keyframe while holding/waiting
  useEffect(() => {
    if (phaseRef.current !== "waiting" && phaseRef.current !== "holding") return;
    if (bingeClock.isPlaying) return;
    if (Math.abs(bingeClock.time - holdBingeTimeRef.current) <= 8) {
      holdBingeTimeRef.current = bingeClock.time;
    }
  }, [bingeClock.time, bingeClock.isPlaying]);

  const [iframeSrc, setIframeSrc] = useState<string | null>(() => {
    const pausedBinge = Math.max(0, bingeClock.time);
    holdBingeTimeRef.current = pausedBinge;
    // Start Vixsrc ~2s BEFORE BingeAPI's paused timestamp so Vixsrc buffers and then walks
    // right into BingeAPI's hot paused frame -> zero-seek instant unpause!
    const rawStart = pausedBinge + offsetSeconds;
    const initialStart =
      pausedBinge >= 3
        ? Math.max(0, Math.floor(rawStart) - VIXSRC_PRELOAD_LEAD_SEC)
        : Math.max(0, Math.floor(rawStart));
    expectedStartAtRef.current = initialStart;
    return buildEmbedUrl(player, {
      tmdbId,
      type,
      season,
      episode,
      startAt: initialStart,
      autoplay: true,
      lang: "it",
      provider: "vixsrc",
    });
  });

  const activeVixOriginRef = useRef<string | null>(null);
  useEffect(() => {
    if (!iframeSrc) {
      activeVixOriginRef.current = null;
      return;
    }
    try {
      activeVixOriginRef.current = new URL(iframeSrc).origin;
    } catch {
      activeVixOriginRef.current = null;
    }
  }, [iframeSrc]);

  useEffect(() => {
    setOffsetDraft(offsetSeconds.toFixed(1));
  }, [offsetSeconds]);

  // Pause BingeAPI right away on mount so it waits hot in memory at its current frame
  useEffect(() => {
    if (iframeSrc) {
      onRequestMuteBinge();
      onSyncBingePause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Release BingeAPI from paused hold with sub-150ms precision (NO seek, NO rebuffer!).
   */
  const releaseBingeNow = useCallback(() => {
    clearReleaseTimer();
    const nowMs = Date.now();
    setPhase("synced");
    phaseRef.current = "synced";
    syncedSinceRef.current = nowMs;
    lastCorrectionAtRef.current = nowMs;
    driftStreakRef.current = { dir: 0, count: 0 };
    overshootCountRef.current = 0;
    onSyncBingePlay();
  }, [clearReleaseTimer, onSyncBingePlay]);

  /**
   * Arm (or refine) the release timer so BingeAPI unpauses the exact millisecond Vixsrc catches up
   * to `holdBingeTimeRef.current`. If Vixsrc is already past it, overshoot BingeAPI slightly ahead
   * and hold so Vixsrc walks cleanly into it (eliminates HLS keyframe & seek latency desync!).
   */
  const scheduleOrOvershootHold = useCallback(
    (vixSec: number, nowMs: number) => {
      const targetBingeForVix = Math.max(0, vixSec - latestOffsetRef.current);
      const remainingSec = holdBingeTimeRef.current - targetBingeForVix;

      // Vixsrc is already right at (or within ~0.35s past) BingeAPI's paused frame -> release now!
      if (remainingSec <= BINGE_WAKEUP_LEAD_SEC && remainingSec >= -0.35) {
        releaseBingeNow();
        return;
      }

      // Vixsrc is ahead of BingeAPI's paused frame -> overshoot BingeAPI +2.4s ahead & hold!
      if (remainingSec < -0.35) {
        if (overshootCountRef.current >= 2) {
          releaseBingeNow();
          return;
        }
        overshootCountRef.current += 1;
        clearReleaseTimer();
        const overshootTarget = Math.max(0, targetBingeForVix + OVERSHOOT_LEAD_SEC);
        holdBingeTimeRef.current = overshootTarget;
        setPhase("holding");
        phaseRef.current = "holding";
        lastCorrectionAtRef.current = nowMs;
        onSyncBingeSeekAndPause(overshootTarget);
        // Arm a refined timer as backup so we release cleanly even before next Vixsrc tick
        const waitMs = Math.max(
          100,
          Math.round((OVERSHOOT_LEAD_SEC - BINGE_WAKEUP_LEAD_SEC) * 1000),
        );
        releaseTimerRef.current = setTimeout(() => {
          releaseTimerRef.current = null;
          if (phaseRef.current === "holding" || phaseRef.current === "waiting") {
            releaseBingeNow();
          }
        }, waitMs);
        return;
      }

      // Vixsrc is behind BingeAPI's paused frame -> hold BingeAPI paused and arm exact release timer
      if (remainingSec > 10) {
        // Way too far ahead (>10s) -> reposition BingeAPI closer (+2.4s ahead)
        clearReleaseTimer();
        const closerTarget = Math.max(0, targetBingeForVix + OVERSHOOT_LEAD_SEC);
        holdBingeTimeRef.current = closerTarget;
        setPhase("holding");
        phaseRef.current = "holding";
        onSyncBingeSeekAndPause(closerTarget);
        return;
      }

      setPhase("holding");
      phaseRef.current = "holding";
      clearReleaseTimer();
      const delayMs = Math.max(0, Math.round((remainingSec - BINGE_WAKEUP_LEAD_SEC) * 1000));
      if (delayMs <= 40) {
        releaseBingeNow();
      } else {
        releaseTimerRef.current = setTimeout(() => {
          releaseTimerRef.current = null;
          if (phaseRef.current === "holding" || phaseRef.current === "waiting") {
            releaseBingeNow();
          }
        }, delayMs);
      }
    },
    [clearReleaseTimer, onSyncBingeSeekAndPause, releaseBingeNow],
  );

  /**
   * Align BingeAPI smoothly to Vixsrc's LIVE clock WITHOUT reloading Vixsrc:
   * - If BingeAPI is ahead -> pause-hold (zero seek, zero rebuffer!)
   * - If BingeAPI is behind -> seek BingeAPI +2.4s ahead & pause-hold until Vixsrc catches up
   */
  const alignBingeToLiveVix = useCallback(
    (vixSec: number, bingeSec: number, nowMs: number, force = false) => {
      const expectedBinge = Math.max(0, vixSec - latestOffsetRef.current);
      const diff = bingeSec - expectedBinge; // >0 means BingeAPI is AHEAD; <0 means BingeAPI is BEHIND

      if (!force && Math.abs(diff) <= 0.45) return;

      clearReleaseTimer();
      overshootCountRef.current = 0;
      driftStreakRef.current = { dir: 0, count: 0 };
      lastCorrectionAtRef.current = nowMs;

      if (diff > 0.25 && diff <= 6.0) {
        // Zero-seek pause-hold: freeze BingeAPI right here and unpause the exact ms Vixsrc catches up!
        holdBingeTimeRef.current = bingeSec;
        setPhase("holding");
        phaseRef.current = "holding";
        onSyncBingePause();
        const delayMs = Math.max(0, Math.round((diff - BINGE_WAKEUP_LEAD_SEC) * 1000));
        if (delayMs <= 40) {
          releaseBingeNow();
        } else {
          releaseTimerRef.current = setTimeout(() => {
            releaseTimerRef.current = null;
            if (phaseRef.current === "holding") {
              releaseBingeNow();
            }
          }, delayMs);
        }
      } else {
        // BingeAPI is behind (or far off): seek slightly AHEAD (+2.4s) & pause-hold!
        const overshootTarget = Math.max(0, expectedBinge + OVERSHOOT_LEAD_SEC);
        holdBingeTimeRef.current = overshootTarget;
        setPhase("holding");
        phaseRef.current = "holding";
        onSyncBingeSeekAndPause(overshootTarget);
        const delayMs = Math.max(
          100,
          Math.round((OVERSHOOT_LEAD_SEC - BINGE_WAKEUP_LEAD_SEC) * 1000),
        );
        releaseTimerRef.current = setTimeout(() => {
          releaseTimerRef.current = null;
          if (phaseRef.current === "holding") {
            releaseBingeNow();
          }
        }, delayMs);
      }
    },
    [clearReleaseTimer, onSyncBingePause, onSyncBingeSeekAndPause, releaseBingeNow],
  );

  const stopVixsrcForPause = useCallback(() => {
    clearReleaseTimer();
    vixResumedExplicitlyRef.current = false;
    prevVixTimeRef.current = null;
    latestVixClockRef.current = null;
    driftStreakRef.current = { dir: 0, count: 0 };
    overshootCountRef.current = 0;
    setVixTime(null);
    setPhase("paused");
    phaseRef.current = "paused";
    // Unmount Vixsrc iframe while paused so audio stops immediately and no stray
    // timeupdate from Vixsrc can accidentally unpause BingeAPI.
    setIframeSrc(null);
  }, [clearReleaseTimer]);

  const reloadVixsrcAndWait = useCallback(
    (wantAutoplay: boolean) => {
      if (!wantAutoplay) {
        stopVixsrcForPause();
        return;
      }
      clearReleaseTimer();
      vixResumedExplicitlyRef.current = false;
      const nowMs = Date.now();
      const currentBinge = Math.max(0, getLiveBingeTime(nowMs));
      holdBingeTimeRef.current = currentBinge;
      overshootCountRef.current = 0;
      driftStreakRef.current = { dir: 0, count: 0 };

      const rawStart = currentBinge + latestOffsetRef.current;
      const targetStart =
        currentBinge >= 3
          ? Math.max(0, Math.floor(rawStart) - VIXSRC_PRELOAD_LEAD_SEC)
          : Math.max(0, Math.floor(rawStart));

      expectedStartAtRef.current = targetStart;
      iframeMountedAtRef.current = nowMs;
      prevVixTimeRef.current = null;
      latestVixClockRef.current = null;
      setVixTime(null);

      const url = buildEmbedUrl(player, {
        tmdbId,
        type,
        season,
        episode,
        startAt: targetStart,
        autoplay: true,
        lang: "it",
        provider: "vixsrc",
      });
      setIframeSrc(url);
      setIframeKey((k) => k + 1);

      setPhase("waiting");
      phaseRef.current = "waiting";
      onRequestMuteBinge();
      onSyncBingePause();
    },
    [
      clearReleaseTimer,
      stopVixsrcForPause,
      getLiveBingeTime,
      player,
      tmdbId,
      type,
      season,
      episode,
      onRequestMuteBinge,
      onSyncBingePause,
    ],
  );

  // Reset mini-iframe cleanly if title/episode changes while overlay stays open
  const prevMediaKeyRef = useRef(`${tmdbId}:${type}:${season ?? 0}:${episode ?? 0}`);
  useEffect(() => {
    const key = `${tmdbId}:${type}:${season ?? 0}:${episode ?? 0}`;
    if (prevMediaKeyRef.current === key) return;
    prevMediaKeyRef.current = key;
    reloadVixsrcAndWait(true);
  }, [tmdbId, type, season, episode, reloadVixsrcAndWait]);

  // Vixsrc is the clock master.
  // CRITICAL: Only consider Vixsrc "started" when its clock is ACTUALLY ADVANCING (two consecutive
  // ticks moving forward), NOT on an early buffered "play" event! That eliminates startup desync.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const expectedOrigin = activeVixOriginRef.current;
      if (!expectedOrigin || event.origin !== expectedOrigin) return;
      const parsed = parseVixMessage(event.data);
      if (!parsed) return;

      const { eventName, seconds, oldState } = parsed;
      const nowMs = Date.now();
      const sinceMount = nowMs - iframeMountedAtRef.current;

      // Ignore transient 0s reports while newly mounted Vixsrc iframe seeks to startAt
      if (
        (phaseRef.current === "waiting" || phaseRef.current === "holding") &&
        expectedStartAtRef.current > 3 &&
        seconds !== null &&
        seconds < 2 &&
        sinceMount < 8000
      ) {
        return;
      }

      if (eventName === "pause") {
        if (
          (phaseRef.current === "waiting" || phaseRef.current === "holding") &&
          oldState === "idle"
        ) {
          return;
        }
        vixResumedExplicitlyRef.current = false;
        if (phaseRef.current === "synced" || phaseRef.current === "holding") {
          clearReleaseTimer();
          setPhase("paused");
          phaseRef.current = "paused";
          onSyncBingePause();
        }
        return;
      }

      if (eventName === "ended" || eventName === "complete") {
        vixResumedExplicitlyRef.current = false;
        clearReleaseTimer();
        setPhase("paused");
        phaseRef.current = "paused";
        onSyncBingePause();
        return;
      }

      // Only treat Vixsrc as resuming after pause when Vixsrc emits an explicit play event
      // (never on a stray trailing timeupdate right after BingeAPI was paused!).
      if (phaseRef.current === "paused" && (eventName === "play" || eventName === "playing")) {
        vixResumedExplicitlyRef.current = true;
      }

      const prevVix = prevVixTimeRef.current;
      const isAdvancing =
        seconds !== null && prevVix !== null && seconds > prevVix && seconds - prevVix < 3.5;

      if (seconds !== null) {
        prevVixTimeRef.current = seconds;
        latestVixClockRef.current = { time: seconds, updatedAt: nowMs };
        setVixTime(seconds);
      }

      // 1. Waiting / Holding: wait for Vixsrc to actually advance (proves audio is flowing!)
      if (phaseRef.current === "waiting" || phaseRef.current === "holding") {
        if (isAdvancing && seconds !== null) {
          scheduleOrOvershootHold(seconds, nowMs);
        }
        return;
      }

      // 2. Resumed explicitly inside Vixsrc mini-player after pause
      if (
        phaseRef.current === "paused" &&
        vixResumedExplicitlyRef.current &&
        isAdvancing &&
        seconds !== null
      ) {
        vixResumedExplicitlyRef.current = false;
        holdBingeTimeRef.current = getLiveBingeTime(nowMs);
        scheduleOrOvershootHold(seconds, nowMs);
        return;
      }

      // 3. While synced: ONLY auto-correct for large buffering stalls (>2.5s across 3 ticks,
      // 15s cooldown) so normal playback never flashes BingeAPI's play/seek overlay arrow!
      if (
        phaseRef.current === "synced" &&
        isAdvancing &&
        seconds !== null &&
        autoFollowRef.current
      ) {
        if (nowMs - syncedSinceRef.current < 5000 || nowMs - lastCorrectionAtRef.current < 15_000) {
          return;
        }
        const snap = bingeClockRef.current;
        if (!snap.isPlaying || nowMs - snap.updatedAt > 2500) return;

        const liveBinge = getLiveBingeTime(nowMs);
        const expectedBinge = Math.max(0, seconds - latestOffsetRef.current);
        const diff = liveBinge - expectedBinge;

        if (Math.abs(diff) > 2.5) {
          const dir = diff > 0 ? 1 : -1;
          if (driftStreakRef.current.dir === dir) {
            driftStreakRef.current.count += 1;
          } else {
            driftStreakRef.current = { dir, count: 1 };
          }
          if (driftStreakRef.current.count >= 3) {
            alignBingeToLiveVix(seconds, liveBinge, nowMs);
          }
        } else {
          driftStreakRef.current = { dir: 0, count: 0 };
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    alignBingeToLiveVix,
    clearReleaseTimer,
    getLiveBingeTime,
    onSyncBingePause,
    scheduleOrOvershootHold,
  ]);

  // User genuinely paused BingeAPI -> lock into paused state IMMEDIATELY and unmount Vixsrc
  // after 120ms (cancelled if a scrub/seek arrives right after).
  useEffect(() => {
    if (prevUserPauseTickRef.current === userPauseTick) return;
    prevUserPauseTickRef.current = userPauseTick;
    if (!autoFollowRef.current) return;
    clearReleaseTimer();
    vixResumedExplicitlyRef.current = false;
    phaseRef.current = "paused";
    setPhase("paused");
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      stopVixsrcForPause();
    }, 120);
  }, [userPauseTick, clearReleaseTimer, stopVixsrcForPause]);

  // User genuinely resumed BingeAPI -> reload Vixsrc 2s early & hold BingeAPI until Vixsrc crosses it
  useEffect(() => {
    if (prevUserPlayTickRef.current === userPlayTick) return;
    prevUserPlayTickRef.current = userPlayTick;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrcAndWait(true);
    }, 250);
  }, [userPlayTick, reloadVixsrcAndWait]);

  // User genuinely scrubbed/seeked BingeAPI -> reload Vixsrc 2s before new position & hold for exact lock
  useEffect(() => {
    if (prevUserSeekTickRef.current === userSeekTick) return;
    prevUserSeekTickRef.current = userSeekTick;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrcAndWait(bingeClockRef.current.isPlaying || phaseRef.current === "synced");
    }, 450);
  }, [userSeekTick, reloadVixsrcAndWait]);

  // Instant offset adjustment: aligns BingeAPI via pause-hold or overshoot-hold (ZERO Vixsrc reload!)
  useEffect(() => {
    if (prevOffsetRef.current === offsetSeconds) return;
    prevOffsetRef.current = offsetSeconds;
    if (latestVixClockRef.current === null) return;
    if (offsetTimerRef.current) clearTimeout(offsetTimerRef.current);
    offsetTimerRef.current = setTimeout(() => {
      offsetTimerRef.current = null;
      const nowMs = Date.now();
      const liveVix = getLiveVixTime(nowMs);
      if (liveVix === null) return;
      const liveBinge = getLiveBingeTime(nowMs);
      alignBingeToLiveVix(liveVix, liveBinge, nowMs, true);
    }, 200);
  }, [offsetSeconds, alignBingeToLiveVix, getLiveBingeTime, getLiveVixTime]);

  useEffect(() => {
    return () => {
      clearReleaseTimer();
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (offsetTimerRef.current) clearTimeout(offsetTimerRef.current);
    };
  }, [clearReleaseTimer]);

  const commitOffsetInput = () => {
    const parsed = Number.parseFloat(offsetDraft.replace(",", "."));
    if (Number.isFinite(parsed)) {
      const clamped = Math.min(120, Math.max(-120, Math.round(parsed * 10) / 10));
      onOffsetChange(clamped);
    } else {
      setOffsetDraft(offsetSeconds.toFixed(1));
    }
  };

  const nudgeOffset = (delta: number) => {
    const next = Math.min(120, Math.max(-120, Math.round((offsetSeconds + delta) * 10) / 10));
    onOffsetChange(next);
  };

  const displayBingeTime = bingeClock.time;
  const expectedBinge = vixTime !== null ? Math.max(0, vixTime - offsetSeconds) : null;
  const driftSeconds = expectedBinge !== null ? displayBingeTime - expectedBinge : null;

  return (
    <div className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-3.5 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <FlaskConical className="mt-0.5 size-4 shrink-0 text-amber-400" />
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">{t("expAudio_title")}</span>
              <span className="rounded-full border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-400">
                {t("expAudio_badge")}
              </span>
              {phase === "waiting" || phase === "holding" ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400">
                  <Loader2 className="size-3 animate-spin" />
                  {phase === "holding" ? t("expAudio_lockingSync") : t("expAudio_waitingVixsrc")}
                </span>
              ) : vixTime !== null ? (
                <span
                  className={`font-mono text-[11px] font-medium ${
                    driftSeconds !== null && Math.abs(driftSeconds) > 0.8
                      ? "text-amber-400"
                      : "text-emerald-400"
                  }`}
                >
                  Binge {formatPlaybackTime(displayBingeTime)} · Vix {formatPlaybackTime(vixTime)}
                  {driftSeconds !== null
                    ? ` (${driftSeconds >= 0 ? "+" : ""}${driftSeconds.toFixed(1)}s)`
                    : ""}
                </span>
              ) : null}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t("expAudio_warning")}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {phase === "waiting" || phase === "holding" ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={releaseBingeNow}
              className="h-7 gap-1 px-2 text-xs"
            >
              <Play className="size-3 fill-current" />
              {t("expAudio_startBingeNow")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setMiniVisible((prev) => !prev)}
            className="h-7 gap-1 px-2 text-xs"
          >
            {miniVisible ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
            {miniVisible ? t("expAudio_hideMini") : t("expAudio_showMini")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              const nowMs = Date.now();
              const liveVix = getLiveVixTime(nowMs);
              if (liveVix !== null && phaseRef.current === "synced") {
                alignBingeToLiveVix(liveVix, getLiveBingeTime(nowMs), nowMs, true);
              } else {
                reloadVixsrcAndWait(true);
              }
            }}
            className="h-7 gap-1 px-2 text-xs"
          >
            <RefreshCw className="size-3" />
            {t("expAudio_syncNow")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onDisable}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
            {t("expAudio_disable")}
          </Button>
        </div>
      </div>

      {!iframeSrc ? (
        phase === "paused" ? (
          <div className="border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
            {t("expAudio_pausedHint")}
          </div>
        ) : (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span>{t("expAudio_fetchError")}</span>
          </div>
        )
      ) : (
        <div
          className={
            miniVisible
              ? "flex flex-col gap-3 border-t border-border/60 pt-3 sm:flex-row sm:items-start"
              : "pointer-events-none fixed -left-[9999px] top-0 h-[180px] w-[320px] opacity-0"
          }
          aria-hidden={!miniVisible}
        >
          {/* Compact Vixsrc iframe stays mounted even when hidden so audio continues uninterrupted */}
          <div className="aspect-video w-full shrink-0 overflow-hidden rounded-lg border border-border bg-black sm:w-64">
            <iframe
              key={iframeKey}
              src={iframeSrc}
              title="Vixsrc Italian audio mini-player"
              className="size-full"
              allow="autoplay; encrypted-media"
              referrerPolicy="origin"
            />
          </div>

          {miniVisible ? (
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t("expAudio_miniHint")}
            </p>
          ) : null}
        </div>
      )}

      <div className="grid gap-3 border-t border-border/60 pt-3 md:grid-cols-3">
        {/* Instant offset controls (pause-hold / overshoot-hold on BingeAPI — ZERO Vixsrc reload!) */}
        <div className="space-y-1.5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{t("expAudio_offsetLabel")}</span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(-1)}
                className="h-6 px-1.5 text-[11px]"
              >
                -1s
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(-0.2)}
                className="h-6 px-1.5 text-[11px]"
              >
                -0.2s
              </Button>
              <Input
                type="text"
                value={offsetDraft}
                onChange={(ev) => setOffsetDraft(ev.target.value)}
                onBlur={commitOffsetInput}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter") commitOffsetInput();
                }}
                aria-label={t("expAudio_offsetLabel")}
                className="h-6 w-16 px-1.5 text-center font-mono text-[11px]"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(0.2)}
                className="h-6 px-1.5 text-[11px]"
              >
                +0.2s
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(1)}
                className="h-6 px-1.5 text-[11px]"
              >
                +1s
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onOffsetChange(0)}
                className="h-6 px-1.5 text-[11px] text-muted-foreground"
                title={t("expAudio_resetOffset")}
              >
                <RotateCcw className="size-3" />
              </Button>
            </div>
          </div>
          <input
            type="range"
            min={-15}
            max={15}
            step={0.2}
            value={Math.min(15, Math.max(-15, offsetSeconds))}
            onChange={(ev) => onOffsetChange(Number.parseFloat(ev.target.value))}
            className="h-1.5 w-full cursor-pointer accent-amber-400"
          />
        </div>

        {/* Auto-follow toggle */}
        <div className="flex flex-col justify-center gap-1.5">
          <button
            type="button"
            onClick={() => onAutoFollowChange(!autoFollow)}
            className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-[11px] font-medium transition-colors ${
              autoFollow
                ? "border-amber-500/60 bg-amber-500/15 text-foreground"
                : "border-border bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            <span>{t("expAudio_autoFollow")}</span>
            <span className={autoFollow ? "text-amber-400" : "text-muted-foreground"}>
              {autoFollow ? "ON" : "OFF"}
            </span>
          </button>
          <p className="text-[10px] text-muted-foreground">{t("expAudio_autoFollowHint")}</p>
        </div>
      </div>
    </div>
  );
}
