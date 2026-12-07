import type { RefObject } from "preact";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";

export interface CanvasTransform {
  tx: number;
  ty: number;
  scale: number;
}

export interface CanvasSize {
  width: number;
  height: number;
}

export interface CanvasPoint {
  x: number;
  y: number;
}

export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_MIN_SCALE = 0.25;
export const DEFAULT_MAX_SCALE = 6;
const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_MAX_DRIFT_PX = 18;
const DOUBLE_TAP_MAX_DIST_PX = 36;
const ANIMATE_DURATION_MS = 220;

export function clampScale(
  scale: number,
  min = DEFAULT_MIN_SCALE,
  max = DEFAULT_MAX_SCALE,
): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  if (!Number.isFinite(scale)) {
    return Math.max(lo, Math.min(hi, 1));
  }
  return Math.max(lo, Math.min(hi, scale));
}

export function computeFitTransform(
  viewport: CanvasSize,
  content: CanvasSize,
  padding = 24,
): CanvasTransform {
  if (
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    !Number.isFinite(content.width) ||
    !Number.isFinite(content.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    content.width <= 0 ||
    content.height <= 0
  ) {
    return { tx: 0, ty: 0, scale: 1 };
  }

  const pad = Math.max(0, Number.isFinite(padding) ? padding : 0);
  const availW = Math.max(1, viewport.width - pad * 2);
  const availH = Math.max(1, viewport.height - pad * 2);
  const scale = clampScale(
    Math.min(availW / content.width, availH / content.height),
  );
  const tx = (viewport.width - content.width * scale) / 2;
  const ty = (viewport.height - content.height * scale) / 2;
  return { tx, ty, scale };
}

export function computeCenterTransform(
  viewport: CanvasSize,
  content: CanvasSize,
  scale = 1,
): CanvasTransform {
  const s = clampScale(scale);
  if (
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    content.width <= 0 ||
    content.height <= 0
  ) {
    return { tx: 0, ty: 0, scale: s };
  }
  return {
    tx: (viewport.width - content.width * s) / 2,
    ty: (viewport.height - content.height * s) / 2,
    scale: s,
  };
}

export function computeZoomToRectTransform(
  viewport: CanvasSize,
  rect: CanvasRect,
  padding = 48,
): CanvasTransform {
  if (
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    rect.width <= 0 ||
    rect.height <= 0
  ) {
    return { tx: 0, ty: 0, scale: 1 };
  }
  const pad = Math.max(0, padding);
  const availW = Math.max(1, viewport.width - pad * 2);
  const availH = Math.max(1, viewport.height - pad * 2);
  const scale = clampScale(
    Math.min(availW / rect.width, availH / rect.height),
    DEFAULT_MIN_SCALE,
    4,
  );
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  return {
    tx: viewport.width / 2 - cx * scale,
    ty: viewport.height / 2 - cy * scale,
    scale,
  };
}

export function applyFocalZoom(
  current: CanvasTransform,
  nextScale: number,
  focal: CanvasPoint,
): CanvasTransform {
  const scale = clampScale(nextScale);
  if (!Number.isFinite(current.scale) || current.scale <= 0) {
    return { tx: current.tx, ty: current.ty, scale };
  }
  const contentX = (focal.x - current.tx) / current.scale;
  const contentY = (focal.y - current.ty) / current.scale;
  return {
    tx: focal.x - contentX * scale,
    ty: focal.y - contentY * scale,
    scale,
  };
}

export function computePinchStep(
  prevA: CanvasPoint,
  prevB: CanvasPoint,
  nextA: CanvasPoint,
  nextB: CanvasPoint,
  currentTransform: CanvasTransform,
): CanvasTransform {
  const prevMid: CanvasPoint = {
    x: (prevA.x + prevB.x) / 2,
    y: (prevA.y + prevB.y) / 2,
  };
  const nextMid: CanvasPoint = {
    x: (nextA.x + nextB.x) / 2,
    y: (nextA.y + nextB.y) / 2,
  };
  const dx = nextMid.x - prevMid.x;
  const dy = nextMid.y - prevMid.y;

  const prevDist = Math.hypot(prevB.x - prevA.x, prevB.y - prevA.y);
  const nextDist = Math.hypot(nextB.x - nextA.x, nextB.y - nextA.y);

  if (prevDist < 1e-6 || nextDist < 1e-6) {
    return {
      tx: currentTransform.tx + dx,
      ty: currentTransform.ty + dy,
      scale: currentTransform.scale,
    };
  }

  const zoomed = applyFocalZoom(
    currentTransform,
    currentTransform.scale * (nextDist / prevDist),
    prevMid,
  );

  return {
    tx: zoomed.tx + dx,
    ty: zoomed.ty + dy,
    scale: zoomed.scale,
  };
}

export interface UseCanvasPanZoomOptions {
  viewportRef: RefObject<HTMLElement>;
  contentWidth: number;
  contentHeight: number;
  pageKey: string | null;
}

export interface UseCanvasPanZoomResult {
  transform: CanvasTransform;
  isAnimating: boolean;
  fit: () => void;
  resetOneToOne: () => void;
  zoomToRect: (rect: CanvasRect, padding?: number) => void;
}

function readViewportSize(el: HTMLElement | null): CanvasSize {
  if (!el) return { width: 0, height: 0 };
  const rect = el.getBoundingClientRect();
  return { width: rect.width, height: rect.height };
}

function toViewportPoint(
  el: HTMLElement,
  clientX: number,
  clientY: number,
): CanvasPoint {
  const rect = el.getBoundingClientRect();
  return {
    x: clientX - rect.left,
    y: clientY - rect.top,
  };
}

export function useCanvasPanZoom({
  viewportRef,
  contentWidth,
  contentHeight,
  pageKey,
}: UseCanvasPanZoomOptions): UseCanvasPanZoomResult {
  const [transform, setTransformState] = useState<CanvasTransform>({
    tx: 0,
    ty: 0,
    scale: 1,
  });
  const [isAnimating, setIsAnimating] = useState(false);

  const transformRef = useRef<CanvasTransform>(transform);
  const viewportSizeRef = useRef<CanvasSize>({ width: 0, height: 0 });
  const contentRef = useRef<CanvasSize>({
    width: contentWidth,
    height: contentHeight,
  });
  contentRef.current = { width: contentWidth, height: contentHeight };

  const lastFittedPageKeyRef = useRef<string | null>(null);
  const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAnimTimer = useCallback(() => {
    if (animTimerRef.current !== null) {
      clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
  }, []);

  const commitTransform = useCallback(
    (next: CanvasTransform, animate = false) => {
      transformRef.current = next;
      clearAnimTimer();
      if (animate) {
        setIsAnimating(true);
        animTimerRef.current = setTimeout(() => {
          animTimerRef.current = null;
          setIsAnimating(false);
        }, ANIMATE_DURATION_MS);
      } else {
        setIsAnimating(false);
      }
      setTransformState(next);
    },
    [clearAnimTimer],
  );

  const fit = useCallback(
    (animate = true) => {
      const viewport = readViewportSize(viewportRef.current);
      if (viewport.width > 0 && viewport.height > 0) {
        viewportSizeRef.current = viewport;
      }
      const next = computeFitTransform(viewport, contentRef.current);
      commitTransform(next, animate);
    },
    [viewportRef, commitTransform],
  );

  const fitAnimated = useCallback(() => fit(true), [fit]);

  const resetOneToOne = useCallback(() => {
    const viewport = readViewportSize(viewportRef.current);
    if (viewport.width > 0 && viewport.height > 0) {
      viewportSizeRef.current = viewport;
    }
    const next = computeCenterTransform(viewport, contentRef.current, 1);
    commitTransform(next, true);
  }, [viewportRef, commitTransform]);

  const zoomToRect = useCallback(
    (rect: CanvasRect, padding = 48) => {
      const viewport = readViewportSize(viewportRef.current);
      if (viewport.width > 0 && viewport.height > 0) {
        viewportSizeRef.current = viewport;
      }
      const next = computeZoomToRectTransform(viewport, rect, padding);
      commitTransform(next, true);
    },
    [viewportRef, commitTransform],
  );

  // Derive the fitted transform purely from the cached viewportSizeRef (zero DOM layout
  // reads during render) whenever switching to a new pageKey whose viewport has already been
  // measured. Guarantees the first DOM commit has the exact fit transform with zero flash/jump.
  let effectiveTransform = transform;
  let effectiveAnimating = isAnimating;
  if (
    pageKey &&
    lastFittedPageKeyRef.current !== pageKey &&
    contentWidth > 0 &&
    contentHeight > 0
  ) {
    const viewport = viewportSizeRef.current;
    if (viewport.width > 0 && viewport.height > 0) {
      effectiveTransform = computeFitTransform(viewport, {
        width: contentWidth,
        height: contentHeight,
      });
      effectiveAnimating = false;
      transformRef.current = effectiveTransform;
    }
  }

  // Auto-fit ONLY on initial mount or when pageKey (boardId:pageId) changes.
  // Runs in useLayoutEffect (pre-paint) so no frame ever paints with a stale transform.
  // In-place rev updates on the same pageKey preserve the user's pan/zoom!
  useLayoutEffect(() => {
    const viewport = readViewportSize(viewportRef.current);
    if (viewport.width > 0 && viewport.height > 0) {
      viewportSizeRef.current = viewport;
    }
    if (!pageKey) {
      lastFittedPageKeyRef.current = null;
      return;
    }
    if (lastFittedPageKeyRef.current === pageKey) {
      return;
    }
    if (
      viewport.width > 0 &&
      viewport.height > 0 &&
      contentWidth > 0 &&
      contentHeight > 0
    ) {
      lastFittedPageKeyRef.current = pageKey;
      commitTransform(
        computeFitTransform(viewport, {
          width: contentWidth,
          height: contentHeight,
        }),
        false,
      );
    }
  }, [pageKey, contentWidth, contentHeight, viewportRef, commitTransform]);

  // Keep viewportSizeRef synced on resize, and complete initial fit if viewport wasn't laid out on mount.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const viewport = readViewportSize(el);
      if (viewport.width > 0 && viewport.height > 0) {
        viewportSizeRef.current = viewport;
      }
      if (!pageKey || lastFittedPageKeyRef.current === pageKey) return;
      const content = contentRef.current;
      if (
        viewport.width > 0 &&
        viewport.height > 0 &&
        content.width > 0 &&
        content.height > 0
      ) {
        lastFittedPageKeyRef.current = pageKey;
        commitTransform(computeFitTransform(viewport, content), false);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [viewportRef, pageKey, commitTransform]);

  // Cleanup animation timer on unmount
  useEffect(() => clearAnimTimer, [clearAnimTimer]);

  // Attach native Pointer Events, Wheel zoom, and Safari gesturestart/gesturechange guards
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const pointers = new Map<number, CanvasPoint>();
    let downStart: { id: number; pt: CanvasPoint; dragged: boolean } | null =
      null;
    let lastTap: { at: number; pt: CanvasPoint } | null = null;

    const handlePointerDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const pt = toViewportPoint(el, e.clientX, e.clientY);
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore if pointer capture is unsupported or rejected
      }
      pointers.set(e.pointerId, pt);
      clearAnimTimer();
      setIsAnimating(false);

      if (pointers.size === 1) {
        downStart = { id: e.pointerId, pt, dragged: false };
      } else {
        downStart = null;
        lastTap = null;
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (!pointers.has(e.pointerId)) return;
      const nextPt = toViewportPoint(el, e.clientX, e.clientY);

      if (pointers.size === 1) {
        const prevPt = pointers.get(e.pointerId)!;
        const dx = nextPt.x - prevPt.x;
        const dy = nextPt.y - prevPt.y;
        pointers.set(e.pointerId, nextPt);

        if (downStart && downStart.id === e.pointerId) {
          const drift = Math.hypot(
            nextPt.x - downStart.pt.x,
            nextPt.y - downStart.pt.y,
          );
          if (drift > DOUBLE_TAP_MAX_DRIFT_PX) {
            downStart.dragged = true;
          }
        }

        if (dx !== 0 || dy !== 0) {
          const cur = transformRef.current;
          commitTransform(
            { tx: cur.tx + dx, ty: cur.ty + dy, scale: cur.scale },
            false,
          );
        }
        return;
      }

      if (pointers.size >= 2) {
        const entries = Array.from(pointers.entries());
        const [idA, prevA] = entries[0]!;
        const [idB, prevB] = entries[1]!;
        const nextA = e.pointerId === idA ? nextPt : prevA;
        const nextB = e.pointerId === idB ? nextPt : prevB;
        pointers.set(e.pointerId, nextPt);

        const next = computePinchStep(
          prevA,
          prevB,
          nextA,
          nextB,
          transformRef.current,
        );
        commitTransform(next, false);
      }
    };

    const finishPointer = (e: PointerEvent, allowTap: boolean) => {
      const wasDown = pointers.has(e.pointerId);
      pointers.delete(e.pointerId);
      try {
        el.releasePointerCapture?.(e.pointerId);
      } catch {
        // Ignore
      }

      if (
        allowTap &&
        wasDown &&
        pointers.size === 0 &&
        downStart &&
        downStart.id === e.pointerId &&
        !downStart.dragged
      ) {
        const now = Date.now();
        const pt = toViewportPoint(el, e.clientX, e.clientY);
        if (
          lastTap &&
          now - lastTap.at <= DOUBLE_TAP_WINDOW_MS &&
          Math.hypot(pt.x - lastTap.pt.x, pt.y - lastTap.pt.y) <=
            DOUBLE_TAP_MAX_DIST_PX
        ) {
          lastTap = null;
          fit(true);
        } else {
          lastTap = { at: now, pt };
        }
      }
      if (pointers.size === 0) {
        downStart = null;
      }
    };

    const handlePointerUp = (e: PointerEvent) => finishPointer(e, true);
    const handlePointerCancel = (e: PointerEvent) => finishPointer(e, false);

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const focal = toViewportPoint(el, e.clientX, e.clientY);
      const sensitivity = e.ctrlKey ? 0.01 : 0.002;
      const factor = Math.exp(-e.deltaY * sensitivity);
      const cur = transformRef.current;
      commitTransform(applyFocalZoom(cur, cur.scale * factor, focal), false);
    };

    const preventSafariGesture = (e: Event) => {
      e.preventDefault();
    };

    el.addEventListener("pointerdown", handlePointerDown);
    el.addEventListener("pointermove", handlePointerMove);
    el.addEventListener("pointerup", handlePointerUp);
    el.addEventListener("pointercancel", handlePointerCancel);
    el.addEventListener("wheel", handleWheel, { passive: false });
    el.addEventListener("gesturestart", preventSafariGesture, {
      passive: false,
    });
    el.addEventListener("gesturechange", preventSafariGesture, {
      passive: false,
    });
    el.addEventListener("gestureend", preventSafariGesture, {
      passive: false,
    });

    return () => {
      el.removeEventListener("pointerdown", handlePointerDown);
      el.removeEventListener("pointermove", handlePointerMove);
      el.removeEventListener("pointerup", handlePointerUp);
      el.removeEventListener("pointercancel", handlePointerCancel);
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("gesturestart", preventSafariGesture);
      el.removeEventListener("gesturechange", preventSafariGesture);
      el.removeEventListener("gestureend", preventSafariGesture);
    };
  }, [viewportRef, clearAnimTimer, commitTransform, fit]);

  return {
    transform: effectiveTransform,
    isAnimating: effectiveAnimating,
    fit: fitAnimated,
    resetOneToOne,
    zoomToRect,
  };
}
