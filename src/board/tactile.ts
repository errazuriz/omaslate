import { useRef } from "preact/hooks";

export interface InstantPointerDownEvent {
  pointerType?: string;
  button?: number;
  isPrimary?: boolean;
  preventDefault(): void;
}

export interface InstantClickEvent {
  detail?: number;
  preventDefault(): void;
}

export interface InstantTapOptions {
  disabled?: boolean | (() => boolean);
  now?: () => number;
  dedupeMs?: number;
}

export interface InstantTapHandlers {
  onPointerDown: (e: InstantPointerDownEvent) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onClick: (e: InstantClickEvent) => void;
}

const DEFAULT_DEDUPE_MS = 750;
const POINTER_CLICK_MAX_DELAY_MS = 5000;

function defaultNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Fires immediately on pointerdown for zero-delay touch/mouse actuation while
 * suppressing the trailing synthetic click and preserving keyboard Enter/Space.
 *
 * Touch safety: apply ONLY to non-scrollable primary controls (never scrollable
 * list rows such as T3LiveWidget, SnippetsWidget, or .sw-devices-list).
 */
export function createInstantTapHandlers(
  onTrigger: () => void,
  options?: InstantTapOptions,
): InstantTapHandlers {
  const now = options?.now ?? defaultNow;
  const dedupeMs = options?.dedupeMs ?? DEFAULT_DEDUPE_MS;
  let lastPointerDownAt = Number.NEGATIVE_INFINITY;
  let lastPointerEndAt = Number.NEGATIVE_INFINITY;

  const isDisabled = (): boolean =>
    typeof options?.disabled === "function"
      ? options.disabled()
      : Boolean(options?.disabled);

  return {
    onPointerDown(e: InstantPointerDownEvent) {
      if (isDisabled()) return;
      if (e.isPrimary === false) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      lastPointerDownAt = now();
      onTrigger();
    },
    onPointerUp() {
      lastPointerEndAt = now();
    },
    onPointerCancel() {
      lastPointerEndAt = now();
    },
    onClick(e: InstantClickEvent) {
      if (isDisabled()) return;
      const current = now();
      const latestPointerAt = Math.max(lastPointerDownAt, lastPointerEndAt);
      const isTrailingPointerClick =
        e.detail !== undefined &&
        e.detail > 0 &&
        lastPointerDownAt !== Number.NEGATIVE_INFINITY &&
        current - lastPointerDownAt < POINTER_CLICK_MAX_DELAY_MS;
      if (isTrailingPointerClick || current - latestPointerAt < dedupeMs) {
        e.preventDefault();
        return;
      }
      onTrigger();
    },
  };
}

/**
 * Persistent Preact hook wrapper around createInstantTapHandlers so the
 * pointerdown dedupe timestamp survives immediate optimistic re-renders
 * between pointerdown and the browser's synthetic click.
 */
export function useInstantTap(
  onTrigger: () => void,
  options?: { disabled?: boolean; dedupeMs?: number },
): InstantTapHandlers {
  const stateRef = useRef<{
    trigger: () => void;
    disabled: boolean;
    handlers: InstantTapHandlers | null;
  }>({
    trigger: onTrigger,
    disabled: Boolean(options?.disabled),
    handlers: null,
  });

  stateRef.current.trigger = onTrigger;
  stateRef.current.disabled = Boolean(options?.disabled);

  if (!stateRef.current.handlers) {
    stateRef.current.handlers = createInstantTapHandlers(
      () => stateRef.current.trigger(),
      {
        disabled: () => stateRef.current.disabled,
        dedupeMs: options?.dedupeMs,
      },
    );
  }

  return stateRef.current.handlers;
}

/**
 * Keyed persistent tap handler registry for dynamic lists of non-scrollable
 * controls (e.g., Macropad keycaps, TopBar drawer toggle pills).
 */
export function useKeyedInstantTap(
  dedupeMs?: number,
): (key: string, onTrigger: () => void, disabled?: boolean) => InstantTapHandlers {
  const mapRef = useRef(
    new Map<
      string,
      {
        trigger: () => void;
        disabled: boolean;
        handlers: InstantTapHandlers;
      }
    >(),
  );

  return (key: string, onTrigger: () => void, disabled = false): InstantTapHandlers => {
    let entry = mapRef.current.get(key);
    if (!entry) {
      const next = {
        trigger: onTrigger,
        disabled,
        handlers: null as unknown as InstantTapHandlers,
      };
      next.handlers = createInstantTapHandlers(() => next.trigger(), {
        disabled: () => next.disabled,
        dedupeMs,
      });
      mapRef.current.set(key, next);
      entry = next;
    } else {
      entry.trigger = onTrigger;
      entry.disabled = disabled;
    }
    return entry.handlers;
  };
}
