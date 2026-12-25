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

export interface ExperimentalAudioOverlayProps {
  player: PlayerConfig;
  tmdbId: number;
  type: TitleType;
  season?: number | undefined;
  episode?: number | undefined;
  videoTime: number;
  isPlaying: boolean;
  userPauseTick: number;
  userPlayTick: number;
  userSeekTick: number;
  offsetSeconds: number;
  autoFollow: boolean;
  onOffsetChange: (offset: number) => void;
  onAutoFollowChange: (value: boolean) => void;
  onSyncBingePause: () => void;
  onSyncBingePlaySeek: (targetSeconds: number) => void;
  onSyncBingeSeek: (targetSeconds: number) => void;
  onRequestMuteBinge: () => void;
  onDisable: () => void;
}

type SyncPhase = "waiting" | "synced" | "paused";

interface ParsedVixEvent {
  eventName: string;
  seconds: number | null;
  oldState: string;
}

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
  videoTime,
  isPlaying,
  userPauseTick,
  userPlayTick,
  userSeekTick,
  offsetSeconds,
  autoFollow,
  onOffsetChange,
  onAutoFollowChange,
  onSyncBingePause,
  onSyncBingePlaySeek,
  onSyncBingeSeek,
  onRequestMuteBinge,
  onDisable,
}: ExperimentalAudioOverlayProps) {
  const { t } = useTranslation();

  const [miniVisible, setMiniVisible] = useState(true);
  const [iframeKey, setIframeKey] = useState(0);
  const [offsetDraft, setOffsetDraft] = useState(offsetSeconds.toFixed(1));
  const [vixTime, setVixTime] = useState<number | null>(null);
  const [phase, setPhase] = useState<SyncPhase>("waiting");

  const latestBingeTimeRef = useRef(videoTime);
  const latestOffsetRef = useRef(offsetSeconds);
  const latestVixTimeRef = useRef<number | null>(null);
  const autoFollowRef = useRef(autoFollow);
  const phaseRef = useRef<SyncPhase>("waiting");
  const iframeMountedAtRef = useRef(Date.now());
  const expectedStartAtRef = useRef(0);
  const lastBingeDriftSeekAtRef = useRef(0);
  const prevVixTimeRef = useRef<number | null>(null);
  const prevUserPauseTickRef = useRef(userPauseTick);
  const prevUserPlayTickRef = useRef(userPlayTick);
  const prevUserSeekTickRef = useRef(userSeekTick);
  const prevOffsetRef = useRef(offsetSeconds);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const offsetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  latestBingeTimeRef.current = videoTime;
  latestOffsetRef.current = offsetSeconds;
  autoFollowRef.current = autoFollow;
  phaseRef.current = phase;

  const [iframeSrc, setIframeSrc] = useState<string | null>(() => {
    const initialStart = Math.max(0, Math.floor(videoTime + offsetSeconds));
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

  // Pause BingeAPI right away on mount so it waits for Vixsrc to buffer & start
  useEffect(() => {
    if (iframeSrc) {
      onRequestMuteBinge();
      onSyncBingePause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reloadVixsrcAndWait = useCallback(
    (wantAutoplay: boolean) => {
      const targetStart = Math.max(
        0,
        Math.floor(latestBingeTimeRef.current + latestOffsetRef.current),
      );
      expectedStartAtRef.current = targetStart;
      iframeMountedAtRef.current = Date.now();
      prevVixTimeRef.current = null;
      latestVixTimeRef.current = null;
      setVixTime(null);

      const url = buildEmbedUrl(player, {
        tmdbId,
        type,
        season,
        episode,
        startAt: targetStart,
        autoplay: wantAutoplay,
        lang: "it",
        provider: "vixsrc",
      });
      setIframeSrc(url);
      setIframeKey((k) => k + 1);

      if (wantAutoplay) {
        setPhase("waiting");
        phaseRef.current = "waiting";
        onRequestMuteBinge();
        onSyncBingePause();
      } else {
        setPhase("paused");
        phaseRef.current = "paused";
      }
    },
    [player, tmdbId, type, season, episode, onRequestMuteBinge, onSyncBingePause],
  );

  // Reset mini-iframe cleanly if title/episode changes while overlay stays open
  const prevMediaKeyRef = useRef(`${tmdbId}:${type}:${season ?? 0}:${episode ?? 0}`);
  useEffect(() => {
    const key = `${tmdbId}:${type}:${season ?? 0}:${episode ?? 0}`;
    if (prevMediaKeyRef.current === key) return;
    prevMediaKeyRef.current = key;
    reloadVixsrcAndWait(true);
  }, [tmdbId, type, season, episode, reloadVixsrcAndWait]);

  // Vixsrc is the clock master: once Vixsrc starts playing, seek+play BingeAPI in exact lockstep,
  // and smoothly auto-seek BingeAPI (zero reload!) whenever drift exceeds 0.9s.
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
        phaseRef.current === "waiting" &&
        expectedStartAtRef.current > 3 &&
        seconds !== null &&
        seconds < 2 &&
        sinceMount < 8000
      ) {
        return;
      }

      if (eventName === "pause") {
        // Ignore blocked-autoplay initial idle pause
        if (phaseRef.current === "waiting" && oldState === "idle") return;
        if (phaseRef.current === "synced") {
          setPhase("paused");
          phaseRef.current = "paused";
          onSyncBingePause();
        }
        return;
      }

      if (eventName === "ended" || eventName === "complete") {
        setPhase("paused");
        phaseRef.current = "paused";
        onSyncBingePause();
        return;
      }

      const prevVix = prevVixTimeRef.current;
      const isAdvancing =
        seconds !== null && prevVix !== null && seconds > prevVix && seconds - prevVix < 4;

      if (seconds !== null) {
        prevVixTimeRef.current = seconds;
        latestVixTimeRef.current = seconds;
        setVixTime(seconds);
      }

      const startedNow = eventName === "play" || eventName === "playing" || isAdvancing;

      // Lock BingeAPI onto Vixsrc the exact instant Vixsrc actually starts playing
      if (phaseRef.current !== "synced" && startedNow) {
        const vixSec = seconds ?? latestVixTimeRef.current ?? expectedStartAtRef.current;
        const bingeTarget = Math.max(0, vixSec - latestOffsetRef.current);
        setPhase("synced");
        phaseRef.current = "synced";
        lastBingeDriftSeekAtRef.current = nowMs;
        onSyncBingePlaySeek(bingeTarget);
        return;
      }

      // While synced, keep BingeAPI locked to Vixsrc's live clock with zero-reload postMessage seeks
      if (phaseRef.current === "synced" && seconds !== null && autoFollowRef.current) {
        const expectedBinge = Math.max(0, seconds - latestOffsetRef.current);
        const drift = Math.abs(latestBingeTimeRef.current - expectedBinge);
        const cooldownOk = nowMs - lastBingeDriftSeekAtRef.current >= 2500;
        if (drift > 0.9 && (cooldownOk || drift > 3.0)) {
          lastBingeDriftSeekAtRef.current = nowMs;
          onSyncBingeSeek(expectedBinge);
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onSyncBingePause, onSyncBingePlaySeek, onSyncBingeSeek]);

  // User genuinely paused BingeAPI -> stop Vixsrc cleanly
  useEffect(() => {
    if (prevUserPauseTickRef.current === userPauseTick) return;
    prevUserPauseTickRef.current = userPauseTick;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrcAndWait(false);
    }, 250);
  }, [userPauseTick, reloadVixsrcAndWait]);

  // User genuinely resumed BingeAPI -> reload Vixsrc & hold BingeAPI until Vixsrc starts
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

  // User genuinely scrubbed/seeked BingeAPI -> reload Vixsrc at new position & wait for sync
  useEffect(() => {
    if (prevUserSeekTickRef.current === userSeekTick) return;
    prevUserSeekTickRef.current = userSeekTick;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrcAndWait(isPlaying || phaseRef.current === "synced");
    }, 450);
  }, [userSeekTick, isPlaying, reloadVixsrcAndWait]);

  // Instant offset adjustment: seek BingeAPI via postMessage (ZERO Vixsrc reload!)
  useEffect(() => {
    if (prevOffsetRef.current === offsetSeconds) return;
    prevOffsetRef.current = offsetSeconds;
    const currentVix = latestVixTimeRef.current;
    if (currentVix === null) return;
    if (offsetTimerRef.current) clearTimeout(offsetTimerRef.current);
    offsetTimerRef.current = setTimeout(() => {
      offsetTimerRef.current = null;
      const vixNow = latestVixTimeRef.current;
      if (vixNow === null) return;
      const bingeTarget = Math.max(0, vixNow - latestOffsetRef.current);
      lastBingeDriftSeekAtRef.current = Date.now();
      onSyncBingeSeek(bingeTarget);
    }, 150);
  }, [offsetSeconds, onSyncBingeSeek]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (offsetTimerRef.current) clearTimeout(offsetTimerRef.current);
    };
  }, []);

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

  const expectedBinge = vixTime !== null ? Math.max(0, vixTime - offsetSeconds) : null;
  const driftSeconds = expectedBinge !== null ? videoTime - expectedBinge : null;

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
              {phase === "waiting" ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400">
                  <Loader2 className="size-3 animate-spin" />
                  {t("expAudio_waitingVixsrc")}
                </span>
              ) : vixTime !== null ? (
                <span
                  className={`font-mono text-[11px] font-medium ${
                    driftSeconds !== null && Math.abs(driftSeconds) > 1.2
                      ? "text-amber-400"
                      : "text-emerald-400"
                  }`}
                >
                  Binge {formatPlaybackTime(videoTime)} · Vix {formatPlaybackTime(vixTime)}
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
          {phase === "waiting" ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => {
                const target = Math.max(
                  0,
                  (latestVixTimeRef.current ?? expectedStartAtRef.current) -
                    latestOffsetRef.current,
                );
                setPhase("synced");
                phaseRef.current = "synced";
                lastBingeDriftSeekAtRef.current = Date.now();
                onSyncBingePlaySeek(target);
              }}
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
              if (latestVixTimeRef.current !== null && phaseRef.current === "synced") {
                const target = Math.max(0, latestVixTimeRef.current - latestOffsetRef.current);
                lastBingeDriftSeekAtRef.current = Date.now();
                onSyncBingePlaySeek(target);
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
        <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{t("expAudio_fetchError")}</span>
        </div>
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
        {/* Instant offset controls (seeks BingeAPI without reloading Vixsrc!) */}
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
