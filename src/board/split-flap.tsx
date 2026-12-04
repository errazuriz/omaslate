import type { JSX } from "preact";
import { memo } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";

export const FLAP_TOP_DURATION_MS = 145;
export const FLAP_BOTTOM_DELAY_MS = 140;
export const FLAP_BOTTOM_DURATION_MS = 175;
export const FLAP_STAGGER_MS = 25;
export const FLAP_SETTLE_BUFFER_MS = 45;

export interface FlapSlotState {
  readonly value: string;
  readonly prevValue: string;
  readonly flipId: number;
  readonly delayMs: number;
}

/**
 * Extracts the 6 positional digit slots (H1, H2, M1, M2, S1, S2) from a
 * formatted `HH:MM:SS` clock string, stripping separator colons.
 */
export function extractClockDigits(timeStr: string): string[] {
  const digits: string[] = [];
  for (let i = 0; i < timeStr.length; i++) {
    const ch = timeStr[i]!;
    if (ch !== ":") {
      digits.push(ch);
    }
  }
  return digits;
}

/**
 * Computes a per-slot boolean mask indicating which positional digits changed
 * between `prev` and `next`. Returns all `false` on initial mount (`prev === null`),
 * length mismatch, or unchanged readings.
 */
export function computeChangedDigitSlots(
  prev: readonly string[] | null,
  next: readonly string[],
): boolean[] {
  if (prev === null || prev.length !== next.length) {
    return next.map(() => false);
  }
  const mask: boolean[] = new Array(next.length);
  for (let i = 0; i < next.length; i++) {
    mask[i] = prev[i] !== next[i];
  }
  return mask;
}

export function createInitialFlapSlots(
  digits: readonly string[],
): FlapSlotState[] {
  return digits.map((digit) => ({
    value: digit,
    prevValue: digit,
    flipId: 0,
    delayMs: 0,
  }));
}

/**
 * Advances positional split-flap slot states from `prev` to `nextDigits`.
 * - On initial mount (`prev === null`), returns idle slots (`flipId: 0`).
 * - When no digits changed, returns the exact `prev` array reference.
 * - For changed slots, increments `flipId` and assigns a left-to-right cascade
 *   `delayMs` (`order * staggerMs`) while preserving exact object references
 *   for unchanged slots so `memo()` skips re-renders.
 */
export function advanceFlapSlots(
  prev: readonly FlapSlotState[] | null,
  nextDigits: readonly string[],
  staggerMs = FLAP_STAGGER_MS,
): FlapSlotState[] {
  if (prev === null || prev.length !== nextDigits.length) {
    return createInitialFlapSlots(nextDigits);
  }

  const prevDigits = prev.map((slot) => slot.value);
  const changedMask = computeChangedDigitSlots(prevDigits, nextDigits);
  if (!changedMask.some(Boolean)) {
    return prev as FlapSlotState[];
  }

  let changedOrder = 0;
  return prev.map((slot, index) => {
    if (!changedMask[index]) {
      return slot;
    }
    const delayMs = changedOrder * staggerMs;
    changedOrder += 1;
    return {
      value: nextDigits[index]!,
      prevValue: slot.value,
      flipId: slot.flipId + 1,
      delayMs,
    };
  });
}

/**
 * Determines whether a `SplitFlapCard` should mount its 4-layer mechanical
 * flip transition between `prevKey` and `nextKey`.
 * - Initial mount (`prevKey == null`) never flips.
 * - `suppressFlip === true` (e.g. continuous slider drag) suppresses flips.
 * - Identical keys never flip.
 */
export function shouldTriggerCardFlip(
  prevKey: string | null | undefined,
  nextKey: string,
  suppressFlip = false,
): boolean {
  if (suppressFlip || prevKey == null) {
    return false;
  }
  return prevKey !== nextKey;
}

export interface SplitFlapDigitProps {
  slot: FlapSlotState;
  slotIndex: number;
}

export const SplitFlapDigit = memo(function SplitFlapDigit({
  slot,
  slotIndex,
}: SplitFlapDigitProps) {
  const { value, prevValue, flipId, delayMs } = slot;
  const [settledFlipId, setSettledFlipId] = useState(flipId);
  const isFlipping = flipId > 0 && settledFlipId !== flipId;

  useEffect(() => {
    if (flipId === 0 || settledFlipId === flipId) return;
    const settleMs =
      delayMs +
      FLAP_BOTTOM_DELAY_MS +
      FLAP_BOTTOM_DURATION_MS +
      FLAP_SETTLE_BUFFER_MS;
    const timer = globalThis.setTimeout(() => {
      setSettledFlipId(flipId);
    }, settleMs);
    return () => globalThis.clearTimeout(timer);
  }, [flipId, delayMs, settledFlipId]);

  const flipStyle = isFlipping
    ? ({
        "--flap-delay": `${delayMs}ms`,
        "--flap-bottom-delay": `${delayMs + FLAP_BOTTOM_DELAY_MS}ms`,
      } as JSX.CSSProperties)
    : undefined;

  return (
    <span
      class={`clock-digit flap-digit flap-card${isFlipping ? " is-flipping" : ""}`}
      data-slot={slotIndex}
      style={flipStyle}
      aria-hidden="true"
    >
      <span class="flap-value">{value}</span>
      <span class="flap-half flap-top-next">
        <span class="flap-glyph">{value}</span>
      </span>
      <span class="flap-half flap-bottom-prev">
        <span class="flap-glyph">{isFlipping ? prevValue : value}</span>
      </span>
      {isFlipping && (
        <span key={`top-${flipId}`} class="flap-half flap-leaf-top">
          <span class="flap-glyph">{prevValue}</span>
          <span class="flap-shade" />
        </span>
      )}
      {isFlipping && (
        <span key={`bot-${flipId}`} class="flap-half flap-leaf-bottom">
          <span class="flap-glyph">{value}</span>
          <span class="flap-shade" />
        </span>
      )}
    </span>
  );
});

interface CardFlapState {
  value: string;
  toneClass: string | undefined;
  dotClass: string | undefined;
  flipKey: string;
  prevValue: string;
  prevToneClass: string | undefined;
  prevDotClass: string | undefined;
  flipId: number;
  delayMs: number;
}

export interface SplitFlapCardProps {
  value: string;
  toneClass?: string;
  flipKey?: string;
  suppressFlip?: boolean;
  delayMs?: number;
  dotClass?: string;
  className?: string;
  role?: JSX.AriaRole;
  "aria-live"?: "off" | "polite" | "assertive";
  "aria-label"?: string;
  title?: string;
}

function renderCardContent(text: string, dotClass?: string): JSX.Element {
  return (
    <>
      {dotClass && <span class={dotClass} aria-hidden="true" />}
      <span>{text}</span>
    </>
  );
}

export const SplitFlapCard = memo(function SplitFlapCard({
  value,
  toneClass,
  flipKey,
  suppressFlip = false,
  delayMs = 0,
  dotClass,
  className,
  role,
  "aria-live": ariaLive,
  "aria-label": ariaLabel,
  title,
}: SplitFlapCardProps) {
  const effectiveKey = flipKey ?? `${value}|${toneClass ?? ""}`;
  const stateRef = useRef<CardFlapState | null>(null);
  const [settledFlipId, setSettledFlipId] = useState(0);

  if (stateRef.current === null) {
    stateRef.current = {
      value,
      toneClass,
      dotClass,
      flipKey: effectiveKey,
      prevValue: value,
      prevToneClass: toneClass,
      prevDotClass: dotClass,
      flipId: 0,
      delayMs: 0,
    };
  } else {
    const prev = stateRef.current;
    if (suppressFlip) {
      stateRef.current = {
        value,
        toneClass,
        dotClass,
        flipKey: effectiveKey,
        prevValue: value,
        prevToneClass: toneClass,
        prevDotClass: dotClass,
        flipId: prev.flipId,
        delayMs: 0,
      };
    } else if (shouldTriggerCardFlip(prev.flipKey, effectiveKey, false)) {
      stateRef.current = {
        value,
        toneClass,
        dotClass,
        flipKey: effectiveKey,
        prevValue: prev.value,
        prevToneClass: prev.toneClass,
        prevDotClass: prev.dotClass,
        flipId: prev.flipId + 1,
        delayMs,
      };
    } else if (
      prev.value !== value ||
      prev.toneClass !== toneClass ||
      prev.dotClass !== dotClass ||
      prev.flipKey !== effectiveKey
    ) {
      const settled = prev.flipId === settledFlipId;
      stateRef.current = {
        ...prev,
        value,
        toneClass,
        dotClass,
        flipKey: effectiveKey,
        prevValue: settled ? value : prev.prevValue,
        prevToneClass: settled ? toneClass : prev.prevToneClass,
        prevDotClass: settled ? dotClass : prev.prevDotClass,
      };
    }
  }

  const card = stateRef.current;
  const isFlipping = !suppressFlip && card.flipId > 0 && settledFlipId !== card.flipId;

  useEffect(() => {
    if (suppressFlip) {
      if (settledFlipId !== card.flipId) {
        setSettledFlipId(card.flipId);
      }
      return;
    }
    if (card.flipId === 0 || settledFlipId === card.flipId) return;
    const settleMs =
      card.delayMs +
      FLAP_BOTTOM_DELAY_MS +
      FLAP_BOTTOM_DURATION_MS +
      FLAP_SETTLE_BUFFER_MS;
    const timer = globalThis.setTimeout(() => {
      setSettledFlipId(card.flipId);
    }, settleMs);
    return () => globalThis.clearTimeout(timer);
  }, [card.flipId, card.delayMs, settledFlipId, suppressFlip]);

  const flipStyle = isFlipping
    ? ({
        "--flap-delay": `${card.delayMs}ms`,
        "--flap-bottom-delay": `${card.delayMs + FLAP_BOTTOM_DELAY_MS}ms`,
      } as JSX.CSSProperties)
    : undefined;

  const bottomValue = isFlipping ? card.prevValue : card.value;
  const bottomToneClass = isFlipping ? card.prevToneClass : card.toneClass;
  const bottomDotClass = isFlipping ? card.prevDotClass : card.dotClass;

  const outerClass = [
    className,
    card.toneClass,
    "flap-card",
    isFlipping ? "is-flipping" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      class={outerClass}
      style={flipStyle}
      role={role}
      aria-live={ariaLive}
      aria-label={ariaLabel}
      title={title}
    >
      <span class="flap-value">
        {renderCardContent(card.value, card.dotClass)}
      </span>
      <span
        class={["flap-half", "flap-top-next", card.toneClass]
          .filter(Boolean)
          .join(" ")}
        aria-hidden="true"
      >
        <span class="flap-glyph">
          {renderCardContent(card.value, card.dotClass)}
        </span>
      </span>
      <span
        class={["flap-half", "flap-bottom-prev", bottomToneClass]
          .filter(Boolean)
          .join(" ")}
        aria-hidden="true"
      >
        <span class="flap-glyph">
          {renderCardContent(bottomValue, bottomDotClass)}
        </span>
      </span>
      {isFlipping && (
        <span
          key={`top-${card.flipId}`}
          class={["flap-half", "flap-leaf-top", card.prevToneClass]
            .filter(Boolean)
            .join(" ")}
          aria-hidden="true"
        >
          <span class="flap-glyph">
            {renderCardContent(card.prevValue, card.prevDotClass)}
          </span>
          <span class="flap-shade" />
        </span>
      )}
      {isFlipping && (
        <span
          key={`bot-${card.flipId}`}
          class={["flap-half", "flap-leaf-bottom", card.toneClass]
            .filter(Boolean)
            .join(" ")}
          aria-hidden="true"
        >
          <span class="flap-glyph">
            {renderCardContent(card.value, card.dotClass)}
          </span>
          <span class="flap-shade" />
        </span>
      )}
    </span>
  );
});
