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
  /** Wall-clock ms of the last REAL postMessage telemetry received from BingeAPI (never faked). */
  telemetryAt: number;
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
  isIos?: boolean | undefined;
  onOffsetChange: (offset: number) => void;
  onAutoFollowChange: (value: boolean) => void;
  onSyncBingePause: () => void;
  onSyncBingePlay: () => void;
  onSyncBingeLiveSeek: (targetSeconds: number) => void;
  onRequestMuteBinge: () => void;
  onDisable: () => void;
}

type SyncPhase = "waiting" | "holding" | "settling" | "synced" | "paused" | "manual";

interface ParsedVixEvent {
  eventName: string;
  seconds: number | null;
  oldState: string;
}

/** Empirically calibrated default offset (seconds) between Vixsrc audio and BingeAPI video. */
export const DEFAULT_EXP_AUDIO_OFFSET = 0.5;

/** Typical latency between sending `play` via postMessage and BingeAPI rendering the next frame. */
const BINGE_WAKEUP_LEAD_SEC = 0.16;
/** Slightly higher wakeup lead on iOS WebKit when unpausing muted BingeAPI. */
const IOS_BINGE_WAKEUP_LEAD_SEC = 0.25;
/** How far ahead to live-seek BingeAPI when behind Vixsrc so we can read its real keyframe and pause-hold. */
const LIVE_OVERSHOOT_LEAD_SEC = 2.6;
/** Larger overshoot on iOS mobile networks/HLS to absorb keyframe snap + segment buffer time. */
const IOS_LIVE_OVERSHOOT_LEAD_SEC = 3.5;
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

function formatPreciseTime(sec: number): string {
  const safe = Number.isFinite(sec) && sec >= 0 ? sec : 0;
  const base = formatPlaybackTime(Math.floor(safe));
  const tenths = Math.floor((safe - Math.floor(safe)) * 10);
  return `${base}.${tenths}`;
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
  isIos = false,
  onOffsetChange,
  onAutoFollowChange,
  onSyncBingePause,
  onSyncBingePlay,
  onSyncBingeLiveSeek,
  onRequestMuteBinge,
  onDisable,
}: ExperimentalAudioOverlayProps) {
  const { t } = useTranslation();

  const [miniVisible, setMiniVisible] = useState(true);
  const [iframeKey, setIframeKey] = useState(0);
  const [offsetDraft, setOffsetDraft] = useState(offsetSeconds.toFixed(1));
  const [vixTime, setVixTime] = useState<number | null>(null);
  const [measuredDrift, setMeasuredDrift] = useState<number | null>(null);
  const [phase, setPhase] = useState<SyncPhase>(() => (isIos ? "manual" : "paused"));
  const [waitingSlow, setWaitingSlow] = useState(false);
  const [iosTargetStart, setIosTargetStart] = useState<number | null>(null);

  const vixIframeRef = useRef<HTMLIFrameElement>(null);
  const isIosRef = useRef(isIos);
  isIosRef.current = isIos;
  const iosPendingLockRef = useRef(false);
  const iosBingeSeekedRef = useRef(false);
  const bingeClockRef = useRef<BingeClockSnapshot>(bingeClock);
  const latestOffsetRef = useRef(offsetSeconds);
  const latestVixClockRef = useRef<{ time: number; updatedAt: number } | null>(null);
  const autoFollowRef = useRef(isIos ? false : autoFollow);
  const phaseRef = useRef<SyncPhase>(isIos ? "manual" : "paused");
  const holdBingeTimeRef = useRef<number>(bingeClock.time);
  const iframeMountedAtRef = useRef(Date.now());
  const expectedStartAtRef = useRef(0);
  const settleStartedAtRef = useRef(0);
  const settleAttemptsRef = useRef(0);
  const syncedSinceRef = useRef(0);
  const lastCorrectionAtRef = useRef(0);
  const driftStreakRef = useRef<{ dir: number; count: number }>({ dir: 0, count: 0 });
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
  autoFollowRef.current = isIos ? false : autoFollow;
  phaseRef.current = phase;

  const clearReleaseTimer = useCallback(() => {
    if (releaseTimerRef.current) {
      clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
  }, []);

  /** Estimate BingeAPI's current live time by extrapolating from its last REAL telemetry packet. */
  const getLiveBingeTime = useCallback((nowMs: number): number => {
    const snap = bingeClockRef.current;
    if (!snap.isPlaying || snap.telemetryAt <= 0) return snap.time;
    const ageSec = Math.min(3, Math.max(0, (nowMs - snap.telemetryAt) / 1000));
    return snap.time + ageSec;
  }, []);

  /** Estimate Vixsrc's current live time from its last advancing tick. */
  const getLiveVixTime = useCallback((nowMs: number): number | null => {
    const snap = latestVixClockRef.current;
    if (!snap) return null;
    const ageSec = Math.min(3, Math.max(0, (nowMs - snap.updatedAt) / 1000));
    return snap.time + ageSec;
  }, []);

  // Track BingeAPI's real paused position while waiting for Vixsrc
  useEffect(() => {
    if (phaseRef.current !== "waiting" && phaseRef.current !== "holding") return;
    if (bingeClock.isPlaying) return;
    if (bingeClock.telemetryAt > 0 && Math.abs(bingeClock.time - holdBingeTimeRef.current) <= 8) {
      holdBingeTimeRef.current = bingeClock.time;
    }
  }, [bingeClock.time, bingeClock.telemetryAt, bingeClock.isPlaying]);

  const [iframeSrc, setIframeSrc] = useState<string | null>(() => {
    const pausedBinge = Math.max(0, bingeClock.time);
    holdBingeTimeRef.current = pausedBinge;
    // Stay completely paused on selection until the user presses Play.
    // On desktop/Android we leave Vixsrc unmounted until Play; on iOS we preload Vixsrc paused
    // (autoplay=false) so the user sees its Play button ready right away.
    if (!isIos) {
      return null;
    }
    const rawStart = pausedBinge + offsetSeconds;
    const initialStart = Math.max(1, Math.floor(rawStart));
    expectedStartAtRef.current = initialStart;
    return buildEmbedUrl(player, {
      tmdbId,
      type,
      season,
      episode,
      startAt: initialStart,
      autoplay: false,
      lang: "it",
      provider: "vixsrc",
    });
  });
  const iframeSrcRef = useRef<string | null>(iframeSrc);
  iframeSrcRef.current = iframeSrc;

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

  // Always mute & pause BingeAPI on mount so nothing auto-starts until the user presses Play.
  useEffect(() => {
    onRequestMuteBinge();
    onSyncBingePause();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Enter calm synced mode (or return to manual mode on iOS) once error is within ±0.35s. */
  const markFullySynced = useCallback((nowMs: number) => {
    const nextPhase: SyncPhase = isIosRef.current ? "manual" : "synced";
    setPhase(nextPhase);
    phaseRef.current = nextPhase;
    syncedSinceRef.current = nowMs;
    lastCorrectionAtRef.current = nowMs;
    driftStreakRef.current = { dir: 0, count: 0 };
  }, []);

  /**
   * Unpause BingeAPI from hold and enter a brief `settling` phase that reads REAL post-release
   * telemetry from both players and auto-corrects any residual wakeup/keyframe offset!
   */
  const releaseBingeToSettle = useCallback(
    (skipSettling = false) => {
      clearReleaseTimer();
      const nowMs = Date.now();
      onSyncBingePlay();
      if (skipSettling) {
        markFullySynced(nowMs);
      } else {
        setPhase("settling");
        phaseRef.current = "settling";
        settleStartedAtRef.current = nowMs;
      }
    },
    [clearReleaseTimer, markFullySynced, onSyncBingePlay],
  );

  /**
   * Align a RUNNING BingeAPI to Vixsrc's live clock WITHOUT reloading Vixsrc:
   * - If BingeAPI is AHEAD (`diff > 0.30s`): pure zero-seek `pause-hold` for `diff - wakeupLead`
   *   (no keyframe snap, no rebuffer, sub-150ms precision!).
   * - If BingeAPI is BEHIND (`diff < -0.30s`): send a LIVE `seek(expected + 2.6s)` while playing,
   *   then re-enter `settling` so we read the ACTUAL keyframe BingeAPI landed on and finish with
   *   one exact zero-seek pause-hold!
   */
  const alignLiveBinge = useCallback(
    (vixSec: number, bingeSec: number, nowMs: number, force = false) => {
      const expectedBinge = Math.max(0, vixSec - latestOffsetRef.current);
      const diff = bingeSec - expectedBinge; // >0 = BingeAPI AHEAD, <0 = BingeAPI BEHIND
      setMeasuredDrift(diff);

      if (!force && Math.abs(diff) <= 0.32) {
        markFullySynced(nowMs);
        return;
      }

      clearReleaseTimer();
      driftStreakRef.current = { dir: 0, count: 0 };
      lastCorrectionAtRef.current = nowMs;

      const wakeupLead = isIosRef.current ? IOS_BINGE_WAKEUP_LEAD_SEC : BINGE_WAKEUP_LEAD_SEC;
      const overshootLead = isIosRef.current
        ? IOS_LIVE_OVERSHOOT_LEAD_SEC
        : LIVE_OVERSHOOT_LEAD_SEC;

      if (diff > 0.2 && diff <= 10.0) {
        // BingeAPI is AHEAD -> pure zero-seek pause-hold!
        holdBingeTimeRef.current = bingeSec;
        setPhase("holding");
        phaseRef.current = "holding";
        onSyncBingePause();
        const delayMs = Math.max(0, Math.round((diff - wakeupLead) * 1000));
        if (delayMs <= 40) {
          releaseBingeToSettle();
        } else {
          releaseTimerRef.current = setTimeout(() => {
            releaseTimerRef.current = null;
            if (phaseRef.current === "holding") {
              releaseBingeToSettle();
            }
          }, delayMs);
        }
      } else {
        // BingeAPI is BEHIND (or >10s off): seek while PLAYING ahead of Vixsrc,
        // then stay in `settling` so we read BingeAPI's REAL post-seek keyframe and pause-hold cleanly!
        const liveOvershootTarget = Math.max(0, expectedBinge + overshootLead);
        setPhase("settling");
        phaseRef.current = "settling";
        settleStartedAtRef.current = nowMs;
        onSyncBingeLiveSeek(liveOvershootTarget);
      }
    },
    [
      clearReleaseTimer,
      markFullySynced,
      onSyncBingeLiveSeek,
      onSyncBingePause,
      releaseBingeToSettle,
    ],
  );

  /**
   * While BingeAPI is paused waiting for Vixsrc to start:
   * - If Vixsrc is behind BingeAPI's paused frame (normal case thanks to 2s preload): arm exact timer.
   * - If Vixsrc is already at or past BingeAPI's paused frame: release BingeAPI immediately and let
   *   `settling` measure the true live error and live-seek + pause-hold cleanly!
   */
  const handleWaitingVixTick = useCallback(
    (vixSec: number) => {
      const wakeupLead = isIosRef.current ? IOS_BINGE_WAKEUP_LEAD_SEC : BINGE_WAKEUP_LEAD_SEC;
      const targetBingeForVix = Math.max(0, vixSec - latestOffsetRef.current);
      const remainingSec = holdBingeTimeRef.current - targetBingeForVix;

      if (remainingSec <= wakeupLead) {
        // Vixsrc reached (or passed) BingeAPI's paused position -> unpause & let settling lock!
        releaseBingeToSettle();
        return;
      }

      if (remainingSec > 10) {
        // Very far apart -> unpause & let settling live-seek smoothly
        releaseBingeToSettle();
        return;
      }

      // Vixsrc is approaching BingeAPI's paused frame -> arm/refine exact zero-seek release timer
      setPhase("holding");
      phaseRef.current = "holding";
      clearReleaseTimer();
      const delayMs = Math.max(0, Math.round((remainingSec - wakeupLead) * 1000));
      if (delayMs <= 40) {
        releaseBingeToSettle();
      } else {
        releaseTimerRef.current = setTimeout(() => {
          releaseTimerRef.current = null;
          if (phaseRef.current === "holding" || phaseRef.current === "waiting") {
            releaseBingeToSettle();
          }
        }, delayMs);
      }
    },
    [clearReleaseTimer, releaseBingeToSettle],
  );

  const stopVixsrcForPause = useCallback(() => {
    clearReleaseTimer();
    vixResumedExplicitlyRef.current = false;
    prevVixTimeRef.current = null;
    latestVixClockRef.current = null;
    driftStreakRef.current = { dir: 0, count: 0 };
    settleAttemptsRef.current = 0;
    setVixTime(null);
    setMeasuredDrift(null);
    setPhase("paused");
    phaseRef.current = "paused";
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
      settleAttemptsRef.current = 0;
      driftStreakRef.current = { dir: 0, count: 0 };

      const rawStart = currentBinge + latestOffsetRef.current;
      const targetStart =
        currentBinge >= 3
          ? Math.max(1, Math.floor(rawStart) - VIXSRC_PRELOAD_LEAD_SEC)
          : Math.max(1, Math.floor(rawStart));

      expectedStartAtRef.current = targetStart;
      iframeMountedAtRef.current = nowMs;
      prevVixTimeRef.current = null;
      latestVixClockRef.current = null;
      setVixTime(null);
      setMeasuredDrift(null);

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

  /** iOS manual mode: preload Vixsrc 2s before BingeAPI's current timestamp + offset,
   * hold BingeAPI paused hot in RAM, and unpause without seeking on the exact tick Vixsrc catches up. */
  const resyncVixsrcToBingeIos = useCallback(() => {
    clearReleaseTimer();
    const nowMs = Date.now();
    const currentBinge = Math.max(0, getLiveBingeTime(nowMs));
    holdBingeTimeRef.current = currentBinge;
    settleAttemptsRef.current = 0;

    const rawStart = currentBinge + latestOffsetRef.current;
    const targetStart =
      currentBinge >= 3
        ? Math.max(1, Math.floor(rawStart) - VIXSRC_PRELOAD_LEAD_SEC)
        : Math.max(1, Math.floor(rawStart));
    expectedStartAtRef.current = targetStart;
    iframeMountedAtRef.current = nowMs;
    prevVixTimeRef.current = null;
    latestVixClockRef.current = null;
    iosPendingLockRef.current = true;
    setIosTargetStart(targetStart);
    setVixTime(null);
    setMeasuredDrift(null);

    const url = buildEmbedUrl(player, {
      tmdbId,
      type,
      season,
      episode,
      startAt: targetStart,
      autoplay: false,
      lang: "it",
      provider: "vixsrc",
    });
    setIframeSrc(url);
    setIframeKey((k) => k + 1);
    setPhase("manual");
    phaseRef.current = "manual";
    onRequestMuteBinge();
    onSyncBingePause();
  }, [
    clearReleaseTimer,
    getLiveBingeTime,
    player,
    tmdbId,
    type,
    season,
    episode,
    onRequestMuteBinge,
    onSyncBingePause,
  ]);

  /** Smart single-button iOS resync:
   * - If the user scrubbed BingeAPI (or Vixsrc isn't playing near BingeAPI's spot, >10s apart),
   *   reload Vixsrc 2s before BingeAPI's position so we can zero-seek lock when Vixsrc plays.
   * - Otherwise (both players are already near the same spot), run our precision pause-hold /
   *   overshoot + settling alignment on BingeAPI without reloading Vixsrc. */
  const handleIosSmartResync = useCallback(() => {
    const nowMs = Date.now();
    const liveVix = getLiveVixTime(nowMs);
    const liveBinge = Math.max(0, getLiveBingeTime(nowMs));
    const expectedBinge = liveVix !== null ? Math.max(0, liveVix - latestOffsetRef.current) : null;
    const farApart = expectedBinge === null || Math.abs(liveBinge - expectedBinge) > 10;

    if (iosBingeSeekedRef.current || farApart || liveVix === null) {
      iosBingeSeekedRef.current = false;
      resyncVixsrcToBingeIos();
      return;
    }

    onRequestMuteBinge();
    settleAttemptsRef.current = 0;
    alignLiveBinge(liveVix, liveBinge, nowMs, true);
  }, [
    alignLiveBinge,
    getLiveBingeTime,
    getLiveVixTime,
    onRequestMuteBinge,
    resyncVixsrcToBingeIos,
  ]);

  // Reset mini-iframe cleanly if title/episode changes while overlay stays open
  const prevMediaKeyRef = useRef(`${tmdbId}:${type}:${season ?? 0}:${episode ?? 0}`);
  useEffect(() => {
    const key = `${tmdbId}:${type}:${season ?? 0}:${episode ?? 0}`;
    if (prevMediaKeyRef.current === key) return;
    prevMediaKeyRef.current = key;
    if (isIosRef.current) {
      clearReleaseTimer();
      prevVixTimeRef.current = null;
      latestVixClockRef.current = null;
      iosPendingLockRef.current = false;
      iosBingeSeekedRef.current = false;
      setIosTargetStart(null);
      setVixTime(null);
      setMeasuredDrift(null);
      setPhase("manual");
      phaseRef.current = "manual";
      const url = buildEmbedUrl(player, {
        tmdbId,
        type,
        season,
        episode,
        startAt: 1,
        autoplay: false,
        lang: "it",
        provider: "vixsrc",
      });
      setIframeSrc(url);
      setIframeKey((k) => k + 1);
      onRequestMuteBinge();
      return;
    }
    reloadVixsrcAndWait(true);
  }, [
    tmdbId,
    type,
    season,
    episode,
    player,
    clearReleaseTimer,
    onRequestMuteBinge,
    reloadVixsrcAndWait,
  ]);

  // If Vixsrc doesn't auto-start within 4.5s (e.g. browser autoplay policy blocked unmuted iframe),
  // automatically reveal the mini-player and prompt the user to tap Play directly inside Vixsrc.
  useEffect(() => {
    if (phase !== "waiting" || !iframeSrc) {
      setWaitingSlow(false);
      return;
    }
    setWaitingSlow(false);
    const timer = setTimeout(() => {
      setWaitingSlow(true);
      setMiniVisible(true);
    }, 4500);
    return () => clearTimeout(timer);
  }, [phase, iframeSrc, iframeKey]);

  // Vixsrc is the clock master.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const expectedOrigin = activeVixOriginRef.current;
      const isFromVixIframe = Boolean(
        vixIframeRef.current?.contentWindow && event.source === vixIframeRef.current.contentWindow,
      );
      const isMatchingOrigin = Boolean(expectedOrigin && event.origin === expectedOrigin);
      if (!isFromVixIframe && !isMatchingOrigin) return;
      const parsed = parseVixMessage(event.data);
      if (!parsed) return;

      const { eventName, seconds, oldState } = parsed;
      const nowMs = Date.now();
      const sinceMount = nowMs - iframeMountedAtRef.current;

      // Manual mode (iOS): keep live clock & drift readout updated; if user just tapped
      // "Sync Vixsrc here", auto-resume & align muted BingeAPI as soon as Vixsrc advances.
      if (phaseRef.current === "manual") {
        if (
          iosPendingLockRef.current &&
          expectedStartAtRef.current > 3 &&
          seconds !== null &&
          seconds < 2 &&
          sinceMount < 8000
        ) {
          return;
        }
        const prevVix = prevVixTimeRef.current;
        const isAdvancing =
          seconds !== null && prevVix !== null && seconds > prevVix && seconds - prevVix < 3.5;
        if (seconds !== null) {
          prevVixTimeRef.current = seconds;
          latestVixClockRef.current = { time: seconds, updatedAt: nowMs };
          setVixTime(seconds);
        }
        if (iosPendingLockRef.current && isAdvancing && seconds !== null) {
          iosPendingLockRef.current = false;
          setIosTargetStart(null);
          settleAttemptsRef.current = 0;
          handleWaitingVixTick(seconds);
          return;
        }
        if (isAdvancing && seconds !== null) {
          const snap = bingeClockRef.current;
          if (snap.telemetryAt > 0 && nowMs - snap.telemetryAt <= 4000) {
            const liveBinge = getLiveBingeTime(nowMs);
            const expectedBinge = Math.max(0, seconds - latestOffsetRef.current);
            setMeasuredDrift(liveBinge - expectedBinge);
          }
        }
        return;
      }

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
        if (
          phaseRef.current === "synced" ||
          phaseRef.current === "holding" ||
          phaseRef.current === "settling"
        ) {
          clearReleaseTimer();
          const pausedPhase: SyncPhase = isIosRef.current ? "manual" : "paused";
          setPhase(pausedPhase);
          phaseRef.current = pausedPhase;
          if (!isIosRef.current) {
            onSyncBingePause();
          }
        }
        return;
      }

      if (eventName === "ended" || eventName === "complete") {
        vixResumedExplicitlyRef.current = false;
        clearReleaseTimer();
        const endedPhase: SyncPhase = isIosRef.current ? "manual" : "paused";
        setPhase(endedPhase);
        phaseRef.current = endedPhase;
        if (!isIosRef.current) {
          onSyncBingePause();
        }
        return;
      }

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

      // 1. Waiting / Holding: wait for Vixsrc to genuinely advance before releasing BingeAPI
      if (phaseRef.current === "waiting" || phaseRef.current === "holding") {
        if (isAdvancing && seconds !== null) {
          handleWaitingVixTick(seconds);
        }
        return;
      }

      // 2. Explicitly resumed inside Vixsrc mini-player after pause
      if (
        phaseRef.current === "paused" &&
        vixResumedExplicitlyRef.current &&
        isAdvancing &&
        seconds !== null
      ) {
        vixResumedExplicitlyRef.current = false;
        settleAttemptsRef.current = 0;
        holdBingeTimeRef.current = getLiveBingeTime(nowMs);
        handleWaitingVixTick(seconds);
        return;
      }

      // 3. Post-startup settling: wait for fresh REAL telemetry from BingeAPI (after release/seek),
      // measure exact residual error, and converge to within ±0.35s before entering calm mode!
      if (phaseRef.current === "settling" && isAdvancing && seconds !== null) {
        const settleElapsed = nowMs - settleStartedAtRef.current;
        // Wait at least 600ms after release/seek so BingeAPI emits a fresh post-action timeupdate
        if (settleElapsed < 600) return;

        const snap = bingeClockRef.current;
        const hasFreshBinge = snap.isPlaying && snap.telemetryAt > settleStartedAtRef.current + 350;

        if (!hasFreshBinge) {
          // Safety timeout: if BingeAPI doesn't report fresh telemetry within 5s (6.5s on iOS), exit settling
          if (settleElapsed > (isIosRef.current ? 6500 : 5000)) {
            markFullySynced(nowMs);
          }
          return;
        }

        const liveBinge = getLiveBingeTime(nowMs);
        const expectedBinge = Math.max(0, seconds - latestOffsetRef.current);
        const err = liveBinge - expectedBinge;
        setMeasuredDrift(err);

        if (Math.abs(err) <= 0.35 || settleAttemptsRef.current >= 3) {
          markFullySynced(nowMs);
          return;
        }

        settleAttemptsRef.current += 1;
        alignLiveBinge(seconds, liveBinge, nowMs, true);
        return;
      }

      // 4. Calm synced mode: update live drift readout, ONLY intervene for real buffering stalls
      // (>2.5s across 3 consecutive ticks, 15s cooldown) so normal playback never flashes icons!
      if (phaseRef.current === "synced" && isAdvancing && seconds !== null) {
        const snap = bingeClockRef.current;
        if (snap.isPlaying && snap.telemetryAt > 0 && nowMs - snap.telemetryAt <= 2500) {
          const liveBinge = getLiveBingeTime(nowMs);
          const expectedBinge = Math.max(0, seconds - latestOffsetRef.current);
          const diff = liveBinge - expectedBinge;
          setMeasuredDrift(diff);

          if (
            autoFollowRef.current &&
            nowMs - syncedSinceRef.current >= 5000 &&
            nowMs - lastCorrectionAtRef.current >= 15_000
          ) {
            if (Math.abs(diff) > 2.5) {
              const dir = diff > 0 ? 1 : -1;
              if (driftStreakRef.current.dir === dir) {
                driftStreakRef.current.count += 1;
              } else {
                driftStreakRef.current = { dir, count: 1 };
              }
              if (driftStreakRef.current.count >= 3) {
                settleAttemptsRef.current = 0;
                alignLiveBinge(seconds, liveBinge, nowMs, true);
              }
            } else {
              driftStreakRef.current = { dir: 0, count: 0 };
            }
          }
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    alignLiveBinge,
    clearReleaseTimer,
    getLiveBingeTime,
    handleWaitingVixTick,
    markFullySynced,
    onSyncBingePause,
  ]);

  // User genuinely paused BingeAPI -> lock into paused state IMMEDIATELY and unmount Vixsrc after 120ms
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
    if (isIosRef.current) return;
    const isInitialStandby = phaseRef.current === "paused" && iframeSrcRef.current === null;
    if (!autoFollowRef.current && !isInitialStandby) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrcAndWait(true);
    }, 250);
  }, [userPlayTick, reloadVixsrcAndWait]);

  // User genuinely scrubbed/seeked BingeAPI
  useEffect(() => {
    if (prevUserSeekTickRef.current === userSeekTick) return;
    prevUserSeekTickRef.current = userSeekTick;
    if (isIosRef.current) {
      iosBingeSeekedRef.current = true;
      return;
    }
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrcAndWait(
        bingeClockRef.current.isPlaying ||
          phaseRef.current === "synced" ||
          phaseRef.current === "settling",
      );
    }, 450);
  }, [userSeekTick, reloadVixsrcAndWait]);

  // Instant offset adjustment: aligns BingeAPI via pause-hold or overshoot + settling (ZERO Vixsrc reload!)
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
      settleAttemptsRef.current = 0;
      alignLiveBinge(liveVix, getLiveBingeTime(nowMs), nowMs, true);
    }, 200);
  }, [offsetSeconds, alignLiveBinge, getLiveBingeTime, getLiveVixTime]);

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

  const isAligning = phase === "waiting" || phase === "holding" || phase === "settling";
  const effectiveMiniVisible = isIos ? true : miniVisible;

  return (
    <div className="min-w-0 space-y-2.5 overflow-hidden rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 text-xs sm:space-y-3 sm:p-3.5">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <FlaskConical className="mt-0.5 size-4 shrink-0 text-amber-400" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-semibold text-foreground">{t("expAudio_title")}</span>
              <span className="rounded-full border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-400">
                {isIos ? t("expAudio_iosBadge") : t("expAudio_badge")}
              </span>
              {isIos && iosTargetStart !== null ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400">
                  <Play className="size-3 fill-current" />
                  {t("expAudio_iosTapVixsrcAt", { time: formatPlaybackTime(iosTargetStart) })}
                </span>
              ) : null}
              {isAligning ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400">
                  <Loader2 className="size-3 animate-spin" />
                  {phase === "waiting" ? t("expAudio_waitingVixsrc") : t("expAudio_lockingSync")}
                </span>
              ) : null}
              {vixTime !== null ? (
                <span
                  className={`break-words font-mono text-[11px] font-medium ${
                    measuredDrift !== null && Math.abs(measuredDrift) > 0.6
                      ? "text-amber-400"
                      : "text-emerald-400"
                  }`}
                >
                  Binge {formatPreciseTime(bingeClock.time)} · Vix {formatPreciseTime(vixTime)}
                  {measuredDrift !== null
                    ? ` (Δ ${measuredDrift >= 0 ? "+" : ""}${measuredDrift.toFixed(1)}s)`
                    : ""}
                </span>
              ) : null}
            </div>
            <p className="text-[11px] leading-snug text-muted-foreground sm:leading-relaxed">
              {isIos ? t("expAudio_iosManualBanner") : t("expAudio_warning")}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
          {!isIos && (phase === "waiting" || phase === "holding") ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => releaseBingeToSettle(true)}
              className="h-8 gap-1 px-2.5 text-xs sm:h-7 sm:px-2"
            >
              <Play className="size-3 fill-current" />
              {t("expAudio_startBingeNow")}
            </Button>
          ) : null}
          {!isIos ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setMiniVisible((prev) => !prev)}
              className="h-8 gap-1 px-2.5 text-xs sm:h-7 sm:px-2"
            >
              {miniVisible ? <EyeOff className="size-3" /> : <Eye className="size-3" />}
              {miniVisible ? t("expAudio_hideMini") : t("expAudio_showMini")}
            </Button>
          ) : null}
          {isIos ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={handleIosSmartResync}
              className="h-8 gap-1 px-2.5 text-xs sm:h-7 sm:px-2"
            >
              <RefreshCw className="size-3" />
              {t("expAudio_iosSyncVixsrc")}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                const nowMs = Date.now();
                const liveVix = getLiveVixTime(nowMs);
                if (
                  liveVix !== null &&
                  (phaseRef.current === "synced" || phaseRef.current === "settling")
                ) {
                  settleAttemptsRef.current = 0;
                  alignLiveBinge(liveVix, getLiveBingeTime(nowMs), nowMs, true);
                } else {
                  reloadVixsrcAndWait(true);
                }
              }}
              className="h-8 gap-1 px-2.5 text-xs sm:h-7 sm:px-2"
            >
              <RefreshCw className="size-3" />
              {t("expAudio_syncNow")}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onDisable}
            className="h-8 gap-1 px-2.5 text-xs text-muted-foreground hover:text-foreground sm:h-7 sm:px-2"
          >
            <X className="size-3.5" />
            {t("expAudio_disable")}
          </Button>
        </div>
      </div>

      {!isIos && phase === "waiting" && waitingSlow && iframeSrc ? (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/50 bg-amber-500/15 px-3 py-2 text-[11px] text-amber-200">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-400" />
          <span>{t("expAudio_tapToStartHint")}</span>
        </div>
      ) : null}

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
            effectiveMiniVisible
              ? "flex flex-col items-start gap-2.5 border-t border-border/60 pt-2.5 sm:flex-row sm:gap-3 sm:pt-3"
              : "pointer-events-none fixed left-0 top-0 size-px overflow-hidden opacity-0"
          }
          aria-hidden={!effectiveMiniVisible}
        >
          <div className="aspect-video w-48 max-w-full shrink-0 overflow-hidden rounded-lg border border-border bg-black sm:w-60">
            <iframe
              key={iframeKey}
              ref={vixIframeRef}
              src={iframeSrc}
              title="Vixsrc Italian audio mini-player"
              className="size-full"
              allow="autoplay; encrypted-media"
              referrerPolicy="origin"
            />
          </div>

          {effectiveMiniVisible ? (
            <p className="min-w-0 text-[11px] leading-snug text-muted-foreground sm:leading-relaxed">
              {t("expAudio_miniHint")}
            </p>
          ) : null}
        </div>
      )}

      <div className="grid gap-3 border-t border-border/60 pt-2.5 sm:pt-3 md:grid-cols-3">
        <div
          className={`min-w-0 space-y-2 sm:space-y-1.5 ${isIos ? "md:col-span-3" : "md:col-span-2"}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{t("expAudio_offsetLabel")}</span>
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(-1)}
                className="h-7 px-2 text-xs sm:h-6 sm:px-1.5 sm:text-[11px]"
              >
                -1s
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(-0.2)}
                className="h-7 px-2 text-xs sm:h-6 sm:px-1.5 sm:text-[11px]"
              >
                -0.2s
              </Button>
              <Input
                type="text"
                inputMode="decimal"
                value={offsetDraft}
                onChange={(ev) => setOffsetDraft(ev.target.value)}
                onBlur={commitOffsetInput}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter") commitOffsetInput();
                }}
                aria-label={t("expAudio_offsetLabel")}
                className="h-7 w-16 px-1.5 text-center font-mono text-base sm:h-6 sm:text-[11px]"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(0.2)}
                className="h-7 px-2 text-xs sm:h-6 sm:px-1.5 sm:text-[11px]"
              >
                +0.2s
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => nudgeOffset(1)}
                className="h-7 px-2 text-xs sm:h-6 sm:px-1.5 sm:text-[11px]"
              >
                +1s
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onOffsetChange(DEFAULT_EXP_AUDIO_OFFSET)}
                className="h-7 px-2 text-xs text-muted-foreground sm:h-6 sm:px-1.5 sm:text-[11px]"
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

        {!isIos ? (
          <div className="flex min-w-0 flex-col justify-center gap-1.5">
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
        ) : null}
      </div>
    </div>
  );
}
