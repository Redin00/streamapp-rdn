import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Eye, EyeOff, FlaskConical, RefreshCw, RotateCcw, X } from "lucide-react";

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
  seekEventTick: number;
  offsetSeconds: number;
  autoFollow: boolean;
  onOffsetChange: (offset: number) => void;
  onAutoFollowChange: (value: boolean) => void;
  onRequestMuteBinge: () => void;
  onDisable: () => void;
}

function parseVixTime(raw: unknown): number | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const candidates: unknown[] = [rec["currentTime"], rec["position"], rec["time"], rec["seconds"]];
  const dataObj = rec["data"];
  if (dataObj && typeof dataObj === "object") {
    const d = dataObj as Record<string, unknown>;
    candidates.push(d["currentTime"], d["position"], d["time"], d["seconds"]);
  }
  const evObj = rec["event"];
  if (evObj && typeof evObj === "object") {
    const e = evObj as Record<string, unknown>;
    candidates.push(e["currentTime"], e["position"], e["time"], e["seconds"]);
  }
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return val;
    }
    if (typeof val === "string") {
      const n = Number.parseFloat(val);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

export function ExperimentalAudioOverlay({
  player,
  tmdbId,
  type,
  season,
  episode,
  videoTime,
  isPlaying,
  seekEventTick,
  offsetSeconds,
  autoFollow,
  onOffsetChange,
  onAutoFollowChange,
  onRequestMuteBinge,
  onDisable,
}: ExperimentalAudioOverlayProps) {
  const { t } = useTranslation();

  const [miniVisible, setMiniVisible] = useState(true);
  const [iframeKey, setIframeKey] = useState(0);
  const [offsetDraft, setOffsetDraft] = useState(offsetSeconds.toFixed(1));
  const [vixTime, setVixTime] = useState<number | null>(null);

  const latestVideoTimeRef = useRef(videoTime);
  const latestOffsetRef = useRef(offsetSeconds);
  const latestIsPlayingRef = useRef(isPlaying);
  const autoFollowRef = useRef(autoFollow);
  const prevIsPlayingRef = useRef(isPlaying);
  const prevSeekTickRef = useRef(seekEventTick);
  const prevOffsetRef = useRef(offsetSeconds);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  latestVideoTimeRef.current = videoTime;
  latestOffsetRef.current = offsetSeconds;
  latestIsPlayingRef.current = isPlaying;
  autoFollowRef.current = autoFollow;

  const [iframeState, setIframeState] = useState<{
    src: string | null;
    startAt: number;
    autoplay: boolean;
  }>(() => {
    const initialStart = Math.max(0, Math.floor(videoTime + offsetSeconds));
    const url = buildEmbedUrl(player, {
      tmdbId,
      type,
      season,
      episode,
      startAt: initialStart,
      autoplay: isPlaying,
      lang: "it",
      provider: "vixsrc",
    });
    return { src: url, startAt: initialStart, autoplay: isPlaying };
  });

  const activeVixOriginRef = useRef<string | null>(null);
  useEffect(() => {
    if (!iframeState.src) {
      activeVixOriginRef.current = null;
      return;
    }
    try {
      activeVixOriginRef.current = new URL(iframeState.src).origin;
    } catch {
      activeVixOriginRef.current = null;
    }
  }, [iframeState.src]);

  useEffect(() => {
    setOffsetDraft(offsetSeconds.toFixed(1));
  }, [offsetSeconds]);

  const reloadVixsrc = useCallback(
    (forcedAutoplay?: boolean) => {
      const targetStart = Math.max(
        0,
        Math.floor(latestVideoTimeRef.current + latestOffsetRef.current),
      );
      const wantAutoplay = forcedAutoplay ?? latestIsPlayingRef.current;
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
      setVixTime(null);
      setIframeState({ src: url, startAt: targetStart, autoplay: wantAutoplay });
      setIframeKey((k) => k + 1);
      onRequestMuteBinge();
    },
    [player, tmdbId, type, season, episode, onRequestMuteBinge],
  );

  // Reset mini-iframe cleanly if title/episode changes while overlay stays open
  useEffect(() => {
    reloadVixsrc();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tmdbId, type, season, episode]);

  // Listen to Vixsrc iframe postMessage events ONLY to show live drift readout
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const expectedOrigin = activeVixOriginRef.current;
      if (!expectedOrigin || event.origin !== expectedOrigin) return;
      const sec = parseVixTime(event.data);
      if (sec !== null) {
        setVixTime(sec);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Debounced auto-reload on BingeAPI play/pause changes when autoFollow is enabled
  useEffect(() => {
    if (prevIsPlayingRef.current === isPlaying) return;
    prevIsPlayingRef.current = isPlaying;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrc(isPlaying);
    }, 350);
  }, [isPlaying, reloadVixsrc]);

  // Debounced auto-reload on explicit BingeAPI seek events when autoFollow is enabled
  useEffect(() => {
    if (prevSeekTickRef.current === seekEventTick) return;
    prevSeekTickRef.current = seekEventTick;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrc();
    }, 450);
  }, [seekEventTick, reloadVixsrc]);

  // Debounced auto-reload when offset changes (gives slider dragging time to settle)
  useEffect(() => {
    if (prevOffsetRef.current === offsetSeconds) return;
    prevOffsetRef.current = offsetSeconds;
    if (!autoFollowRef.current) return;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      reloadVixsrc();
    }, 700);
  }, [offsetSeconds, reloadVixsrc]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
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

  const targetSeconds = Math.max(0, videoTime + offsetSeconds);
  const driftSeconds = vixTime !== null ? vixTime - targetSeconds : null;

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
              {vixTime !== null ? (
                <span
                  className={`font-mono text-[11px] font-medium ${
                    driftSeconds !== null && Math.abs(driftSeconds) > 1.5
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
            onClick={() => reloadVixsrc()}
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

      {!iframeState.src ? (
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
              src={iframeState.src}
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
        {/* Offset controls */}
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
                onClick={() => nudgeOffset(-0.5)}
                className="h-6 px-1.5 text-[11px]"
              >
                -0.5s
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
                onClick={() => nudgeOffset(0.5)}
                className="h-6 px-1.5 text-[11px]"
              >
                +0.5s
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
            step={0.5}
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
