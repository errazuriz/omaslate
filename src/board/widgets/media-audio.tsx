import type { JSX } from "preact";
import { memo } from "preact/compat";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";
import type {
  MediaAudioState,
  MediaNowPlayingState,
} from "../../shared/types.ts";
import { BoardIcon } from "../icons.tsx";
import { SplitFlapCard } from "../split-flap.tsx";
import { useInstantTap } from "../tactile.ts";
import type { WidgetViewProps } from "../widget-registry.tsx";

const DEFAULT_STATE: MediaAudioState = {
  media: {
    available: false,
    status: "Idle",
    title: "",
    artist: "",
    artUrl: null,
  },
  audio: {
    available: false,
    volumePercent: 0,
    muted: false,
  },
  mic: {
    available: false,
    muted: false,
  },
};

const SLIDER_THROTTLE_MS = 65;
const DRAFT_SETTLE_MS = 500;
const OPTIMISTIC_TIMEOUT_MS = 1800;
const SEEK_HOLD_MS = 420;
const SEEK_PULSE_MS = 380;
const SEEK_MOVE_CANCEL_PX = 16;
const SEEK_CLICK_DEDUPE_MS = 750;
const SEEK_POINTER_CLICK_MAX_DELAY_MS = 5000;
const SCRUB_OPTIMISTIC_HOLD_MS = 1400;
const SCRUB_KEYBOARD_STEP_SEC = 5;

/**
 * Pure helper mapping a horizontal pointer X coordinate onto `[0, durationSec]`
 * relative to the scrubber track's bounding box. Returns `null` when dimensions
 * or track duration are invalid.
 */
export function computeScrubSecondsFromPointer(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  durationSec: number,
): number | null {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(rectLeft) ||
    !Number.isFinite(rectWidth) ||
    rectWidth <= 0 ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return null;
  }
  const ratio = Math.max(0, Math.min(1, (clientX - rectLeft) / rectWidth));
  return ratio * durationSec;
}

export interface InterpolatedMediaProgress {
  elapsedSec: number;
  durationSec: number;
  pct: number;
}

/**
 * Formats a media duration in seconds into `"M:SS"` (< 3600s) or `"H:MM:SS"` (>= 3600s).
 * Clamps negative and non-finite inputs cleanly to `"0:00"`.
 */
export function formatMediaDuration(totalSeconds: number): string {
  if (
    typeof totalSeconds !== "number" ||
    !Number.isFinite(totalSeconds) ||
    totalSeconds < 0
  ) {
    return "0:00";
  }
  const total = Math.floor(totalSeconds);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Pure client-side progress interpolator for MPRIS track metadata.
 * Advances smoothly only when `status === "Playing"` with a valid `sampledAtMs`,
 * freezes when paused/stopped, clamps strictly to `[0, lengthUs]`, and returns
 * `null` when track timing metadata is unavailable.
 */
export function computeInterpolatedProgress(
  media: MediaNowPlayingState,
  nowMs: number,
): InterpolatedMediaProgress | null {
  if (
    !media.available ||
    media.lengthUs == null ||
    !Number.isFinite(media.lengthUs) ||
    media.lengthUs <= 0 ||
    media.positionUs == null ||
    !Number.isFinite(media.positionUs)
  ) {
    return null;
  }

  let posUs = media.positionUs;
  if (
    media.status === "Playing" &&
    media.sampledAtMs != null &&
    Number.isFinite(media.sampledAtMs) &&
    Number.isFinite(nowMs)
  ) {
    const rate =
      typeof media.rate === "number" && Number.isFinite(media.rate)
        ? media.rate
        : 1;
    const elapsedMs = Math.max(0, nowMs - media.sampledAtMs);
    posUs = media.positionUs + elapsedMs * rate * 1000;
  }

  const clampedUs = Math.max(0, Math.min(media.lengthUs, posUs));
  return {
    elapsedSec: clampedUs / 1_000_000,
    durationSec: media.lengthUs / 1_000_000,
    pct: (clampedUs / media.lengthUs) * 100,
  };
}

export interface HoldSeekPointerDownEvent {
  pointerType?: string;
  button?: number;
  isPrimary?: boolean;
  clientX: number;
  clientY: number;
  preventDefault(): void;
}

export interface HoldSeekPointerMoveEvent {
  clientX: number;
  clientY: number;
}

export interface HoldSeekClickEvent {
  detail?: number;
  preventDefault(): void;
}

export interface HoldSeekOptions {
  onTap: () => void;
  onHold: () => void;
  onSeekingChange?: (seeking: boolean) => void;
  holdMs?: number;
  pulseMs?: number;
  moveCancelPx?: number;
  dedupeMs?: number;
  now?: () => number;
  setTimeoutFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface HoldSeekDomHandlers {
  onPointerDown: (e: HoldSeekPointerDownEvent) => void;
  onPointerMove: (e: HoldSeekPointerMoveEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  onContextMenu: (e: { preventDefault(): void }) => void;
  onClick: (e: HoldSeekClickEvent) => void;
}

export interface HoldSeekHandlers extends HoldSeekDomHandlers {
  cleanup: () => void;
}

function defaultNowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Pure tap-vs-long-press handler factory for Prev/Next transport buttons:
 * - Quick tap (`pointerup` < 420ms) dispatches `onTap` (`previous` / `next`).
 * - Hold >= 420ms dispatches `onHold` (`seek` ±10s), triggers brief seeking pulse,
 *   and suppresses the skip on release.
 * - Pointer move beyond threshold / cancel / leave aborts cleanly without firing.
 * - Preserves keyboard Enter/Space activation via `onClick`.
 */
export function createHoldSeekHandlers(
  options: HoldSeekOptions,
): HoldSeekHandlers {
  const holdMs = options.holdMs ?? SEEK_HOLD_MS;
  const pulseMs = options.pulseMs ?? SEEK_PULSE_MS;
  const moveCancelPx = options.moveCancelPx ?? SEEK_MOVE_CANCEL_PX;
  const dedupeMs = options.dedupeMs ?? SEEK_CLICK_DEDUPE_MS;
  const now = options.now ?? defaultNowMs;
  const setTimer = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimeoutFn ?? ((id) => clearTimeout(id));

  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let pulseTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerActive = false;
  let pointerDownActive = false;
  let holdFired = false;
  let startPos: { x: number; y: number } | null = null;
  let lastPointerDownAt = Number.NEGATIVE_INFINITY;
  let lastPointerEndAt = Number.NEGATIVE_INFINITY;

  const clearHoldTimer = () => {
    if (holdTimer !== null) {
      clearTimer(holdTimer);
      holdTimer = null;
    }
  };

  const cancelPointer = () => {
    if (pointerActive || holdTimer !== null) {
      lastPointerEndAt = now();
    }
    pointerActive = false;
    startPos = null;
    clearHoldTimer();
  };

  return {
    onPointerDown(e: HoldSeekPointerDownEvent) {
      if (e.isPrimary === false) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      clearHoldTimer();
      pointerActive = true;
      pointerDownActive = true;
      holdFired = false;
      startPos = { x: e.clientX, y: e.clientY };
      lastPointerDownAt = now();

      holdTimer = setTimer(() => {
        holdTimer = null;
        if (!pointerActive) return;
        holdFired = true;
        pointerActive = false;
        startPos = null;
        lastPointerEndAt = now();

        options.onSeekingChange?.(true);
        if (pulseTimer !== null) {
          clearTimer(pulseTimer);
        }
        pulseTimer = setTimer(() => {
          pulseTimer = null;
          options.onSeekingChange?.(false);
        }, pulseMs);

        options.onHold();
      }, holdMs);
    },
    onPointerMove(e: HoldSeekPointerMoveEvent) {
      if (!pointerActive || !startPos) return;
      const dx = Math.abs(e.clientX - startPos.x);
      const dy = Math.abs(e.clientY - startPos.y);
      if (dx > moveCancelPx || dy > moveCancelPx) {
        cancelPointer();
      }
    },
    onPointerUp() {
      const shouldTap = pointerActive && !holdFired;
      if (pointerDownActive || pointerActive || holdFired || holdTimer !== null) {
        lastPointerEndAt = now();
      }
      pointerActive = false;
      pointerDownActive = false;
      holdFired = false;
      startPos = null;
      clearHoldTimer();
      if (shouldTap) {
        options.onTap();
      }
    },
    onPointerCancel() {
      if (pointerDownActive || pointerActive || holdFired || holdTimer !== null) {
        lastPointerEndAt = now();
      }
      pointerActive = false;
      pointerDownActive = false;
      holdFired = false;
      startPos = null;
      clearHoldTimer();
    },
    onPointerLeave() {
      cancelPointer();
    },
    onContextMenu(e: { preventDefault(): void }) {
      e.preventDefault();
    },
    onClick(e: HoldSeekClickEvent) {
      const current = now();
      const latestPointerAt = Math.max(lastPointerDownAt, lastPointerEndAt);
      const isTrailingPointerClick =
        e.detail !== undefined &&
        e.detail > 0 &&
        lastPointerDownAt !== Number.NEGATIVE_INFINITY &&
        current - lastPointerDownAt < SEEK_POINTER_CLICK_MAX_DELAY_MS;
      if (isTrailingPointerClick || current - latestPointerAt < dedupeMs) {
        e.preventDefault();
        return;
      }
      options.onTap();
    },
    cleanup() {
      clearHoldTimer();
      if (pulseTimer !== null) {
        clearTimer(pulseTimer);
        pulseTimer = null;
      }
      pointerActive = false;
      pointerDownActive = false;
      holdFired = false;
      startPos = null;
    },
  };
}

function useHoldSeek(
  onTap: () => void,
  onHold: () => void,
): { seeking: boolean; handlers: HoldSeekDomHandlers } {
  const [seeking, setSeeking] = useState(false);
  const stateRef = useRef<{
    onTap: () => void;
    onHold: () => void;
    handlers: HoldSeekHandlers | null;
    domHandlers: HoldSeekDomHandlers | null;
  }>({
    onTap,
    onHold,
    handlers: null,
    domHandlers: null,
  });

  stateRef.current.onTap = onTap;
  stateRef.current.onHold = onHold;

  if (!stateRef.current.handlers) {
    const created = createHoldSeekHandlers({
      onTap: () => stateRef.current.onTap(),
      onHold: () => stateRef.current.onHold(),
      onSeekingChange: setSeeking,
    });
    stateRef.current.handlers = created;
    stateRef.current.domHandlers = {
      onPointerDown: created.onPointerDown,
      onPointerMove: created.onPointerMove,
      onPointerUp: created.onPointerUp,
      onPointerCancel: created.onPointerCancel,
      onPointerLeave: created.onPointerLeave,
      onContextMenu: created.onContextMenu,
      onClick: created.onClick,
    };
  }

  useEffect(() => {
    return () => {
      stateRef.current.handlers?.cleanup();
    };
  }, []);

  return {
    seeking,
    handlers: stateRef.current.domHandlers!,
  };
}

interface MediaProgressBarProps {
  media: MediaNowPlayingState;
  isPlaying: boolean;
  locked?: boolean;
  onSeekPosition?: (positionSeconds: number) => void;
}

/**
 * Isolated memoized leaf component owning the 1 Hz client-side progress tick and
 * touch/pointer scrubbing so `MediaAudioWidget` never re-renders every second.
 * Uses GPU-composited `transform: scaleX(...)` only and immediately clears its
 * timer when paused/idle.
 */
export const MediaProgressBar = memo(function MediaProgressBar({
  media,
  isPlaying,
  locked = false,
  onSeekPosition,
}: MediaProgressBarProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [scrubSec, setScrubSec] = useState<number | null>(null);
  const [optimisticSeekSec, setOptimisticSeekSec] = useState<number | null>(
    null,
  );
  const scrubberRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const scrubSecRef = useRef<number | null>(null);
  const optimisticTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const trackKey = media.trackId ?? `${media.title}|${media.artist}`;
  const hasTiming =
    media.available &&
    typeof media.lengthUs === "number" &&
    Number.isFinite(media.lengthUs) &&
    media.lengthUs > 0 &&
    typeof media.positionUs === "number" &&
    Number.isFinite(media.positionUs);

  const canSeek = Boolean(hasTiming && !locked && onSeekPosition);
  const shouldTick = isPlaying && hasTiming && scrubSec === null;

  const clearOptimisticHold = useCallback(() => {
    if (optimisticTimerRef.current !== null) {
      clearTimeout(optimisticTimerRef.current);
      optimisticTimerRef.current = null;
    }
    setOptimisticSeekSec(null);
  }, []);

  useEffect(() => {
    return () => {
      if (optimisticTimerRef.current !== null) {
        clearTimeout(optimisticTimerRef.current);
        optimisticTimerRef.current = null;
      }
    };
  }, []);

  // Reset active scrub if track changes or host locks
  useEffect(() => {
    activePointerIdRef.current = null;
    scrubSecRef.current = null;
    setScrubSec(null);
    clearOptimisticHold();
  }, [trackKey, locked, clearOptimisticHold]);

  // Clear optimistic hold as soon as Bridge confirms a fresh position sample
  useEffect(() => {
    clearOptimisticHold();
  }, [media.positionUs, media.sampledAtMs, clearOptimisticHold]);

  useEffect(() => {
    setNowMs(Date.now());
    if (!shouldTick) return;

    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);

    return () => clearInterval(timer);
  }, [
    shouldTick,
    media.available,
    media.status,
    media.trackId,
    media.positionUs,
    media.lengthUs,
    media.sampledAtMs,
  ]);

  const progress = computeInterpolatedProgress(media, nowMs);
  if (!progress) {
    return null;
  }

  const commitSeekPosition = (targetSec: number) => {
    if (!canSeek || !onSeekPosition) return;
    const clamped = Math.max(0, Math.min(progress.durationSec, targetSec));
    if (optimisticTimerRef.current !== null) {
      clearTimeout(optimisticTimerRef.current);
    }
    setOptimisticSeekSec(clamped);
    optimisticTimerRef.current = setTimeout(() => {
      optimisticTimerRef.current = null;
      setOptimisticSeekSec(null);
    }, SCRUB_OPTIMISTIC_HOLD_MS);
    onSeekPosition(clamped);
  };

  const updateScrubFromClientX = (clientX: number): number | null => {
    const el = scrubberRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const nextSec = computeScrubSecondsFromPointer(
      clientX,
      rect.left,
      rect.width,
      progress.durationSec,
    );
    if (nextSec !== null) {
      scrubSecRef.current = nextSec;
      setScrubSec(nextSec);
    }
    return nextSec;
  };

  const handlePointerDown = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    if (e.isPrimary === false) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    activePointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }
    updateScrubFromClientX(e.clientX);
  };

  const handlePointerMove = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    e.preventDefault();
    updateScrubFromClientX(e.clientX);
  };

  const handlePointerUp = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
    const finalSec = updateScrubFromClientX(e.clientX) ?? scrubSecRef.current;
    scrubSecRef.current = null;
    setScrubSec(null);
    if (finalSec !== null) {
      commitSeekPosition(finalSec);
    }
  };

  const handlePointerCancel = (e: JSX.TargetedPointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== e.pointerId) return;
    activePointerIdRef.current = null;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore
    }
    scrubSecRef.current = null;
    setScrubSec(null);
  };

  const handleKeyDown = (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    const baseSec = optimisticSeekSec ?? progress.elapsedSec;
    let nextSec: number | null = null;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      nextSec = Math.max(0, baseSec - SCRUB_KEYBOARD_STEP_SEC);
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      nextSec = Math.min(progress.durationSec, baseSec + SCRUB_KEYBOARD_STEP_SEC);
    } else if (e.key === "Home") {
      nextSec = 0;
    } else if (e.key === "End") {
      nextSec = progress.durationSec;
    }
    if (nextSec !== null) {
      e.preventDefault();
      commitSeekPosition(nextSec);
    }
  };

  const isScrubbing = scrubSec !== null;
  const displayElapsedSec =
    scrubSec !== null
      ? scrubSec
      : optimisticSeekSec !== null
        ? optimisticSeekSec
        : progress.elapsedSec;
  const scaleX = Math.max(
    0,
    Math.min(1, progress.durationSec > 0 ? displayElapsedSec / progress.durationSec : 0),
  );
  const elapsedText = formatMediaDuration(displayElapsedSec);
  const durationText = formatMediaDuration(progress.durationSec);
  const instantFill = isScrubbing || optimisticSeekSec !== null;

  return (
    <div
      class={`media-progress ${canSeek ? "media-progress-interactive" : ""} ${isScrubbing ? "media-progress-scrubbing" : ""} ${locked ? "media-control-locked" : ""}`}
    >
      <div
        ref={scrubberRef}
        class="media-progress-scrubber"
        role="slider"
        tabIndex={canSeek ? 0 : -1}
        aria-label="Track playback progress"
        aria-valuemin={0}
        aria-valuemax={Math.round(progress.durationSec)}
        aria-valuenow={Math.round(displayElapsedSec)}
        aria-valuetext={`${elapsedText} of ${durationText}`}
        aria-disabled={!canSeek}
        title={locked ? "Track progress (Host locked)" : "Tap or drag to seek"}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onKeyDown={handleKeyDown}
      >
        <div class="media-progress-track">
          <div
            key={trackKey}
            class={`media-progress-fill ${isPlaying ? "media-progress-fill-playing" : ""} ${instantFill ? "media-progress-fill-instant" : ""}`}
            style={{ transform: `scaleX(${scaleX})` }}
          />
        </div>
        {canSeek && (
          <span
            class={`media-progress-thumb ${isPlaying ? "media-progress-thumb-playing" : ""}`}
            style={{ left: `${scaleX * 100}%` }}
            aria-hidden="true"
          />
        )}
      </div>
      <span
        class={`media-progress-time ${isScrubbing ? "media-progress-time-scrubbing" : ""}`}
      >
        {elapsedText} / {durationText}
      </span>
    </div>
  );
});

export const MediaAudioWidget = memo(function MediaAudioWidget({
  config,
  state,
  locked,
  sendAction,
}: WidgetViewProps<MediaAudioState>) {
  const current = state ?? DEFAULT_STATE;
  const { media, audio, mic } = current;

  const [draftVolume, setDraftVolume] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [commitFlipSeq, setCommitFlipSeq] = useState(0);
  const [loadedArtUrl, setLoadedArtUrl] = useState<string | null>(null);
  const loadedArtUrlRef = useRef<string | null>(null);
  const [optimisticPlaying, setOptimisticPlaying] = useState<boolean | null>(
    null,
  );
  const [optimisticMuted, setOptimisticMuted] = useState<boolean | null>(null);
  const [optimisticMicMuted, setOptimisticMicMuted] = useState<boolean | null>(
    null,
  );
  const sliderRef = useRef<HTMLInputElement | null>(null);
  const draftVolumeRef = useRef<number | null>(null);
  const isDraggingRef = useRef(false);
  const dragStartVolumeRef = useRef<number | null>(null);
  const lastSentAtRef = useRef<number>(0);
  const lastSentVolumeRef = useRef<number | null>(null);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const muteTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const micTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingVolumeRef = useRef<number | null>(null);
  const sliderBlockedRef = useRef(locked || !audio.available);
  sliderBlockedRef.current = locked || !audio.available;
  const sliderCommitRef = useRef<(value: number) => void>(() => {});
  const playSeqRef = useRef(0);
  const muteSeqRef = useRef(0);
  const micSeqRef = useRef(0);
  const playEpochRef = useRef(0);
  const muteEpochRef = useRef(0);
  const micEpochRef = useRef(0);
  const playPendingFlipsRef = useRef(0);
  const mutePendingFlipsRef = useRef(0);
  const micPendingFlipsRef = useRef(0);
  const optimisticPlayingRef = useRef<boolean | null>(null);
  const optimisticMutedRef = useRef<boolean | null>(null);
  const optimisticMicMutedRef = useRef<boolean | null>(null);

  const artUrl = media.available ? media.artUrl : null;
  const activeCoverUrl = media.available ? loadedArtUrl : null;

  // Zero-blink album art preloader: keep the previous cover visible until the
  // next URL finishes loading, then swap atomically.
  useEffect(() => {
    if (!artUrl) {
      loadedArtUrlRef.current = null;
      setLoadedArtUrl(null);
      return;
    }
    if (artUrl === loadedArtUrlRef.current) {
      return;
    }
    if (typeof Image === "undefined") {
      loadedArtUrlRef.current = artUrl;
      setLoadedArtUrl(artUrl);
      return;
    }

    let cancelled = false;
    const preloader = new Image();
    preloader.referrerPolicy = "no-referrer";
    preloader.decoding = "async";
    preloader.onload = () => {
      if (cancelled) return;
      loadedArtUrlRef.current = artUrl;
      setLoadedArtUrl(artUrl);
    };
    preloader.onerror = () => {
      if (cancelled) return;
      loadedArtUrlRef.current = null;
      setLoadedArtUrl(null);
    };
    preloader.src = artUrl;
    if (preloader.complete && preloader.naturalWidth > 0) {
      loadedArtUrlRef.current = artUrl;
      setLoadedArtUrl(artUrl);
    }

    return () => {
      cancelled = true;
      preloader.onload = null;
      preloader.onerror = null;
    };
  }, [artUrl]);

  const clearPlayOptimistic = () => {
    if (playTimeoutRef.current) {
      clearTimeout(playTimeoutRef.current);
      playTimeoutRef.current = null;
    }
    playEpochRef.current += 1;
    playPendingFlipsRef.current = 0;
    optimisticPlayingRef.current = null;
    setOptimisticPlaying(null);
  };

  const clearMuteOptimistic = () => {
    if (muteTimeoutRef.current) {
      clearTimeout(muteTimeoutRef.current);
      muteTimeoutRef.current = null;
    }
    muteEpochRef.current += 1;
    mutePendingFlipsRef.current = 0;
    optimisticMutedRef.current = null;
    setOptimisticMuted(null);
  };

  const clearMicOptimistic = () => {
    if (micTimeoutRef.current) {
      clearTimeout(micTimeoutRef.current);
      micTimeoutRef.current = null;
    }
    micEpochRef.current += 1;
    micPendingFlipsRef.current = 0;
    optimisticMicMutedRef.current = null;
    setOptimisticMicMuted(null);
  };

  const clearSliderDraft = () => {
    if (throttleTimerRef.current) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    pendingVolumeRef.current = null;
    dragStartVolumeRef.current = null;
    lastSentVolumeRef.current = null;
    isDraggingRef.current = false;
    setIsDragging(false);
    draftVolumeRef.current = null;
    setDraftVolume(null);
  };

  const armDraftSettle = () => {
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      draftVolumeRef.current = null;
      lastSentVolumeRef.current = null;
      setDraftVolume(null);
    }, DRAFT_SETTLE_MS);
  };

  useEffect(() => {
    return () => {
      if (throttleTimerRef.current) clearTimeout(throttleTimerRef.current);
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
      if (playTimeoutRef.current) clearTimeout(playTimeoutRef.current);
      if (muteTimeoutRef.current) clearTimeout(muteTimeoutRef.current);
      if (micTimeoutRef.current) clearTimeout(micTimeoutRef.current);
    };
  }, []);

  // Once the Host confirms the drafted volume (and no drag or throttled send is
  // still active), clear local draft state.
  useEffect(() => {
    if (
      !isDragging &&
      !isDraggingRef.current &&
      pendingVolumeRef.current === null &&
      throttleTimerRef.current === null &&
      draftVolume !== null &&
      audio.volumePercent === draftVolume
    ) {
      draftVolumeRef.current = null;
      lastSentVolumeRef.current = null;
      setDraftVolume(null);
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    }
  }, [audio.volumePercent, draftVolume, isDragging]);

  const bridgePlaying = media.available && media.status === "Playing";
  const bridgeOutputMuted = audio.available && audio.muted;
  const bridgeMicMuted = mic.available && mic.muted;

  const prevBridgePlayingRef = useRef(bridgePlaying);
  const prevBridgeOutputMutedRef = useRef(bridgeOutputMuted);
  const prevBridgeMicMutedRef = useRef(bridgeMicMuted);
  const prevMediaIdentityRef = useRef<{
    player: string | undefined;
    trackId: string | null | undefined;
  }>({
    player: media.player,
    trackId: media.trackId,
  });

  // Clear optimisticPlaying whenever active player or track identity changes so
  // optimistic status from one player/track never bleeds onto another.
  useEffect(() => {
    const prev = prevMediaIdentityRef.current;
    if (prev.player !== media.player || prev.trackId !== media.trackId) {
      prevMediaIdentityRef.current = {
        player: media.player,
        trackId: media.trackId,
      };
      clearPlayOptimistic();
    }
  }, [media.player, media.trackId]);

  // Clear optimistic overrides ONLY when unavailable, all in-flight flips have
  // settled to match Bridge, locked, action_ack.ok === false, or safety timeout expires.
  useEffect(() => {
    const prev = prevBridgePlayingRef.current;
    prevBridgePlayingRef.current = bridgePlaying;
    const bridgeChanged = prev !== bridgePlaying;

    if (optimisticPlaying === null) {
      playPendingFlipsRef.current = 0;
      return;
    }
    if (!media.available) {
      clearPlayOptimistic();
      return;
    }
    if (bridgeChanged && playPendingFlipsRef.current > 0) {
      playPendingFlipsRef.current -= 1;
    }
    if (
      playPendingFlipsRef.current === 0 &&
      bridgePlaying === optimisticPlaying
    ) {
      clearPlayOptimistic();
    }
  }, [media.available, bridgePlaying, optimisticPlaying]);

  useEffect(() => {
    const prev = prevBridgeOutputMutedRef.current;
    prevBridgeOutputMutedRef.current = bridgeOutputMuted;
    const bridgeChanged = prev !== bridgeOutputMuted;

    if (optimisticMuted === null) {
      mutePendingFlipsRef.current = 0;
      return;
    }
    if (!audio.available) {
      clearMuteOptimistic();
      return;
    }
    if (bridgeChanged && mutePendingFlipsRef.current > 0) {
      mutePendingFlipsRef.current -= 1;
    }
    if (
      mutePendingFlipsRef.current === 0 &&
      bridgeOutputMuted === optimisticMuted
    ) {
      clearMuteOptimistic();
    }
  }, [audio.available, bridgeOutputMuted, optimisticMuted]);

  useEffect(() => {
    const prev = prevBridgeMicMutedRef.current;
    prevBridgeMicMutedRef.current = bridgeMicMuted;
    const bridgeChanged = prev !== bridgeMicMuted;

    if (optimisticMicMuted === null) {
      micPendingFlipsRef.current = 0;
      return;
    }
    if (!mic.available) {
      clearMicOptimistic();
      return;
    }
    if (bridgeChanged && micPendingFlipsRef.current > 0) {
      micPendingFlipsRef.current -= 1;
    }
    if (
      micPendingFlipsRef.current === 0 &&
      bridgeMicMuted === optimisticMicMuted
    ) {
      clearMicOptimistic();
    }
  }, [mic.available, bridgeMicMuted, optimisticMicMuted]);

  useEffect(() => {
    if (locked) {
      clearPlayOptimistic();
      clearMuteOptimistic();
      clearMicOptimistic();
    }
  }, [locked]);

  useEffect(() => {
    if (locked || !audio.available) {
      clearSliderDraft();
    }
  }, [locked, audio.available]);

  const sendVolumeThrottled = (value: number) => {
    if (sliderBlockedRef.current) return;
    const now = Date.now();
    const elapsed = now - lastSentAtRef.current;
    pendingVolumeRef.current = value;

    if (elapsed >= SLIDER_THROTTLE_MS) {
      lastSentAtRef.current = now;
      lastSentVolumeRef.current = value;
      pendingVolumeRef.current = null;
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      sendAction("setVolume", { volumePercent: value });
      return;
    }

    if (!throttleTimerRef.current) {
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        if (sliderBlockedRef.current) {
          pendingVolumeRef.current = null;
          return;
        }
        if (pendingVolumeRef.current !== null) {
          const next = pendingVolumeRef.current;
          pendingVolumeRef.current = null;
          lastSentAtRef.current = Date.now();
          lastSentVolumeRef.current = next;
          sendAction("setVolume", { volumePercent: next });
        }
      }, SLIDER_THROTTLE_MS - elapsed);
    }
  };

  const commitSliderValue = (next: number) => {
    if (sliderBlockedRef.current) {
      clearSliderDraft();
      return;
    }
    isDraggingRef.current = false;
    setIsDragging(false);
    const startVol = dragStartVolumeRef.current;
    dragStartVolumeRef.current = null;
    if (startVol !== null && next !== startVol) {
      setCommitFlipSeq((seq) => seq + 1);
    }
    if (throttleTimerRef.current) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    const hadPending = pendingVolumeRef.current !== null;
    pendingVolumeRef.current = null;
    draftVolumeRef.current = next;
    setDraftVolume(next);
    if (hadPending || lastSentVolumeRef.current !== next) {
      lastSentAtRef.current = Date.now();
      lastSentVolumeRef.current = next;
      sendAction("setVolume", { volumePercent: next });
    }
    armDraftSettle();
  };

  sliderCommitRef.current = commitSliderValue;

  // Attach native DOM "change" listener via ref so preact/compat cannot rewrite
  // JSX onChange into oninputCapture on <input type="range">.
  useLayoutEffect(() => {
    const el = sliderRef.current;
    if (!el) return;
    const onNativeChange = (e: Event) => {
      const target = e.currentTarget as HTMLInputElement | null;
      if (!target) return;
      const next = Number.parseInt(target.value, 10);
      if (Number.isNaN(next)) return;
      sliderCommitRef.current(next);
    };
    el.addEventListener("change", onNativeChange);
    return () => {
      el.removeEventListener("change", onNativeChange);
    };
  }, []);

  const handleSliderPointerDown = () => {
    if (sliderBlockedRef.current) return;
    dragStartVolumeRef.current = draftVolumeRef.current ?? audio.volumePercent;
    lastSentVolumeRef.current = null;
    isDraggingRef.current = true;
    setIsDragging(true);
  };

  const handleSliderPointerEnd = () => {
    if (!isDraggingRef.current && pendingVolumeRef.current === null) {
      return;
    }
    const commitVal = draftVolumeRef.current;
    if (commitVal !== null) {
      commitSliderValue(commitVal);
      return;
    }
    isDraggingRef.current = false;
    setIsDragging(false);
    dragStartVolumeRef.current = null;
  };

  const handleSliderPointerCancel = () => {
    if (throttleTimerRef.current) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    pendingVolumeRef.current = null;
    isDraggingRef.current = false;
    setIsDragging(false);
    const startVol = dragStartVolumeRef.current;
    dragStartVolumeRef.current = null;
    const currentDraft = draftVolumeRef.current;
    if (startVol !== null && currentDraft !== null && currentDraft !== startVol) {
      setCommitFlipSeq((seq) => seq + 1);
    }
    if (lastSentVolumeRef.current === null) {
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      draftVolumeRef.current = null;
      setDraftVolume(null);
    } else if (currentDraft !== null) {
      armDraftSettle();
    }
  };

  const handleSliderInput = (e: JSX.TargetedEvent<HTMLInputElement>) => {
    if (sliderBlockedRef.current) return;
    const next = Number.parseInt(e.currentTarget.value, 10);
    if (Number.isNaN(next)) return;
    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    draftVolumeRef.current = next;
    setDraftVolume(next);
    sendVolumeThrottled(next);
  };

  const isPlaying =
    optimisticPlaying !== null ? optimisticPlaying : bridgePlaying;
  const effectiveMediaStatus = !media.available
    ? "Idle"
    : optimisticPlaying !== null
      ? optimisticPlaying
        ? "Playing"
        : "Paused"
      : media.status;
  const statusUpper = media.available
    ? effectiveMediaStatus.toUpperCase()
    : "IDLE";
  const statusClass = media.available
    ? `media-status-${effectiveMediaStatus.toLowerCase()}`
    : "media-status-idle";

  const trackTitle =
    media.available && media.title.length > 0
      ? media.title
      : media.available
        ? "Unknown Track"
        : "No Media Playing";

  const trackArtist =
    media.available && media.artist.length > 0
      ? media.artist
      : media.available && media.album
        ? media.album
        : media.available
          ? "Active player"
          : "Idle — waiting for playerctl";

  const hasMultiplePlayers = (media.players?.length ?? 0) > 1;
  const displayVolume = draftVolume ?? audio.volumePercent;
  const sliderFillPct = Math.max(0, Math.min(100, displayVolume));
  const outputMuted =
    optimisticMuted !== null ? optimisticMuted : bridgeOutputMuted;
  const micMuted =
    mic.available &&
    (optimisticMicMuted !== null ? optimisticMicMuted : bridgeMicMuted);
  const micLive = mic.available && !micMuted;
  const micDeviceName = mic.available
    ? mic.deviceName?.trim() || undefined
    : undefined;

  const handlePlayPause = () => {
    const seq = ++playSeqRef.current;
    const epoch = playEpochRef.current;
    if (playTimeoutRef.current) {
      clearTimeout(playTimeoutRef.current);
      playTimeoutRef.current = null;
    }
    if (!locked && media.available) {
      const currentPlaying =
        optimisticPlayingRef.current !== null
          ? optimisticPlayingRef.current
          : bridgePlaying;
      const nextPlaying = !currentPlaying;
      playPendingFlipsRef.current += 1;
      optimisticPlayingRef.current = nextPlaying;
      setOptimisticPlaying(nextPlaying);
      playTimeoutRef.current = setTimeout(() => {
        playTimeoutRef.current = null;
        if (playSeqRef.current === seq) {
          clearPlayOptimistic();
        }
      }, OPTIMISTIC_TIMEOUT_MS);
    }
    void sendAction("playPause")
      .then((res) => {
        if (!res.ok && playEpochRef.current === epoch) {
          if (playSeqRef.current === seq) {
            clearPlayOptimistic();
          } else if (playPendingFlipsRef.current > 0) {
            playPendingFlipsRef.current -= 1;
          }
        }
      })
      .catch(() => {
        if (playEpochRef.current === epoch) {
          if (playSeqRef.current === seq) {
            clearPlayOptimistic();
          } else if (playPendingFlipsRef.current > 0) {
            playPendingFlipsRef.current -= 1;
          }
        }
      });
  };

  const handleToggleMute = () => {
    const seq = ++muteSeqRef.current;
    const epoch = muteEpochRef.current;
    if (muteTimeoutRef.current) {
      clearTimeout(muteTimeoutRef.current);
      muteTimeoutRef.current = null;
    }
    if (!locked && audio.available) {
      const currentMuted =
        optimisticMutedRef.current !== null
          ? optimisticMutedRef.current
          : bridgeOutputMuted;
      const nextMuted = !currentMuted;
      mutePendingFlipsRef.current += 1;
      optimisticMutedRef.current = nextMuted;
      setOptimisticMuted(nextMuted);
      muteTimeoutRef.current = setTimeout(() => {
        muteTimeoutRef.current = null;
        if (muteSeqRef.current === seq) {
          clearMuteOptimistic();
        }
      }, OPTIMISTIC_TIMEOUT_MS);
    }
    void sendAction("toggleMute")
      .then((res) => {
        if (!res.ok && muteEpochRef.current === epoch) {
          if (muteSeqRef.current === seq) {
            clearMuteOptimistic();
          } else if (mutePendingFlipsRef.current > 0) {
            mutePendingFlipsRef.current -= 1;
          }
        }
      })
      .catch(() => {
        if (muteEpochRef.current === epoch) {
          if (muteSeqRef.current === seq) {
            clearMuteOptimistic();
          } else if (mutePendingFlipsRef.current > 0) {
            mutePendingFlipsRef.current -= 1;
          }
        }
      });
  };

  const handleToggleMicMute = () => {
    const seq = ++micSeqRef.current;
    const epoch = micEpochRef.current;
    if (micTimeoutRef.current) {
      clearTimeout(micTimeoutRef.current);
      micTimeoutRef.current = null;
    }
    if (!locked && mic.available) {
      const currentMicMuted =
        optimisticMicMutedRef.current !== null
          ? optimisticMicMutedRef.current
          : bridgeMicMuted;
      const nextMicMuted = !currentMicMuted;
      micPendingFlipsRef.current += 1;
      optimisticMicMutedRef.current = nextMicMuted;
      setOptimisticMicMuted(nextMicMuted);
      micTimeoutRef.current = setTimeout(() => {
        micTimeoutRef.current = null;
        if (micSeqRef.current === seq) {
          clearMicOptimistic();
        }
      }, OPTIMISTIC_TIMEOUT_MS);
    }
    void sendAction("toggleMicMute")
      .then((res) => {
        if (!res.ok && micEpochRef.current === epoch) {
          if (micSeqRef.current === seq) {
            clearMicOptimistic();
          } else if (micPendingFlipsRef.current > 0) {
            micPendingFlipsRef.current -= 1;
          }
        }
      })
      .catch(() => {
        if (micEpochRef.current === epoch) {
          if (micSeqRef.current === seq) {
            clearMicOptimistic();
          } else if (micPendingFlipsRef.current > 0) {
            micPendingFlipsRef.current -= 1;
          }
        }
      });
  };

  const coverTap = useInstantTap(handlePlayPause);
  const switchPlayerTap = useInstantTap(() => {
    clearPlayOptimistic();
    void sendAction("switchPlayer");
  });
  const playPauseTap = useInstantTap(handlePlayPause);
  const prevHold = useHoldSeek(
    () => {
      void sendAction("previous");
    },
    () => {
      void sendAction("seek", { deltaSeconds: -10 });
    },
  );
  const nextHold = useHoldSeek(
    () => {
      void sendAction("next");
    },
    () => {
      void sendAction("seek", { deltaSeconds: 10 });
    },
  );
  const handleSeekPosition = useCallback(
    (positionSeconds: number) => {
      void sendAction("setPosition", { positionSeconds });
    },
    [sendAction],
  );

  const muteTap = useInstantTap(handleToggleMute);
  const volDownTap = useInstantTap(() => {
    clearSliderDraft();
    void sendAction("adjustVolume", { delta: -5 });
  });
  const volUpTap = useInstantTap(() => {
    clearSliderDraft();
    void sendAction("adjustVolume", { delta: 5 });
  });
  const micMuteTap = useInstantTap(handleToggleMicMute);

  const micClass = [
    "media-mic-btn",
    micLive
      ? "media-mic-live"
      : micMuted
        ? "media-mic-muted"
        : "media-mic-unavailable",
    micDeviceName ? "media-mic-has-device" : "",
    locked ? "media-control-locked" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const micLabel = micLive
    ? "MIC LIVE"
    : micMuted
      ? "MIC MUTED"
      : "MIC UNAVAILABLE";

  const micSubLabel = micLive
    ? "TAP TO MUTE"
    : micMuted
      ? "TAP TO UNMUTE"
      : "NO INPUT";

  const micAriaLabel = micLive
    ? micDeviceName
      ? `Microphone ${micDeviceName} is live — tap to mute`
      : "Microphone is live — tap to mute"
    : micMuted
      ? micDeviceName
        ? `Microphone ${micDeviceName} is muted — tap to unmute`
        : "Microphone is muted — tap to unmute"
      : "Toggle microphone mute";

  const micTitleBase = micDeviceName
    ? `${micDeviceName} — ${micLabel} (${micSubLabel})`
    : `${micLabel} — ${micSubLabel}`;
  const micTitle = locked ? `${micTitleBase} (Host locked)` : micTitleBase;

  const coverAriaLabel = media.available
    ? isPlaying
      ? `Pause ${trackTitle}`
      : `Resume ${trackTitle}`
    : "Play or pause media";
  const coverTitle = locked
    ? `${isPlaying ? "Pause" : "Play"} (Host locked)`
    : media.available
      ? isPlaying
        ? "Tap cover to pause"
        : "Tap cover to play"
      : "No media playing";

  return (
    <div class="widget-media-audio-shell">
      <div class="widget-card-header media-card-header">
        <span class="widget-card-title">
          {config?.title ?? config?.id ?? "Media & Audio"}
        </span>
        <div class="media-status-row">
          <SplitFlapCard
            className="media-status-badge"
            toneClass={statusClass}
            dotClass="media-status-dot"
            value={statusUpper}
          />
          {media.available &&
            media.player &&
            (hasMultiplePlayers ? (
              <button
                type="button"
                class={`media-player-pill ${locked ? "media-control-locked" : ""}`}
                aria-label="Switch active media player"
                title={
                  locked
                    ? `${media.player} (Host locked)`
                    : `Switch active player (${media.players!.join(", ")})`
                }
                {...switchPlayerTap}
              >
                <span class="media-player-pill-label">{media.player}</span>
                <span class="media-player-pill-icon" aria-hidden="true">
                  ↻
                </span>
              </button>
            ) : (
              <span class="media-player-name">{media.player}</span>
            ))}
        </div>
      </div>

      <div class="widget-card-body">
        <div class={`widget-media-audio ${locked ? "media-audio-locked" : ""}`}>
          {/* Section 1: Album Cover Art + Now Playing + Transport + Interactive Scrubber */}
          <div class="media-now-playing">
            {activeCoverUrl && (
              <img
                class="media-ambient-backdrop"
                src={activeCoverUrl}
                alt=""
                aria-hidden="true"
                loading="eager"
                decoding="async"
                referrerPolicy="no-referrer"
              />
            )}

            <div class="media-now-playing-main">
              <button
                type="button"
                class={`media-cover-wrap ${!media.available ? "media-cover-idle" : ""} ${locked ? "media-control-locked" : ""}`}
                aria-label={coverAriaLabel}
                aria-pressed={isPlaying}
                title={coverTitle}
                {...coverTap}
              >
                {activeCoverUrl ? (
                  <img
                    class="media-cover-img"
                    src={activeCoverUrl}
                    alt=""
                    loading="eager"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    onError={() => {
                      if (activeCoverUrl === artUrl) {
                        loadedArtUrlRef.current = null;
                        setLoadedArtUrl(null);
                      }
                    }}
                  />
                ) : (
                  <div class="media-cover-placeholder">
                    <BoardIcon name="music" size={26} class="media-cover-icon" />
                  </div>
                )}
                {media.available && !isPlaying && (
                  <span class="media-cover-play-badge" aria-hidden="true">
                    <BoardIcon name="play" size={14} />
                  </span>
                )}
              </button>

              <div class="media-track-right">
                <div class="media-track-info">
                  <div
                    class={`media-track-title ${!media.available ? "media-track-title-idle" : ""}`}
                    title={trackTitle}
                  >
                    {trackTitle}
                  </div>
                  <div class="media-track-artist" title={trackArtist}>
                {trackArtist}
              </div>
            </div>

            <div
              class="media-transport"
              role="group"
              aria-label="Media transport"
            >
              <button
                type="button"
                class={`media-btn ${prevHold.seeking ? "media-btn-seeking" : ""} ${locked ? "media-control-locked" : ""}`}
                data-keycap="true"
                aria-label="Previous track (hold to rewind 10 seconds)"
                title={
                  locked
                    ? "Previous track (Host locked)"
                    : "Tap: previous track • Hold: -10s"
                }
                {...prevHold.handlers}
              >
                {prevHold.seeking ? (
                  <span class="media-seek-label">-10s</span>
                ) : (
                  <BoardIcon name="skip-back" size={17} />
                )}
              </button>
              <button
                type="button"
                class={`media-btn media-btn-primary ${isPlaying ? "media-btn-playing" : ""} ${locked ? "media-control-locked" : ""}`}
                data-keycap="true"
                aria-label={isPlaying ? "Pause" : "Play"}
                title={
                  locked
                    ? `${isPlaying ? "Pause" : "Play"} (Host locked)`
                    : isPlaying
                      ? "Pause"
                      : "Play"
                }
                {...playPauseTap}
              >
                <BoardIcon name={isPlaying ? "pause" : "play"} size={19} />
              </button>
              <button
                type="button"
                class={`media-btn ${nextHold.seeking ? "media-btn-seeking" : ""} ${locked ? "media-control-locked" : ""}`}
                data-keycap="true"
                aria-label="Next track (hold to forward 10 seconds)"
                title={
                  locked
                    ? "Next track (Host locked)"
                    : "Tap: next track • Hold: +10s"
                }
                {...nextHold.handlers}
              >
                {nextHold.seeking ? (
                  <span class="media-seek-label">+10s</span>
                ) : (
                  <BoardIcon name="skip-forward" size={17} />
                )}
              </button>
            </div>
          </div>
        </div>

        <MediaProgressBar
          media={media}
          isPlaying={isPlaying}
          locked={locked}
          onSeekPosition={handleSeekPosition}
        />
      </div>

      {/* Section 2 & 3: Output Audio Volume + Visual Mic Mute */}
      <div class="media-controls-row">
        <div class="media-audio-row" role="group" aria-label="Output volume">
          <button
            type="button"
            class={`media-btn media-mute-btn ${outputMuted ? "media-mute-active" : ""} ${locked ? "media-control-locked" : ""}`}
            data-keycap="true"
            aria-label={outputMuted ? "Unmute output" : "Mute output"}
            aria-pressed={outputMuted}
            title={
              locked
                ? "Toggle output mute (Host locked)"
                : outputMuted
                  ? "Unmute output"
                  : "Mute output"
            }
            {...muteTap}
          >
            <BoardIcon
              name={outputMuted || displayVolume === 0 ? "volume-x" : "volume-2"}
              size={18}
            />
          </button>

          <button
            type="button"
            class={`media-btn media-step-btn ${locked ? "media-control-locked" : ""}`}
            data-keycap="true"
            aria-label="Decrease volume by 5 percent"
            title={locked ? "Volume down (Host locked)" : "Volume -5%"}
            {...volDownTap}
          >
            <BoardIcon name="minus" size={16} />
          </button>

          <div
            class={`media-slider-wrap ${outputMuted ? "media-slider-muted" : ""}`}
            style={{ "--volume-pct": `${sliderFillPct}%` } as JSX.CSSProperties}
          >
            <input
              ref={sliderRef}
              type="range"
              class="media-slider"
              min={0}
              max={100}
              step={1}
              value={Math.min(100, displayVolume)}
              disabled={locked || !audio.available}
              aria-label="Output volume percentage"
              aria-valuetext={
                audio.available
                  ? `${displayVolume}%${outputMuted ? " muted" : ""}`
                  : "Unavailable"
              }
              onPointerDown={handleSliderPointerDown}
              onPointerUp={handleSliderPointerEnd}
              onPointerCancel={handleSliderPointerCancel}
              onBlur={handleSliderPointerEnd}
              onInput={handleSliderInput}
            />
          </div>

          <button
            type="button"
            class={`media-btn media-step-btn ${locked ? "media-control-locked" : ""}`}
            data-keycap="true"
            aria-label="Increase volume by 5 percent"
            title={locked ? "Volume up (Host locked)" : "Volume +5%"}
            {...volUpTap}
          >
            <BoardIcon name="plus" size={16} />
          </button>

          <SplitFlapCard
            className="media-volume-readout"
            toneClass={outputMuted ? "media-volume-readout-muted" : undefined}
            value={audio.available ? `${displayVolume}%` : "—"}
            flipKey={`${audio.available ? `${displayVolume}%` : "—"}|${outputMuted ? "muted" : "live"}|${commitFlipSeq}`}
            suppressFlip={isDragging}
            aria-live="polite"
          />
        </div>

        <button
          type="button"
          class={micClass}
          aria-pressed={micMuted}
          aria-label={micAriaLabel}
          title={micTitle}
          {...micMuteTap}
        >
          <span class="media-mic-left">
            <span class="media-mic-lamp" aria-hidden="true" />
            <BoardIcon name={micLive ? "mic" : "mic-off"} size={18} />
            <span class="media-mic-text">
              <span class="media-mic-label">{micLabel}</span>
              {micDeviceName && (
                <span class="media-mic-device">{micDeviceName}</span>
              )}
            </span>
          </span>
          <span class="media-mic-hint">{micSubLabel}</span>
        </button>
      </div>
        </div>
      </div>
    </div>
  );
});
