import { useCallback, useEffect, useRef, useState } from "react";
import type Hls from "hls.js";
import {
  AlertTriangle,
  FlaskConical,
  Loader2,
  RefreshCw,
  RotateCcw,
  Volume2,
  X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/lib/i18n-hook";

export interface ExperimentalAudioOverlayProps {
  playlistUrl: string | null;
  loading: boolean;
  fetchError: string | null;
  videoTime: number;
  isPlaying: boolean;
  syncTick: number;
  offsetSeconds: number;
  volume: number;
  playbackRate: number;
  onOffsetChange: (offset: number) => void;
  onVolumeChange: (volume: number) => void;
  onPlaybackRateChange: (rate: number) => void;
  onRequestSync: () => void;
  onDisable: () => void;
}

const SPEED_PRESETS = [
  { label: "0.959×", value: 0.95904, hintKey: "expAudio_rate25to24" },
  { label: "1.0×", value: 1, hintKey: "expAudio_rateNormal" },
  { label: "1.043×", value: 1.04271, hintKey: "expAudio_rate24to25" },
] as const;

function pickItalianTrackIndex(tracks: ReadonlyArray<{ lang?: string; name?: string }>): number {
  const exact = tracks.findIndex((tr) => {
    const l = (tr.lang ?? "").trim().toLowerCase();
    return l === "it" || l === "ita" || l === "it-it";
  });
  if (exact >= 0) return exact;
  return tracks.findIndex((tr) => {
    const l = (tr.lang ?? "").trim().toLowerCase();
    const n = (tr.name ?? "").trim().toLowerCase();
    return l.startsWith("it") || n.includes("ital") || n === "ita";
  });
}

export function ExperimentalAudioOverlay({
  playlistUrl,
  loading,
  fetchError,
  videoTime,
  isPlaying,
  syncTick,
  offsetSeconds,
  volume,
  playbackRate,
  onOffsetChange,
  onVolumeChange,
  onPlaybackRateChange,
  onRequestSync,
  onDisable,
}: ExperimentalAudioOverlayProps) {
  const { t } = useTranslation();
  const mediaRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const lastAutoSeekAtRef = useRef(0);
  const latestVideoTimeRef = useRef(videoTime);
  const latestOffsetRef = useRef(offsetSeconds);
  const latestIsPlayingRef = useRef(isPlaying);
  const latestRateRef = useRef(playbackRate);

  latestVideoTimeRef.current = videoTime;
  latestOffsetRef.current = offsetSeconds;
  latestIsPlayingRef.current = isPlaying;
  latestRateRef.current = playbackRate;

  const [streamReady, setStreamReady] = useState(false);
  const [hlsError, setHlsError] = useState<string | null>(null);
  const [trackLabel, setTrackLabel] = useState<string | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [offsetDraft, setOffsetDraft] = useState(offsetSeconds.toFixed(1));

  useEffect(() => {
    setOffsetDraft(offsetSeconds.toFixed(1));
  }, [offsetSeconds]);

  const applyTargetSync = useCallback((forceSeek = false) => {
    const el = mediaRef.current;
    if (!el) return;
    const target = Math.max(0, latestVideoTimeRef.current + latestOffsetRef.current);
    const diff = Math.abs(el.currentTime - target);
    const now = Date.now();
    const cooldownOk = now - lastAutoSeekAtRef.current >= 450;

    if (forceSeek || (diff > 0.65 && (cooldownOk || diff > 2.5))) {
      try {
        el.currentTime = target;
        lastAutoSeekAtRef.current = now;
      } catch {
        // Seek before metadata ready — ignore until next sync tick.
      }
    }

    if (el.playbackRate !== latestRateRef.current) {
      el.playbackRate = latestRateRef.current;
    }

    if (latestIsPlayingRef.current) {
      if (el.paused) {
        void el
          .play()
          .then(() => setAutoplayBlocked(false))
          .catch(() => setAutoplayBlocked(true));
      }
    } else if (!el.paused) {
      el.pause();
    }
  }, []);

  // Attach/detach hls.js on the hidden media element when playlistUrl changes
  useEffect(() => {
    const el = mediaRef.current;
    if (!el || !playlistUrl) {
      setStreamReady(false);
      setHlsError(null);
      setTrackLabel(null);
      return;
    }

    let cancelled = false;
    setStreamReady(false);
    setHlsError(null);
    setTrackLabel(null);
    setAutoplayBlocked(false);

    const onCanPlay = () => {
      if (cancelled) return;
      setStreamReady(true);
      applyTargetSync(true);
    };

    const onMediaError = () => {
      if (cancelled) return;
      setHlsError(t("expAudio_hlsError"));
    };

    el.addEventListener("canplay", onCanPlay, { once: true });
    el.addEventListener("error", onMediaError);

    void (async () => {
      try {
        const { default: HlsClient } = await import("hls.js");
        if (cancelled) return;

        if (!HlsClient.isSupported()) {
          el.src = playlistUrl;
          el.load();
          return;
        }

        const hls = new HlsClient({
          enableWorker: true,
          startLevel: 0,
          autoStartLoad: true,
        });
        hlsRef.current = hls;

        // Cap video quality to lowest level to save bandwidth when stream is muxed
        hls.autoLevelCapping = 0;

        hls.on(HlsClient.Events.MANIFEST_PARSED, (_evt, data) => {
          if (cancelled) return;
          if (data.levels.length > 0) {
            hls.currentLevel = 0;
            hls.autoLevelCapping = 0;
          }
          if (hls.audioTracks.length > 0) {
            const itIdx = pickItalianTrackIndex(hls.audioTracks);
            const chosenIdx = itIdx >= 0 ? itIdx : hls.audioTrack;
            if (chosenIdx >= 0 && chosenIdx < hls.audioTracks.length) {
              hls.audioTrack = chosenIdx;
              const chosen = hls.audioTracks[chosenIdx];
              setTrackLabel(chosen?.name || chosen?.lang || null);
            }
          }
        });

        hls.on(HlsClient.Events.AUDIO_TRACKS_UPDATED, (_evt, data) => {
          if (cancelled || data.audioTracks.length === 0) return;
          const itIdx = pickItalianTrackIndex(data.audioTracks);
          if (itIdx >= 0) {
            hls.audioTrack = itIdx;
            const chosen = data.audioTracks[itIdx];
            setTrackLabel(chosen?.name || chosen?.lang || "ITA");
          } else {
            const fallback = data.audioTracks[Math.max(0, hls.audioTrack)];
            setTrackLabel(fallback?.name || fallback?.lang || null);
          }
        });

        hls.on(HlsClient.Events.ERROR, (_evt, data) => {
          if (cancelled || !data.fatal) return;
          if (data.type === HlsClient.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setHlsError(t("expAudio_hlsError"));
          }
        });

        hls.loadSource(playlistUrl);
        hls.attachMedia(el);
      } catch {
        if (!cancelled) {
          setHlsError(t("expAudio_hlsError"));
        }
      }
    })();

    return () => {
      cancelled = true;
      el.removeEventListener("canplay", onCanPlay);
      el.removeEventListener("error", onMediaError);
      el.pause();
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      } else {
        el.removeAttribute("src");
        el.load();
      }
    };
  }, [playlistUrl, applyTargetSync, t]);

  // Apply volume & playbackRate changes immediately
  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.volume = Math.min(1, Math.max(0, volume));
  }, [volume]);

  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.playbackRate = playbackRate;
  }, [playbackRate]);

  // Re-sync whenever BingeAPI sends telemetry or play/pause state changes
  useEffect(() => {
    if (!streamReady) return;
    applyTargetSync(false);
  }, [streamReady, syncTick, isPlaying, applyTargetSync]);

  // Re-sync immediately when user adjusts offset
  useEffect(() => {
    if (!streamReady) return;
    applyTargetSync(true);
  }, [streamReady, offsetSeconds, applyTargetSync]);

  const errorMessage = fetchError ?? hlsError;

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

  const handleUnlockAudio = () => {
    const el = mediaRef.current;
    if (!el) return;
    applyTargetSync(true);
    void el
      .play()
      .then(() => setAutoplayBlocked(false))
      .catch(() => setAutoplayBlocked(true));
  };

  return (
    <div className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/5 p-3.5 text-xs">
      {/* Hidden video element handles both demuxed audio and muxed MPEG-TS HLS playlists */}
      <video ref={mediaRef} playsInline preload="auto" className="hidden" aria-hidden="true" />

      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <FlaskConical className="mt-0.5 size-4 shrink-0 text-amber-400" />
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-foreground">{t("expAudio_title")}</span>
              <span className="rounded-full border border-amber-500/50 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-400">
                {t("expAudio_badge")}
              </span>
              {loading ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Loader2 className="size-3 animate-spin" />
                  {t("expAudio_loading")}
                </span>
              ) : streamReady ? (
                <span className="text-[11px] font-medium text-emerald-400">
                  {t("expAudio_ready")}
                  {trackLabel ? ` (${trackLabel})` : ""}
                </span>
              ) : null}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t("expAudio_warning")}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {streamReady ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                onRequestSync();
                applyTargetSync(true);
              }}
              className="h-7 gap-1 px-2 text-xs"
            >
              <RefreshCw className="size-3" />
              {t("expAudio_syncNow")}
            </Button>
          ) : null}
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

      {errorMessage ? (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {autoplayBlocked && streamReady ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2">
          <span className="text-[11px] text-foreground">{t("expAudio_autoplayBlocked")}</span>
          <Button type="button" size="sm" onClick={handleUnlockAudio} className="h-7 px-3 text-xs">
            {t("expAudio_enableAudioBtn")}
          </Button>
        </div>
      ) : null}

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
            step={0.1}
            value={Math.min(15, Math.max(-15, offsetSeconds))}
            onChange={(ev) => onOffsetChange(Number.parseFloat(ev.target.value))}
            className="h-1.5 w-full cursor-pointer accent-amber-400"
          />
        </div>

        {/* Volume & speed */}
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Volume2 className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(ev) => onVolumeChange(Number.parseFloat(ev.target.value))}
              aria-label={t("expAudio_volumeLabel")}
              className="h-1.5 w-full cursor-pointer accent-primary"
            />
            <span className="w-8 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
              {Math.round(volume * 100)}%
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {SPEED_PRESETS.map((preset) => {
              const active = Math.abs(playbackRate - preset.value) < 0.001;
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => onPlaybackRateChange(preset.value)}
                  title={t(preset.hintKey)}
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                    active
                      ? "border-amber-500/70 bg-amber-500/20 text-amber-300"
                      : "border-border text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
