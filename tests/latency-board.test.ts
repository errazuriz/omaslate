import { describe, expect, test } from "bun:test";
import {
  computePercentile,
  formatLatencyMs,
  LatencyTracker,
} from "../src/board/latency.ts";
import { createInstantTapHandlers } from "../src/board/tactile.ts";

function makePointerEvent(overrides?: {
  pointerType?: string;
  button?: number;
}) {
  let prevented = false;
  return {
    pointerType: overrides?.pointerType ?? "touch",
    button: overrides?.button ?? 0,
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
  };
}

function makeClickEvent() {
  let prevented = false;
  return {
    preventDefault() {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
  };
}

describe("computePercentile & formatLatencyMs", () => {
  test("returns null for empty or non-finite inputs and computes nearest-rank p50/p95 accurately", () => {
    expect(computePercentile([], 50)).toBeNull();
    expect(computePercentile([Number.NaN, Number.POSITIVE_INFINITY], 95)).toBeNull();
    expect(computePercentile([12.345], 50)).toBe(12.35);
    expect(computePercentile([12.345], 95)).toBe(12.35);

    // Unsorted 1..20 -> p50 = 10, p95 = 19
    const values = [
      20, 3, 15, 7, 1, 19, 11, 5, 13, 9,
      18, 2, 16, 8, 4, 17, 12, 6, 14, 10,
    ];
    expect(computePercentile(values, 50)).toBe(10);
    expect(computePercentile(values, 95)).toBe(19);
    expect(computePercentile(values, 0)).toBe(1);
    expect(computePercentile(values, 100)).toBe(20);
  });

  test("formats latency values cleanly for tabular diagnostics readouts", () => {
    expect(formatLatencyMs(null)).toBe("—");
    expect(formatLatencyMs(Number.NaN)).toBe("—");
    expect(formatLatencyMs(0)).toBe("0.0 ms");
    expect(formatLatencyMs(9.24)).toBe("9.2 ms");
    expect(formatLatencyMs(42.86)).toBe("42.9 ms");
    expect(formatLatencyMs(142.4)).toBe("142 ms");
  });
});

describe("LatencyTracker", () => {
  test("computes p50/p95 across rtt, net, bridge, lock, exec and clamps netMs to >= 0", () => {
    const tracker = new LatencyTracker(30);

    // Empty initial snapshot
    const empty = tracker.snapshot();
    expect(empty.sampleCount).toBe(0);
    expect(empty.lastPingMs).toBeNull();
    expect(empty.lastPingAt).toBeNull();
    expect(empty.rtt).toEqual({ p50: null, p95: null });
    expect(empty.net).toEqual({ p50: null, p95: null });
    expect(empty.bridge).toEqual({ p50: null, p95: null });
    expect(empty.lock).toEqual({ p50: null, p95: null });
    expect(empty.exec).toEqual({ p50: null, p95: null });
    expect(empty.recent).toEqual([]);

    // Normal action with full timing breakdown
    const s1 = tracker.recordAction({
      target: "core",
      action: "workspace.focus",
      rttMs: 18.4,
      timing: { bridgeMs: 6.1, lockMs: 0.2, execMs: 5.7 },
      ok: true,
      at: 1000,
    });
    expect(s1.netMs).toBe(12.3);
    expect(s1.bridgeMs).toBe(6.1);
    expect(s1.lockMs).toBe(0.2);
    expect(s1.execMs).toBe(5.7);

    // Jitter case where rttMs < bridgeMs -> netMs clamps to 0 (never negative)
    const s2 = tracker.recordAction({
      target: "media-audio",
      action: "toggleMute",
      rttMs: 4.5,
      timing: { bridgeMs: 6.2, lockMs: 0.1, execMs: 5.9 },
      ok: true,
      at: 2000,
    });
    expect(s2.netMs).toBe(0);

    // Action without timing telemetry -> net/bridge/lock/exec are null
    const s3 = tracker.recordAction({
      target: "macropad",
      action: "press",
      rttMs: 25.0,
      ok: false,
      at: 3000,
    });
    expect(s3.netMs).toBeNull();
    expect(s3.bridgeMs).toBeNull();
    expect(s3.lockMs).toBeNull();
    expect(s3.execMs).toBeNull();

    const snap = tracker.snapshot();
    expect(snap.sampleCount).toBe(3);
    expect(snap.rtt).toEqual({ p50: 18.4, p95: 25 });
    expect(snap.net).toEqual({ p50: 0, p95: 12.3 });
    expect(snap.bridge).toEqual({ p50: 6.1, p95: 6.2 });
    expect(snap.lock).toEqual({ p50: 0.1, p95: 0.2 });
    expect(snap.exec).toEqual({ p50: 5.7, p95: 5.9 });

    // Recent is newest-first
    expect(snap.recent.map((s) => s.at)).toEqual([3000, 2000, 1000]);
    expect(snap.recent[0]?.ok).toBe(false);
    expect(snap.recent[2]?.target).toBe("core");
  });

  test("evicts oldest samples when exceeding maxSamples and caps recent to newest 5", () => {
    const tracker = new LatencyTracker(4);

    for (let i = 1; i <= 7; i++) {
      tracker.recordAction({
        target: "macropad",
        action: `btn-${i}`,
        rttMs: i * 10,
        timing: { bridgeMs: i * 2 },
        ok: true,
        at: i * 100,
      });
    }

    // Ring buffer holds only the 4 most recent samples: 40, 50, 60, 70
    const snap = tracker.snapshot();
    expect(snap.sampleCount).toBe(4);
    expect(snap.rtt).toEqual({ p50: 50, p95: 70 });
    expect(snap.bridge).toEqual({ p50: 10, p95: 14 });
    expect(snap.net).toEqual({ p50: 40, p95: 56 });
    expect(snap.recent.map((s) => s.action)).toEqual([
      "btn-7",
      "btn-6",
      "btn-5",
      "btn-4",
    ]);

    // With default maxSamples=30, recent is strictly capped to 5 newest
    const full = new LatencyTracker();
    for (let i = 1; i <= 10; i++) {
      full.recordAction({
        target: "core",
        action: `op-${i}`,
        rttMs: i,
        ok: true,
        at: i,
      });
    }
    const fullSnap = full.snapshot();
    expect(fullSnap.sampleCount).toBe(10);
    expect(fullSnap.recent.length).toBe(5);
    expect(fullSnap.recent.map((s) => s.action)).toEqual([
      "op-10",
      "op-9",
      "op-8",
      "op-7",
      "op-6",
    ]);
  });

  test("recordPing updates lastPingMs, lastPingAt, and ping percentiles", () => {
    const tracker = new LatencyTracker(3);

    tracker.recordPing(12.346, 5000);
    tracker.recordPing(8.1, 6000);
    tracker.recordPing(15.2, 7000);
    tracker.recordPing(6.4, 8000); // evicts 12.35

    const snap = tracker.snapshot();
    expect(snap.lastPingMs).toBe(6.4);
    expect(snap.lastPingAt).toBe(8000);
    expect(snap.ping).toEqual({ p50: 8.1, p95: 15.2 });
  });
});

describe("createInstantTapHandlers", () => {
  test("fires immediately on pointerdown and suppresses synthetic click within dedupeMs", () => {
    let clock = 1000;
    let triggers = 0;

    const handlers = createInstantTapHandlers(() => {
      triggers += 1;
    }, { now: () => clock, dedupeMs: 500 });

    const pd = makePointerEvent({ pointerType: "touch", button: 0 });
    handlers.onPointerDown(pd);
    expect(triggers).toBe(1);
    expect(pd.defaultPrevented).toBe(true);

    // Synthetic click 80ms later is suppressed
    clock += 80;
    const click = makeClickEvent();
    handlers.onClick(click);
    expect(triggers).toBe(1);
    expect(click.defaultPrevented).toBe(true);

    // After dedupeMs elapses, keyboard/plain click works again
    clock += 500;
    const kbClick = makeClickEvent();
    handlers.onClick(kbClick);
    expect(triggers).toBe(2);
    expect(kbClick.defaultPrevented).toBe(false);
  });

  test("allows keyboard click without any prior pointerdown even when clock starts at 0", () => {
    let triggers = 0;
    const handlers = createInstantTapHandlers(() => {
      triggers += 1;
    }, { now: () => 0 });

    const click = makeClickEvent();
    handlers.onClick(click);
    expect(triggers).toBe(1);
    expect(click.defaultPrevented).toBe(false);
  });

  test("ignores secondary mouse buttons and disabled state on both pointerdown and click", () => {
    let triggers = 0;
    let disabled = false;

    const handlers = createInstantTapHandlers(() => {
      triggers += 1;
    }, {
      now: () => 2000,
      disabled: () => disabled,
    });

    // Right-click (button = 2) on mouse is ignored
    const rightClick = makePointerEvent({ pointerType: "mouse", button: 2 });
    handlers.onPointerDown(rightClick);
    expect(triggers).toBe(0);
    expect(rightClick.defaultPrevented).toBe(false);

    // Middle-click (button = 1) on mouse is ignored
    const middleClick = makePointerEvent({ pointerType: "mouse", button: 1 });
    handlers.onPointerDown(middleClick);
    expect(triggers).toBe(0);

    // Primary mouse button (button = 0) triggers
    const leftClick = makePointerEvent({ pointerType: "mouse", button: 0 });
    handlers.onPointerDown(leftClick);
    expect(triggers).toBe(1);
    expect(leftClick.defaultPrevented).toBe(true);

    // Dynamic disabled blocks both pointerdown and click
    disabled = true;
    const pdDisabled = makePointerEvent({ pointerType: "touch", button: 0 });
    handlers.onPointerDown(pdDisabled);
    const clickDisabled = makeClickEvent();
    handlers.onClick(clickDisabled);
    expect(triggers).toBe(1);
    expect(pdDisabled.defaultPrevented).toBe(false);
    expect(clickDisabled.defaultPrevented).toBe(false);

    // Static disabled: true option also blocks both
    const staticDisabled = createInstantTapHandlers(() => {
      triggers += 1;
    }, { disabled: true, now: () => 5000 });
    staticDisabled.onPointerDown(makePointerEvent());
    staticDisabled.onClick(makeClickEvent());
    expect(triggers).toBe(1);
  });

  test("suppresses slow-release pointer clicks (detail > 0 or after pointerup) and ignores non-primary pointers", () => {
    let nowMs = 1000;
    let triggers = 0;

    const handlers = createInstantTapHandlers(() => {
      triggers += 1;
    }, { now: () => nowMs, dedupeMs: 500 });

    // Non-primary multi-touch pointer is ignored
    handlers.onPointerDown({
      pointerType: "touch",
      button: 0,
      isPrimary: false,
      preventDefault() {},
    });
    expect(triggers).toBe(0);

    // Slow 900ms touch hold followed by pointerup and synthetic click (detail: 1) must NOT double-fire
    handlers.onPointerDown(makePointerEvent({ pointerType: "touch", button: 0 }));
    expect(triggers).toBe(1);

    nowMs += 900;
    handlers.onPointerUp();
    const slowClick = { detail: 1, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    handlers.onClick(slowClick);
    expect(triggers).toBe(1);
    expect(slowClick.defaultPrevented).toBe(true);

    // Keyboard activation (detail: 0) after dedupe window still fires cleanly
    nowMs += 800;
    const kbClick = { detail: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    handlers.onClick(kbClick);
    expect(triggers).toBe(2);
    expect(kbClick.defaultPrevented).toBe(false);
  });
});
