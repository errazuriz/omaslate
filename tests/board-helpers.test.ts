import { describe, expect, test } from "bun:test";
import { widgetGridStyle } from "../src/board/app.tsx";
import {
  advanceFlapSlots,
  computeChangedDigitSlots,
  createInitialFlapSlots,
  extractClockDigits,
  FLAP_STAGGER_MS,
  shouldTriggerCardFlip,
} from "../src/board/split-flap.tsx";
import { applyPatch } from "../src/board/use-board-state.ts";
import {
  PlaceholderWidget,
  resolveWidgetView,
} from "../src/board/widget-registry.tsx";
import {
  computeInterpolatedProgress,
  createHoldSeekHandlers,
  formatMediaDuration,
} from "../src/board/widgets/media-audio.tsx";
import {
  formatClock,
  SystemClockWidget,
} from "../src/board/widgets/system-clock.tsx";
import { formatElapsed } from "../src/board/widgets/t3-live.tsx";
import {
  DEFAULT_DARK_THEME,
  DEFAULT_HYPRLAND_STATE,
  type BoardState,
  type MediaNowPlayingState,
} from "../src/shared/types.ts";

describe("formatClock", () => {
  test("formats both HH:MM:SS time digits and date string using configured timeZone and locale", () => {
    // 2026-12-03T23:45:09Z -> UTC is Dec 3 23:45:09, Tokyo (+9) is Dec 4 08:45:09, New York (-5) is Dec 3 18:45:09
    const iso = "2026-12-03T23:45:09.000Z";

    const utc = formatClock(iso, "en-US", "UTC");
    expect(utc.time).toBe("23:45:09");
    expect(utc.date).toContain("DEC 3");

    const tokyo = formatClock(iso, "en-US", "Asia/Tokyo");
    expect(tokyo.time).toBe("08:45:09");
    expect(tokyo.date).toContain("DEC 4");

    const ny = formatClock(iso, "en-US", "America/New_York");
    expect(ny.time).toBe("18:45:09");
    expect(ny.date).toContain("DEC 3");

    // Midnight in UTC renders 00:00:05 under h23 (never 24:00:05)
    const midnight = formatClock("2026-12-04T00:00:05.000Z", "en-US", "UTC");
    expect(midnight.time).toBe("00:00:05");
  });

  test("falls back cleanly to local timezone when an invalid timeZone or locale is passed", () => {
    const iso = "2026-12-03T15:30:45.000Z";
    const expectedLocalDate = new Date(iso);
    const expectedLocalTime = [
      String(expectedLocalDate.getHours()).padStart(2, "0"),
      String(expectedLocalDate.getMinutes()).padStart(2, "0"),
      String(expectedLocalDate.getSeconds()).padStart(2, "0"),
    ].join(":");

    const badTz = formatClock(iso, "en-US", "Mars/Olympus_Mons");
    expect(badTz.time).toBe(expectedLocalTime);
    expect(badTz.date.length).toBeGreaterThan(0);

    const badLocale = formatClock(iso, "not_a_valid_locale_!!!", "UTC");
    expect(badLocale.time).toBe(expectedLocalTime);
    expect(badLocale.date.length).toBeGreaterThan(0);
  });
});

describe("widgetGridStyle", () => {
  test("computes CSS gridColumn and gridRow styles for all placement combinations", () => {
    expect(widgetGridStyle({ id: "system-clock" })).toEqual({});

    expect(
      widgetGridStyle({
        id: "t3-live",
        placement: { col: 1, colSpan: 7, row: 1, rowSpan: 3 },
      }),
    ).toEqual({
      gridColumn: "1 / span 7",
      gridRow: "1 / span 3",
    });

    expect(
      widgetGridStyle({
        id: "media-audio",
        placement: { col: 8, row: 2 },
      }),
    ).toEqual({
      gridColumn: "8",
      gridRow: "2",
    });

    expect(
      widgetGridStyle({
        id: "macropad",
        placement: { colSpan: 5, rowSpan: 2 },
      }),
    ).toEqual({
      gridColumn: "span 5",
      gridRow: "span 2",
    });
  });
});

describe("resolveWidgetView", () => {
  test("returns registered widget view or falls back to PlaceholderWidget for unknown IDs", () => {
    expect(resolveWidgetView("system-clock")).toBe(SystemClockWidget);
    expect(resolveWidgetView("custom-unknown-widget")).toBe(PlaceholderWidget);
  });
});

describe("formatElapsed", () => {
  test("formats M:SS and H:MM:SS durations, handles ended timestamps, negative skew, and invalid inputs", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");

    expect(formatElapsed(null, null, baseMs)).toBe("");
    expect(formatElapsed("not-a-date", null, baseMs)).toBe("");

    // 9 seconds -> 0:09
    expect(
      formatElapsed("2026-12-03T17:59:51.000Z", null, baseMs),
    ).toBe("0:09");

    // 4m 5s -> 4:05
    expect(
      formatElapsed("2026-12-03T17:55:55.000Z", null, baseMs),
    ).toBe("4:05");

    // 1h 02m 03s -> 1:02:03 using explicit ended timestamp
    expect(
      formatElapsed(
        "2026-12-03T16:00:00.000Z",
        "2026-12-03T17:02:03.000Z",
        baseMs,
      ),
    ).toBe("1:02:03");

    // Future since timestamp (clock skew) clamps cleanly to 0:00
    expect(
      formatElapsed("2026-12-03T18:05:00.000Z", null, baseMs),
    ).toBe("0:00");
  });
});

describe("applyPatch deletions and updates", () => {
  test("removes widget entries listed in removedWidgets while applying updates cleanly", () => {
    const prev: BoardState = {
      config: { face: "airport", grid: { columns: 12 }, widgets: [] },
      configError: null,
      locked: false,
      theme: DEFAULT_DARK_THEME,
      hyprland: DEFAULT_HYPRLAND_STATE,
      widgets: {
        "system-clock": { timestamp: "2026-12-03T18:00:00Z" },
        "media-audio": { available: true },
        "t3-live": { available: true, threads: [] },
      },
      serverTime: "2026-12-03T18:00:00Z",
    };

    const afterRemove = applyPatch(prev, {
      removedWidgets: ["media-audio"],
    });
    expect(afterRemove.widgets).not.toBe(prev.widgets);
    expect("media-audio" in afterRemove.widgets).toBe(false);
    expect(afterRemove.widgets["system-clock"]).toBe(
      prev.widgets["system-clock"],
    );
    expect(afterRemove.widgets["t3-live"]).toBe(prev.widgets["t3-live"]);
    // Original state must not be mutated
    expect("media-audio" in prev.widgets).toBe(true);

    // Combined removal + addition/update applies removals before new values
    const afterCombo = applyPatch(prev, {
      removedWidgets: ["t3-live"],
      widgets: { macropad: { available: true } },
    });
    expect("t3-live" in afterCombo.widgets).toBe(false);
    expect(afterCombo.widgets["macropad"]).toEqual({ available: true });
    expect(afterCombo.widgets["media-audio"]).toBe(prev.widgets["media-audio"]);
  });
});

describe("split-flap transition helpers", () => {
  test("extractClockDigits strips colons into 6 positional slots (H1 H2 M1 M2 S1 S2)", () => {
    expect(extractClockDigits("23:59:59")).toEqual(["2", "3", "5", "9", "5", "9"]);
    expect(extractClockDigits("00:00:00")).toEqual(["0", "0", "0", "0", "0", "0"]);
    expect(extractClockDigits("08:45:09")).toEqual(["0", "8", "4", "5", "0", "9"]);
  });

  test("computeChangedDigitSlots returns all-false mask on initial mount, unchanged digits, or length mismatch", () => {
    const digits = extractClockDigits("14:25:08");
    expect(computeChangedDigitSlots(null, digits)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(computeChangedDigitSlots(digits, digits)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(computeChangedDigitSlots(["1", "4"], digits)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  test("computeChangedDigitSlots detects single-second, minute rollover, and midnight 6-slot cascades", () => {
    // Ordinary 1-second tick: only S2 (index 5) changes
    expect(
      computeChangedDigitSlots(
        extractClockDigits("14:25:08"),
        extractClockDigits("14:25:09"),
      ),
    ).toEqual([false, false, false, false, false, true]);

    // Minute rollover :59 -> :00: M2, S1, S2 change
    expect(
      computeChangedDigitSlots(
        extractClockDigits("14:25:59"),
        extractClockDigits("14:26:00"),
      ),
    ).toEqual([false, false, false, true, true, true]);

    // Midnight rollover 23:59:59 -> 00:00:00: all 6 slots cascade
    expect(
      computeChangedDigitSlots(
        extractClockDigits("23:59:59"),
        extractClockDigits("00:00:00"),
      ),
    ).toEqual([true, true, true, true, true, true]);
  });

  test("createInitialFlapSlots creates idle slots with flipId 0, delayMs 0, and prevValue === value", () => {
    const slots = createInitialFlapSlots(["1", "4", "2", "5", "0", "8"]);
    expect(slots).toHaveLength(6);
    expect(
      slots.every(
        (slot) =>
          slot.flipId === 0 &&
          slot.delayMs === 0 &&
          slot.prevValue === slot.value,
      ),
    ).toBe(true);
    expect(slots.map((s) => s.value)).toEqual(["1", "4", "2", "5", "0", "8"]);
  });

  test("advanceFlapSlots stays idle on initial mount and preserves exact array reference when unchanged", () => {
    const initial = advanceFlapSlots(null, extractClockDigits("14:25:08"));
    expect(initial).toEqual(
      createInitialFlapSlots(["1", "4", "2", "5", "0", "8"]),
    );

    // Same timestamp (e.g. CPU/MEM telemetry refresh): returns exact array reference
    const unchanged = advanceFlapSlots(initial, extractClockDigits("14:25:08"));
    expect(unchanged).toBe(initial);
  });

  test("advanceFlapSlots preserves unchanged slot object references and applies left-to-right 25ms cascade stagger", () => {
    const t0 = advanceFlapSlots(null, extractClockDigits("14:25:59"));

    // Minute rollover: slots 3, 4, 5 flip with 0ms, 25ms, 50ms stagger; slots 0..2 keep exact references
    const t1 = advanceFlapSlots(t0, extractClockDigits("14:26:00"));
    expect(t1[0]).toBe(t0[0]);
    expect(t1[1]).toBe(t0[1]);
    expect(t1[2]).toBe(t0[2]);
    expect(t1[3]).toEqual({ value: "6", prevValue: "5", flipId: 1, delayMs: 0 });
    expect(t1[4]).toEqual({
      value: "0",
      prevValue: "5",
      flipId: 1,
      delayMs: FLAP_STAGGER_MS,
    });
    expect(t1[5]).toEqual({
      value: "0",
      prevValue: "9",
      flipId: 1,
      delayMs: FLAP_STAGGER_MS * 2,
    });

    // Subsequent ordinary 1-second tick: only slot 5 advances with 0ms stagger
    const t2 = advanceFlapSlots(t1, extractClockDigits("14:26:01"));
    expect(t2[0]).toBe(t1[0]);
    expect(t2[1]).toBe(t1[1]);
    expect(t2[2]).toBe(t1[2]);
    expect(t2[3]).toBe(t1[3]);
    expect(t2[4]).toBe(t1[4]);
    expect(t2[5]).toEqual({ value: "1", prevValue: "0", flipId: 2, delayMs: 0 });

    // Full 6-digit midnight cascade: delays 0, 25, 50, 75, 100, 125ms
    const preMidnight = advanceFlapSlots(null, extractClockDigits("23:59:59"));
    const midnight = advanceFlapSlots(
      preMidnight,
      extractClockDigits("00:00:00"),
    );
    expect(midnight.map((s) => s.delayMs)).toEqual([0, 25, 50, 75, 100, 125]);
    expect(midnight.map((s) => s.prevValue)).toEqual([
      "2",
      "3",
      "5",
      "9",
      "5",
      "9",
    ]);
    expect(midnight.map((s) => s.value)).toEqual([
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
    expect(midnight.every((s) => s.flipId === 1)).toBe(true);
  });

  test("shouldTriggerCardFlip handles initial mount, identical keys, value/tone transitions, and suppressFlip during drag", () => {
    // Initial mount (no prior key) never flips
    expect(shouldTriggerCardFlip(null, "WORKING|t3-badge-working")).toBe(false);
    expect(shouldTriggerCardFlip(undefined, "PLAYING|media-status-playing")).toBe(
      false,
    );

    // Unchanged key never flips
    expect(
      shouldTriggerCardFlip("WORKING|t3-badge-working", "WORKING|t3-badge-working"),
    ).toBe(false);

    // Value or tone transition flips cleanly
    expect(
      shouldTriggerCardFlip("WORKING|t3-badge-working", "APPROVE|t3-badge-perm"),
    ).toBe(true);
    expect(
      shouldTriggerCardFlip("77%|live|0", "77%|muted|0"),
    ).toBe(true);
    expect(
      shouldTriggerCardFlip("82%|live|0", "82%|live|1"),
    ).toBe(true);

    // suppressFlip === true suppresses flips during continuous slider drag
    expect(shouldTriggerCardFlip("77%|live|0", "78%|live|0", true)).toBe(false);
    expect(
      shouldTriggerCardFlip("PLAYING|media-status-playing", "PAUSED|media-status-paused", true),
    ).toBe(false);
    expect(shouldTriggerCardFlip("77%|live|0", "82%|live|0", false)).toBe(true);
  });
});

describe("media-audio progress helpers", () => {
  test("formatMediaDuration formats M:SS, H:MM:SS, floors decimals, and clamps negative/non-finite inputs", () => {
    expect(formatMediaDuration(0)).toBe("0:00");
    expect(formatMediaDuration(9.9)).toBe("0:09");
    expect(formatMediaDuration(102)).toBe("1:42");
    expect(formatMediaDuration(3599)).toBe("59:59");
    expect(formatMediaDuration(3600)).toBe("1:00:00");
    expect(formatMediaDuration(3725)).toBe("1:02:05");
    expect(formatMediaDuration(-12)).toBe("0:00");
    expect(formatMediaDuration(Number.NaN)).toBe("0:00");
    expect(formatMediaDuration(Number.POSITIVE_INFINITY)).toBe("0:00");
    expect(formatMediaDuration(Number.NEGATIVE_INFINITY)).toBe("0:00");
  });

  test("computeInterpolatedProgress interpolates Playing tracks with rate, clamps to lengthUs, freezes when Paused, returns null without lengthUs, and resets on trackId change", () => {
    const baseTrack: MediaNowPlayingState = {
      available: true,
      status: "Playing",
      title: "Midnight Run",
      artist: "Studio Sample",
      player: "spotify",
      artUrl: null,
      trackId: "/org/mpris/track/1",
      positionUs: 30_000_000, // 30s
      lengthUs: 120_000_000, // 120s
      rate: 1,
      sampledAtMs: 10_000,
    };

    // Playing at 1x rate: +15s elapsed -> 45s / 120s (37.5%)
    expect(computeInterpolatedProgress(baseTrack, 25_000)).toEqual({
      elapsedSec: 45,
      durationSec: 120,
      pct: 37.5,
    });

    // Playing at 1.5x rate: +20s wall time -> +30s media time -> 60s / 120s (50%)
    expect(
      computeInterpolatedProgress({ ...baseTrack, rate: 1.5 }, 30_000),
    ).toEqual({
      elapsedSec: 60,
      durationSec: 120,
      pct: 50,
    });

    // Clamps cleanly at lengthUs when wall clock runs past track end
    expect(computeInterpolatedProgress(baseTrack, 500_000)).toEqual({
      elapsedSec: 120,
      durationSec: 120,
      pct: 100,
    });

    // Negative clock skew (nowMs < sampledAtMs) clamps delta to 0
    expect(computeInterpolatedProgress(baseTrack, 5_000)).toEqual({
      elapsedSec: 30,
      durationSec: 120,
      pct: 25,
    });

    // Paused freezes strictly at positionUs regardless of elapsed wall time
    expect(
      computeInterpolatedProgress({ ...baseTrack, status: "Paused" }, 90_000),
    ).toEqual({
      elapsedSec: 30,
      durationSec: 120,
      pct: 25,
    });

    // Stopped also freezes at positionUs
    expect(
      computeInterpolatedProgress({ ...baseTrack, status: "Stopped" }, 90_000),
    ).toEqual({
      elapsedSec: 30,
      durationSec: 120,
      pct: 25,
    });

    // Track change (new trackId + reset positionUs/sampledAtMs) resets cleanly to 0
    const nextTrack: MediaNowPlayingState = {
      ...baseTrack,
      trackId: "/org/mpris/track/2",
      positionUs: 0,
      lengthUs: 200_000_000,
      sampledAtMs: 50_000,
    };
    expect(computeInterpolatedProgress(nextTrack, 50_000)).toEqual({
      elapsedSec: 0,
      durationSec: 200,
      pct: 0,
    });

    // Missing/non-positive lengthUs, missing positionUs, or unavailable returns null
    expect(
      computeInterpolatedProgress({ ...baseTrack, lengthUs: null }, 25_000),
    ).toBeNull();
    expect(
      computeInterpolatedProgress({ ...baseTrack, lengthUs: 0 }, 25_000),
    ).toBeNull();
    expect(
      computeInterpolatedProgress({ ...baseTrack, positionUs: null }, 25_000),
    ).toBeNull();
    expect(
      computeInterpolatedProgress({ ...baseTrack, available: false }, 25_000),
    ).toBeNull();
  });

  test("createHoldSeekHandlers distinguishes quick tap, 420ms hold seek, pointer cancel, and keyboard click", () => {
    let nowMs = 1000;
    let nextTimerId = 1;
    const timers = new Map<number, { fn: () => void; at: number }>();
    const setTimer = (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: nowMs + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    };
    const advanceTo = (targetMs: number) => {
      nowMs = targetMs;
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.at <= nowMs) {
          timers.delete(id);
          entry.fn();
        }
      }
    };

    const events: string[] = [];
    const h = createHoldSeekHandlers({
      onTap: () => events.push("tap"),
      onHold: () => events.push("hold"),
      onSeekingChange: (s) => events.push(s ? "seek:on" : "seek:off"),
      now: () => nowMs,
      setTimeoutFn: setTimer,
      clearTimeoutFn: clearTimer,
    });

    // 1. Quick tap (< 420ms) dispatches tap and suppresses trailing pointer click
    h.onPointerDown({
      pointerType: "touch",
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      preventDefault() {},
    });
    advanceTo(1120);
    h.onPointerUp();
    h.onClick({ detail: 1, preventDefault() {} });
    expect(events).toEqual(["tap"]);

    // 2. Hold >= 420ms dispatches hold + seeking pulse and suppresses tap on release
    events.length = 0;
    advanceTo(3000);
    h.onPointerDown({
      pointerType: "touch",
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      preventDefault() {},
    });
    advanceTo(3420);
    expect(events).toEqual(["seek:on", "hold"]);
    advanceTo(3600);
    h.onPointerUp();
    h.onClick({ detail: 1, preventDefault() {} });
    expect(events).toEqual(["seek:on", "hold"]);
    advanceTo(4000);
    expect(events).toEqual(["seek:on", "hold", "seek:off"]);

    // 3. Pointer move beyond threshold cancels both hold and tap
    events.length = 0;
    advanceTo(5000);
    h.onPointerDown({
      pointerType: "touch",
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      preventDefault() {},
    });
    h.onPointerMove({ clientX: 40, clientY: 10 });
    advanceTo(5600);
    h.onPointerUp();
    expect(events).toEqual([]);

    // 4. Keyboard click (detail === 0, no pointerdown) dispatches tap
    advanceTo(7000);
    h.onClick({ detail: 0, preventDefault() {} });
    expect(events).toEqual(["tap"]);

    h.cleanup();
  });

  test("createHoldSeekHandlers suppresses trailing click after move-cancelled gesture and resets holdFired on pointerup/cancel (F11)", () => {
    let nowMs = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { fn: () => void; at: number }>();
    const setTimer = (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.set(id, { fn, at: nowMs + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    };
    const advanceTo = (targetMs: number) => {
      nowMs = targetMs;
      for (const [id, entry] of Array.from(timers.entries())) {
        if (entry.at <= nowMs) {
          timers.delete(id);
          entry.fn();
        }
      }
    };

    let taps = 0;
    let holds = 0;
    const h = createHoldSeekHandlers({
      onTap: () => {
        taps += 1;
      },
      onHold: () => {
        holds += 1;
      },
      now: () => nowMs,
      setTimeoutFn: setTimer,
      clearTimeoutFn: clearTimer,
    });

    // (a) Move-cancelled touch gesture with slow release (>750ms) suppresses trailing click (detail === 0)
    h.onPointerDown({
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      preventDefault() {},
    });
    advanceTo(50);
    h.onPointerMove({ clientX: 50, clientY: 10 });
    advanceTo(900);
    h.onPointerUp();
    h.onClick({ detail: 0, preventDefault() {} });
    expect(taps).toBe(0);

    // (b) Move-cancelled mouse gesture with very slow release (>5000ms) suppresses trailing click (detail === 1)
    advanceTo(10_000);
    h.onPointerDown({
      pointerType: "mouse",
      button: 0,
      isPrimary: true,
      clientX: 10,
      clientY: 10,
      preventDefault() {},
    });
    advanceTo(10_050);
    h.onPointerMove({ clientX: 50, clientY: 10 });
    advanceTo(15_100);
    h.onPointerUp();
    h.onClick({ detail: 1, preventDefault() {} });
    expect(taps).toBe(0);

    // (c) Valid hold -> pointerup resets holdFired so a later stray pointerup never swallows keyboard Enter (detail === 0)
    advanceTo(20_000);
    h.onPointerDown({
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      clientX: 0,
      clientY: 0,
      preventDefault() {},
    });
    advanceTo(20_420);
    expect(holds).toBe(1);
    advanceTo(20_600);
    h.onPointerUp();

    advanceTo(30_000);
    h.onPointerUp(); // stray pointerup with no active gesture
    advanceTo(30_100);
    h.onClick({ detail: 0, preventDefault() {} });
    expect(taps).toBe(1);

    // (d) Valid hold -> pointercancel also resets holdFired
    taps = 0;
    holds = 0;
    advanceTo(40_000);
    h.onPointerDown({
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      clientX: 0,
      clientY: 0,
      preventDefault() {},
    });
    advanceTo(40_420);
    expect(holds).toBe(1);
    advanceTo(40_600);
    h.onPointerCancel();

    advanceTo(50_000);
    h.onPointerUp(); // stray pointerup
    advanceTo(50_100);
    h.onClick({ detail: 0, preventDefault() {} });
    expect(taps).toBe(1);

    h.cleanup();
  });
});
