import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";

// Type-only, so hls.js stays out of the server bundle and out of the entry chunk.
import type Hls from "hls.js";

export interface HlsPlayerHandle {
  play: () => Promise<void> | void;
  pause: () => void;
  seek: (seconds: number) => void;
  getCurrentTime: () => number;
  getIsPlaying: () => boolean;
}

export interface HlsPlayerProps {
  src: string;
  title: string;
  /** Playback mode. Defaults to "hls"; set "mp4" for direct HTML5 video streams. */
  mediaType?: "hls" | "mp4" | undefined;
  /** Called when playback cannot recover, so the caller can fall back to the embed. */
  onFatal?: () => void;
  /** Called periodically while the video plays, with the current playback position (and optional duration) in seconds. */
  onTimeUpdate?: (seconds: number, duration?: number) => void;
  /** Called when local playback starts. */
  onPlay?: (seconds: number) => void;
  /** Called when local playback pauses. */
  onPause?: (seconds: number) => void;
  /** Called when local playback position is sought. */
  onSeek?: (seconds: number) => void;
  /** Called when playback reaches the end of the video. */
  onEnded?: () => void;
  /** Seconds to seek to once the media is ready and playing. Pass `undefined` to skip. */
  initialSeconds?: number | undefined;
}

export const HlsPlayer = forwardRef<HlsPlayerHandle, HlsPlayerProps>(function HlsPlayer(
  {
    src,
    title,
    mediaType = "hls",
    onFatal,
    onTimeUpdate,
    onPlay,
    onPause,
    onSeek,
    onEnded,
    initialSeconds,
  }: HlsPlayerProps,
  ref,
) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const onFatalRef = useRef(onFatal);
  const onTimeUpdateRef = useRef(onTimeUpdate);
  const onPlayRef = useRef(onPlay);
  const onPauseRef = useRef(onPause);
  const onSeekRef = useRef(onSeek);
  const onEndedRef = useRef(onEnded);
  const initialSecondsRef = useRef(initialSeconds);
  const pendingSeekRef = useRef<number | null>(null);
  const pendingInitialSeekRef = useRef<number | null>(
    initialSeconds !== undefined && Number.isFinite(initialSeconds) && initialSeconds > 0
      ? initialSeconds
      : null,
  );
  const appliedInitialSeekRef = useRef<number | null>(null);
  const suppressEventsUntilRef = useRef<number>(0);

  useEffect(() => {
    onFatalRef.current = onFatal;
  }, [onFatal]);

  useEffect(() => {
    onTimeUpdateRef.current = onTimeUpdate;
  }, [onTimeUpdate]);

  useEffect(() => {
    onPlayRef.current = onPlay;
  }, [onPlay]);

  useEffect(() => {
    onPauseRef.current = onPause;
  }, [onPause]);

  useEffect(() => {
    onSeekRef.current = onSeek;
  }, [onSeek]);

  useEffect(() => {
    onEndedRef.current = onEnded;
  }, [onEnded]);

  useEffect(() => {
    initialSecondsRef.current = initialSeconds;
  }, [initialSeconds]);

  const tryApplyPendingSeek = (video: HTMLVideoElement): boolean => {
    const manualTarget = pendingSeekRef.current;
    const initialTarget = pendingInitialSeekRef.current;
    const target = manualTarget ?? initialTarget;
    if (target === null || !Number.isFinite(target) || target < 0) {
      return false;
    }
    if (video.readyState < 1) {
      return false;
    }
    const clamped =
      Number.isFinite(video.duration) && video.duration > 1
        ? Math.min(target, Math.max(0, video.duration - 1))
        : target;
    try {
      suppressEventsUntilRef.current = Date.now() + 1000;
      video.currentTime = clamped;
      // Verify the browser accepted the seek (some mobile/MP4 engines ignore seeks
      // issued on loadedmetadata before the first play() and keep currentTime at 0).
      const accepted = clamped < 1 || video.seeking || Math.abs(video.currentTime - clamped) <= 2.5;
      if (accepted) {
        if (manualTarget !== null) {
          pendingSeekRef.current = null;
        }
        if (initialTarget !== null) {
          appliedInitialSeekRef.current = initialTarget;
          pendingInitialSeekRef.current = null;
        }
        return true;
      }
    } catch {
      // Wait for canplay/playing if currentTime assignment throws on early readyState
    }
    return false;
  };

  useImperativeHandle(
    ref,
    () => ({
      play: () => {
        const v = videoRef.current;
        if (v && v.paused) {
          suppressEventsUntilRef.current = Date.now() + 800;
          v.play().catch(() => {});
        }
      },
      pause: () => {
        const v = videoRef.current;
        if (v && !v.paused) {
          suppressEventsUntilRef.current = Date.now() + 800;
          v.pause();
        }
      },
      seek: (seconds: number) => {
        const v = videoRef.current;
        if (v && Number.isFinite(seconds) && seconds >= 0) {
          pendingInitialSeekRef.current = null;
          pendingSeekRef.current = seconds;
          tryApplyPendingSeek(v);
        }
      },
      getCurrentTime: () => {
        return videoRef.current?.currentTime || 0;
      },
      getIsPlaying: () => {
        return Boolean(videoRef.current && !videoRef.current.paused);
      },
    }),
    [],
  );

  // When initialSeconds arrives or updates asynchronously after mount (e.g. marker
  // fetched after canplay), schedule it once and apply immediately if media is ready.
  useEffect(() => {
    const video = videoRef.current;
    if (initialSeconds === undefined || !Number.isFinite(initialSeconds) || initialSeconds <= 0) {
      pendingInitialSeekRef.current = null;
      return;
    }
    if (appliedInitialSeekRef.current === initialSeconds) {
      return;
    }
    pendingInitialSeekRef.current = initialSeconds;
    if (video && video.readyState >= 1) {
      tryApplyPendingSeek(video);
    }
  }, [initialSeconds]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // Reset initial-seek tracking for the new media source
    appliedInitialSeekRef.current = null;
    pendingInitialSeekRef.current =
      initialSecondsRef.current !== undefined &&
      Number.isFinite(initialSecondsRef.current) &&
      initialSecondsRef.current > 0
        ? initialSecondsRef.current
        : null;

    let hls: Hls | null = null;
    let cancelled = false;
    let nativeError: (() => void) | null = null;
    let pauseDebounceTimer: ReturnType<typeof setTimeout> | null = null;

    const readySeekHandler = () => {
      if (cancelled) return;
      if (pendingSeekRef.current !== null || pendingInitialSeekRef.current !== null) {
        tryApplyPendingSeek(video);
      }
    };

    const playNatively = () => {
      nativeError = () => onFatalRef.current?.();
      video.addEventListener("error", nativeError);
      video.src = src;
    };

    const isDirectVideo = mediaType === "mp4" || /\.(?:mp4|webm|m4v)(?:[?#]|$)/i.test(src);

    if (isDirectVideo) {
      playNatively();
    } else {
      void (async () => {
        const { default: HlsClient } = await import("hls.js");
        if (cancelled) return;

        if (!HlsClient.isSupported()) {
          playNatively();
          return;
        }

        hls = new HlsClient({ enableWorker: true });
        hls.on(HlsClient.Events.ERROR, (_event, data) => {
          if (!data.fatal || !hls) return;
          if (data.type === HlsClient.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else onFatalRef.current?.();
        });
        hls.loadSource(src);
        hls.attachMedia(video);
      })();
    }

    const timeHandler = () => {
      const handler = onTimeUpdateRef.current;
      if (!handler) return;
      // Do not report pre-seek 0..2s packets while an initial resume seek is still pending,
      // otherwise the caller could overwrite the saved resume marker with 0.
      const pendingInit = pendingInitialSeekRef.current;
      if (pendingInit !== null && pendingInit > 3 && video.currentTime < 3) {
        return;
      }
      const dur =
        Number.isFinite(video.duration) && video.duration > 0 ? video.duration : undefined;
      handler(video.currentTime, dur);
    };
    const playHandler = () => {
      if (pauseDebounceTimer) {
        clearTimeout(pauseDebounceTimer);
        pauseDebounceTimer = null;
      }
      if (pendingSeekRef.current !== null || pendingInitialSeekRef.current !== null) {
        tryApplyPendingSeek(video);
      }
      if (Date.now() < suppressEventsUntilRef.current) return;
      onPlayRef.current?.(video.currentTime);
    };
    const pauseHandler = () => {
      if (Date.now() < suppressEventsUntilRef.current) return;
      if (video.seeking) return;
      if (pauseDebounceTimer) clearTimeout(pauseDebounceTimer);
      pauseDebounceTimer = setTimeout(() => {
        pauseDebounceTimer = null;
        if (!video.paused || video.seeking || Date.now() < suppressEventsUntilRef.current) return;
        onPauseRef.current?.(video.currentTime);
      }, 250);
    };
    const seekingHandler = () => {
      if (pauseDebounceTimer) {
        clearTimeout(pauseDebounceTimer);
        pauseDebounceTimer = null;
      }
    };
    const seekedHandler = () => {
      if (pauseDebounceTimer) {
        clearTimeout(pauseDebounceTimer);
        pauseDebounceTimer = null;
      }
      if (Date.now() < suppressEventsUntilRef.current) return;
      // Manual user seek overrides any unapplied initial seek
      pendingInitialSeekRef.current = null;
      onSeekRef.current?.(video.currentTime);
    };
    const endedHandler = () => {
      onEndedRef.current?.();
    };

    video.addEventListener("loadedmetadata", readySeekHandler);
    video.addEventListener("canplay", readySeekHandler);
    video.addEventListener("playing", readySeekHandler);
    video.addEventListener("timeupdate", timeHandler);
    video.addEventListener("play", playHandler);
    video.addEventListener("pause", pauseHandler);
    video.addEventListener("seeking", seekingHandler);
    video.addEventListener("seeked", seekedHandler);
    video.addEventListener("ended", endedHandler);

    return () => {
      cancelled = true;
      if (pauseDebounceTimer) clearTimeout(pauseDebounceTimer);
      hls?.destroy();
      if (nativeError) {
        video.removeEventListener("error", nativeError);
        video.removeAttribute("src");
        video.load();
      }
      video.removeEventListener("loadedmetadata", readySeekHandler);
      video.removeEventListener("canplay", readySeekHandler);
      video.removeEventListener("playing", readySeekHandler);
      video.removeEventListener("timeupdate", timeHandler);
      video.removeEventListener("play", playHandler);
      video.removeEventListener("pause", pauseHandler);
      video.removeEventListener("seeking", seekingHandler);
      video.removeEventListener("seeked", seekedHandler);
      video.removeEventListener("ended", endedHandler);
    };
  }, [src, mediaType]);

  return (
    <video
      ref={videoRef}
      controls
      playsInline
      preload="metadata"
      className="size-full"
      title={title}
    />
  );
});
