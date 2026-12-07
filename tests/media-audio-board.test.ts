import { describe, expect, test } from "bun:test";
import { h, options as preactOptions, render } from "preact";
import {
  MediaAudioWidget,
  computeScrubSecondsFromPointer,
} from "../src/board/widgets/media-audio.tsx";
import type { ActionResult, MediaAudioState } from "../src/shared/types.ts";

class MiniNode {
  nodeType: number;
  tagName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attributes = new Map<string, string>();
  captureListeners = new Map<string, Set<(e: any) => void>>();
  bubbleListeners = new Map<string, Set<(e: any) => void>>();
  style: Record<string, any> = {
    setProperty(k: string, v: string) {
      (this as any)[k] = v;
    },
  };
  data = "";
  value = "";
  disabled = false;
  className = "";
  onpointerdown: any = null;
  onpointerup: any = null;
  onpointercancel: any = null;
  onpointermove: any = null;
  onpointerleave: any = null;
  oninput: any = null;
  onchange: any = null;
  onclick: any = null;
  onblur: any = null;
  oncontextmenu: any = null;

  constructor(nodeType: number, tagName: string) {
    this.nodeType = nodeType;
    this.tagName = tagName;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.data;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    if (this.nodeType === 3) {
      this.data = v;
    } else {
      this.childNodes = v ? [new MiniNode(3, "#text")] : [];
      if (this.childNodes[0]) {
        this.childNodes[0].data = v;
        this.childNodes[0].parentNode = this;
      }
    }
  }

  appendChild(child: MiniNode) {
    return this.insertBefore(child, null);
  }

  insertBefore(child: MiniNode, ref: MiniNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (ref === null) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
    }
    return child;
  }

  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k === "class") this.className = String(v);
  }

  removeAttribute(k: string) {
    this.attributes.delete(k);
    if (k === "class") this.className = "";
  }

  getAttribute(k: string) {
    return this.attributes.get(k) ?? null;
  }

  addEventListener(type: string, fn: (e: any) => void, capture = false) {
    const key = type.toLowerCase();
    const map = capture ? this.captureListeners : this.bubbleListeners;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key)!.add(fn);
  }

  removeEventListener(type: string, fn: (e: any) => void, capture = false) {
    const map = capture ? this.captureListeners : this.bubbleListeners;
    map.get(type.toLowerCase())?.delete(fn);
  }

  dispatch(type: string, event: any = {}) {
    const ev = {
      type,
      target: this,
      currentTarget: this,
      preventDefault() {},
      ...event,
    };
    const key = type.toLowerCase();
    const cap = this.captureListeners.get(key);
    if (cap) {
      for (const fn of Array.from(cap)) fn.call(this, ev);
    }
    const bub = this.bubbleListeners.get(key);
    if (bub) {
      for (const fn of Array.from(bub)) fn.call(this, ev);
    }
  }

  find(pred: (n: MiniNode) => boolean): MiniNode | null {
    if (pred(this)) return this;
    for (const c of this.childNodes) {
      const found = c.find(pred);
      if (found) return found;
    }
    return null;
  }
}

function setupMiniDom() {
  const prevDoc = (globalThis as any).document;
  const doc = {
    createElement(tag: string) {
      return new MiniNode(1, tag.toUpperCase());
    },
    createElementNS(_ns: string, tag: string) {
      return new MiniNode(1, tag.toUpperCase());
    },
    createTextNode(text: string) {
      const n = new MiniNode(3, "#text");
      n.data = String(text);
      return n;
    },
  };
  (globalThis as any).document = doc;
  const container = new MiniNode(1, "DIV");
  const prevDebounce = preactOptions.debounceRendering;
  preactOptions.debounceRendering = (cb) => cb();
  const prevRaf = preactOptions.requestAnimationFrame;
  preactOptions.requestAnimationFrame = (cb) => {
    cb();
  };

  let nowMs = 100_000;
  let nextId = 1;
  const timeouts = new Map<number, { at: number; fn: () => void }>();
  const intervals = new Map<number, { every: number; at: number; fn: () => void }>();

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origDateNow = Date.now;

  Date.now = () => nowMs;
  (globalThis as any).setTimeout = (fn: () => void, ms = 0) => {
    const id = nextId++;
    timeouts.set(id, { at: nowMs + Math.max(0, ms), fn });
    return id;
  };
  (globalThis as any).clearTimeout = (id: any) => {
    timeouts.delete(Number(id));
  };
  (globalThis as any).setInterval = (fn: () => void, ms = 1) => {
    const id = nextId++;
    const every = Math.max(1, ms);
    intervals.set(id, { every, at: nowMs + every, fn });
    return id;
  };
  (globalThis as any).clearInterval = (id: any) => {
    intervals.delete(Number(id));
  };

  return {
    container,
    advanceBy(ms: number) {
      const target = nowMs + Math.max(0, ms);
      while (true) {
        let earliest = Infinity;
        let kind: "t" | "i" | null = null;
        let id = -1;
        for (const [k, v] of timeouts) {
          if (v.at <= target && v.at < earliest) {
            earliest = v.at;
            kind = "t";
            id = k;
          }
        }
        for (const [k, v] of intervals) {
          if (v.at <= target && v.at < earliest) {
            earliest = v.at;
            kind = "i";
            id = k;
          }
        }
        if (!kind) break;
        nowMs = earliest;
        if (kind === "t") {
          const entry = timeouts.get(id);
          timeouts.delete(id);
          entry?.fn();
        } else {
          const entry = intervals.get(id);
          if (entry) {
            entry.at = nowMs + entry.every;
            entry.fn();
          }
        }
      }
      nowMs = target;
    },
    teardown() {
      render(null, container as any);
      preactOptions.debounceRendering = prevDebounce;
      preactOptions.requestAnimationFrame = prevRaf;
      (globalThis as any).document = prevDoc;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      Date.now = origDateNow;
    },
  };
}

function makeState(overrides?: Partial<MediaAudioState>): MediaAudioState {
  return {
    media: {
      available: true,
      status: "Playing",
      title: "Track A",
      artist: "Artist A",
      player: "spotify",
      players: ["spotify", "firefox"],
      artUrl: null,
      trackId: "/track/a",
      ...overrides?.media,
    },
    audio: {
      available: true,
      volumePercent: 50,
      muted: false,
      ...overrides?.audio,
    },
    mic: {
      available: true,
      muted: false,
      deviceName: "USB Mic",
      ...overrides?.mic,
    },
  };
}

function getFlapValue(container: MiniNode, cardClass: string): string {
  const card = container.find((n) => n.className.includes(cardClass));
  const valueEl = card?.find((n) => n.className.includes("flap-value"));
  return valueEl?.textContent ?? "";
}

describe("MediaAudioWidget Board State Machine Hardening", () => {
  test("attaches native DOM change listener via ref, throttles drag input at 65ms without duplicates, and settles draftVolume on release (F1)", () => {
    const dom = setupMiniDom();
    try {
      const sent: Array<{ action: string; payload: unknown }> = [];
      const sendAction = async (
        action: string,
        payload?: unknown,
      ): Promise<ActionResult> => {
        sent.push({ action, payload });
        return { ok: false, code: "error" };
      };

      const renderWidget = (vol: number) => {
        render(
          h(MediaAudioWidget as any, {
            id: "media-audio",
            state: makeState({
              audio: { available: true, volumePercent: vol, muted: false },
            }),
            locked: false,
            sendAction,
          }),
          dom.container as any,
        );
      };

      renderWidget(50);
      const slider = dom.container.find((n) => n.tagName === "INPUT")!;
      const readoutCard = () =>
        dom.container.find((n) => n.className.includes("media-volume-readout"))!;

      // Native DOM 'change' listener is attached via ref; NO preact/compat oninputCapture rewrite
      expect(slider.bubbleListeners.get("change")?.size ?? 0).toBe(1);
      expect(slider.captureListeners.get("input")?.size ?? 0).toBe(0);
      expect(slider.bubbleListeners.get("input")?.size ?? 0).toBe(1);

      // Rapid drag pixels (<65ms apart) send ONLY the leading tick (51), throttling 52 & 53,
      // and suppressFlip={isDragging} keeps the split-flap card from flipping mid-drag
      slider.dispatch("pointerdown");
      slider.value = "51";
      slider.dispatch("input");
      slider.value = "52";
      slider.dispatch("input");
      slider.value = "53";
      slider.dispatch("input");
      expect(sent.map((s) => (s.payload as any).volumePercent)).toEqual([51]);
      expect(getFlapValue(dom.container, "media-volume-readout")).toBe("53%");
      expect(readoutCard().className).not.toContain("is-flipping");

      // Advancing 65ms flushes the latest throttled tick (53) once
      dom.advanceBy(65);
      expect(sent.map((s) => (s.payload as any).volumePercent)).toEqual([51, 53]);

      // Drag further within throttle window and release (pointerup + native change) -> single commit without duplicate!
      slider.value = "57";
      slider.dispatch("input");
      expect(sent.map((s) => (s.payload as any).volumePercent)).toEqual([51, 53]);

      slider.dispatch("pointerup");
      slider.dispatch("change");
      expect(sent.map((s) => (s.payload as any).volumePercent)).toEqual([
        51, 53, 57,
      ]);

      // Even after waiting past throttle + settle (500ms), NO duplicate 57 is sent and draftVolume clears cleanly
      dom.advanceBy(550);
      expect(sent.map((s) => (s.payload as any).volumePercent)).toEqual([
        51, 53, 57,
      ]);

      renderWidget(40);
      expect(getFlapValue(dom.container, "media-volume-readout")).toBe("40%");
    } finally {
      dom.teardown();
    }
  });

  test("recovers from slider onPointerCancel and clears draftVolume on step buttons and audio unavailability (F2)", () => {
    const dom = setupMiniDom();
    try {
      const sent: Array<{ action: string; payload: unknown }> = [];
      const sendAction = async (
        action: string,
        payload?: unknown,
      ): Promise<ActionResult> => {
        sent.push({ action, payload });
        return { ok: false, code: "error" };
      };

      const renderWidget = (vol: number, available = true) => {
        render(
          h(MediaAudioWidget as any, {
            id: "media-audio",
            state: makeState({
              audio: { available, volumePercent: vol, muted: false },
            }),
            locked: false,
            sendAction,
          }),
          dom.container as any,
        );
      };

      renderWidget(50);
      const slider = dom.container.find((n) => n.tagName === "INPUT")!;
      const readout = () => getFlapValue(dom.container, "media-volume-readout");

      // (a) Drag + pointercancel clears throttle timer and arms settle timer so Host update is shown
      slider.dispatch("pointerdown");
      slider.value = "60";
      slider.dispatch("input"); // sent 60
      slider.value = "64";
      slider.dispatch("input"); // queued in throttle timer
      slider.dispatch("pointercancel");

      // Advance past throttle + settle -> 64 must NOT fire after cancel, and draft settles to Host 40%
      renderWidget(40);
      dom.advanceBy(550);
      expect(sent.map((s) => (s.payload as any).volumePercent)).toEqual([60]);
      expect(readout()).toBe("40%");

      // (b) Step buttons (-5% / +5%) immediately clear an active draftVolume
      slider.dispatch("pointerdown");
      slider.value = "75";
      slider.dispatch("input");
      expect(readout()).toBe("75%");

      const stepDownBtn = dom.container.find(
        (n) =>
          n.tagName === "BUTTON" &&
          n.getAttribute("aria-label") === "Decrease volume by 5 percent",
      )!;
      stepDownBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      stepDownBtn.dispatch("pointerup");
      expect(readout()).toBe("40%");

      // (c) !audio.available immediately clears draftVolume and pending throttle
      slider.dispatch("pointerdown");
      slider.value = "80";
      slider.dispatch("input");
      slider.value = "85";
      slider.dispatch("input");
      const countBeforeUnavailable = sent.length;
      renderWidget(40, false);
      dom.advanceBy(200);
      expect(sent.length).toBe(countBeforeUnavailable);
      expect(readout()).toBe("—");
    } finally {
      dom.teardown();
    }
  });

  test("clears slider draft, drag state, and pending throttle timer when locked=true mid-drag (F3)", () => {
    const dom = setupMiniDom();
    try {
      const sent: Array<{
        action: string;
        payload: unknown;
        lockedAtSend: boolean;
      }> = [];
      let isLockedNow = false;
      const sendAction = async (
        action: string,
        payload?: unknown,
      ): Promise<ActionResult> => {
        sent.push({ action, payload, lockedAtSend: isLockedNow });
        return { ok: !isLockedNow, code: isLockedNow ? "locked" : "ok" };
      };

      const renderWidget = (vol: number, locked: boolean) => {
        isLockedNow = locked;
        render(
          h(MediaAudioWidget as any, {
            id: "media-audio",
            state: makeState({
              audio: { available: true, volumePercent: vol, muted: false },
            }),
            locked,
            sendAction,
          }),
          dom.container as any,
        );
      };

      renderWidget(50, false);
      const slider = dom.container.find((n) => n.tagName === "INPUT")!;

      slider.dispatch("pointerdown");
      slider.value = "60";
      slider.dispatch("input"); // sent immediately
      slider.value = "55";
      slider.dispatch("input"); // armed in throttle timer

      // Host locks mid-drag!
      renderWidget(50, true);
      dom.advanceBy(200);

      expect(getFlapValue(dom.container, "media-volume-readout")).toBe("50%");
      expect(sent.some((s) => s.lockedAtSend)).toBe(false);
    } finally {
      dom.teardown();
    }
  });

  test("keeps draftVolume protected mid-drag when dragging back across starting volume 50 -> 60 -> 50 (F4)", () => {
    const dom = setupMiniDom();
    try {
      const sendAction = async (): Promise<ActionResult> => ({
        ok: true,
        code: "ok",
      });
      const renderWidget = (vol: number) => {
        render(
          h(MediaAudioWidget as any, {
            id: "media-audio",
            state: makeState({
              audio: { available: true, volumePercent: vol, muted: false },
            }),
            locked: false,
            sendAction,
          }),
          dom.container as any,
        );
      };

      renderWidget(50);
      const slider = dom.container.find((n) => n.tagName === "INPUT")!;

      slider.dispatch("pointerdown");
      slider.value = "60";
      slider.dispatch("input");
      slider.value = "50";
      slider.dispatch("input");

      // Delayed 60% patch arrives while finger is still down at 50% -> must NOT hijack slider!
      renderWidget(60);

      expect(getFlapValue(dom.container, "media-volume-readout")).toBe("50%");
    } finally {
      dom.teardown();
    }
  });

  test("prevents rapid double-tap optimistic bounce on Play/Pause, Output Mute, and Mic Mute (F5)", () => {
    const dom = setupMiniDom();
    try {
      const sendAction = async (): Promise<ActionResult> => ({
        ok: true,
        code: "ok",
      });

      const renderWidget = (opts: {
        status?: "Playing" | "Paused";
        muted?: boolean;
        micMuted?: boolean;
      }) => {
        render(
          h(MediaAudioWidget as any, {
            id: "media-audio",
            state: makeState({
              media: {
                available: true,
                status: opts.status ?? "Playing",
                title: "Song",
                artist: "Art",
                player: "spotify",
                players: ["spotify"],
                artUrl: null,
                trackId: "/t/1",
              },
              audio: {
                available: true,
                volumePercent: 50,
                muted: opts.muted ?? false,
              },
              mic: {
                available: true,
                muted: opts.micMuted ?? false,
                deviceName: "USB Mic",
              },
            }),
            locked: false,
            sendAction,
          }),
          dom.container as any,
        );
      };

      renderWidget({ status: "Playing", muted: false, micMuted: false });
      const playBtn = dom.container.find((n) =>
        n.className.includes("media-btn-primary"),
      )!;
      const muteBtn = dom.container.find((n) =>
        n.className.includes("media-mute-btn"),
      )!;
      const micBtn = dom.container.find((n) =>
        n.className.includes("media-mic-btn"),
      )!;
      const statusBadge = () => getFlapValue(dom.container, "media-status-badge");

      // 1. Play/Pause double-tap: Playing -> Tap1 (PAUSED) -> Tap2 (PLAYING) -> Patch1 (Paused) must NOT bounce!
      playBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      playBtn.dispatch("pointerup");
      expect(statusBadge()).toBe("PAUSED");

      playBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      playBtn.dispatch("pointerup");
      expect(statusBadge()).toBe("PLAYING");

      renderWidget({ status: "Paused", muted: false, micMuted: false });
      expect(statusBadge()).toBe("PLAYING");

      renderWidget({ status: "Playing", muted: false, micMuted: false });
      expect(statusBadge()).toBe("PLAYING");

      // 2. Output Mute double-tap: false -> Tap1 (muted) -> Tap2 (unmuted) -> Patch1 (muted: true) must NOT bounce!
      muteBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      muteBtn.dispatch("pointerup");
      expect(muteBtn.className).toContain("media-mute-active");

      muteBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      muteBtn.dispatch("pointerup");
      expect(muteBtn.className).not.toContain("media-mute-active");

      renderWidget({ status: "Playing", muted: true, micMuted: false });
      expect(muteBtn.className).not.toContain("media-mute-active");

      renderWidget({ status: "Playing", muted: false, micMuted: false });
      expect(muteBtn.className).not.toContain("media-mute-active");

      // 3. Mic Mute double-tap: false -> Tap1 (muted) -> Tap2 (live) -> Patch1 (micMuted: true) must NOT bounce!
      micBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      micBtn.dispatch("pointerup");
      expect(micBtn.className).toContain("media-mic-muted");

      micBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      micBtn.dispatch("pointerup");
      expect(micBtn.className).toContain("media-mic-live");

      renderWidget({ status: "Playing", muted: false, micMuted: true });
      expect(micBtn.className).toContain("media-mic-live");

      renderWidget({ status: "Playing", muted: false, micMuted: false });
      expect(micBtn.className).toContain("media-mic-live");
    } finally {
      dom.teardown();
    }
  });

  test("clears optimisticPlaying across switchPlayer tap, media.player change, and media.trackId change (F8)", () => {
    const dom = setupMiniDom();
    try {
      const sendAction = async (): Promise<ActionResult> => ({
        ok: true,
        code: "ok",
      });
      const renderWidget = (
        player: string,
        status: "Playing" | "Paused",
        trackId = `/track/${player}`,
      ) => {
        render(
          h(MediaAudioWidget as any, {
            id: "media-audio",
            state: makeState({
              media: {
                available: true,
                status,
                title: player === "spotify" ? "Song" : "YouTube Video",
                artist: player,
                player,
                players: ["spotify", "firefox"],
                artUrl: null,
                trackId,
              },
            }),
            locked: false,
            sendAction,
          }),
          dom.container as any,
        );
      };

      renderWidget("spotify", "Playing", "/track/1");
      const playBtn = dom.container.find((n) =>
        n.className.includes("media-btn-primary"),
      )!;
      const playerPill = () =>
        dom.container.find((n) => n.className.includes("media-player-pill"))!;
      const statusBadge = () => getFlapValue(dom.container, "media-status-badge");

      // (a) Tap playPause on spotify -> PAUSED, then switchPlayer bridge update to firefox (Playing) -> must show PLAYING!
      playBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      playBtn.dispatch("pointerup");
      expect(statusBadge()).toBe("PAUSED");

      renderWidget("firefox", "Playing", "/track/2");
      expect(statusBadge()).toBe("PLAYING");

      // (b) Tap playPause on firefox -> PAUSED, then tap switchPlayer pill immediately clears optimisticPlaying
      playBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      playBtn.dispatch("pointerup");
      expect(statusBadge()).toBe("PAUSED");

      playerPill().dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      playerPill().dispatch("pointerup");
      expect(statusBadge()).toBe("PLAYING");

      // (c) Track change (media.trackId changes on same player) also clears optimisticPlaying
      playBtn.dispatch("pointerdown", {
        pointerType: "touch",
        button: 0,
        isPrimary: true,
      });
      playBtn.dispatch("pointerup");
      expect(statusBadge()).toBe("PAUSED");

      renderWidget("firefox", "Playing", "/track/3");
      expect(statusBadge()).toBe("PLAYING");
    } finally {
      dom.teardown();
    }
  });

  test("computeScrubSecondsFromPointer clamps strictly to [0, durationSec] and rejects invalid geometry", () => {
    expect(computeScrubSecondsFromPointer(150, 100, 200, 200)).toBeCloseTo(50, 5);
    expect(computeScrubSecondsFromPointer(50, 100, 200, 200)).toBe(0);
    expect(computeScrubSecondsFromPointer(400, 100, 200, 200)).toBe(200);
    expect(computeScrubSecondsFromPointer(150, 100, 0, 200)).toBeNull();
    expect(computeScrubSecondsFromPointer(150, 100, 200, 0)).toBeNull();
  });

  test("scrubbing the elapsed progress bar previews live time and dispatches setPosition on release (and ignores when locked)", () => {
    const dom = setupMiniDom();
    try {
      const actions: Array<{ action: string; payload?: unknown }> = [];
      const sendAction = async (
        action: string,
        payload?: unknown,
      ): Promise<ActionResult> => {
        actions.push({ action, payload });
        return { ok: true, code: "ok" };
      };

      const baseState: MediaAudioState = {
        media: {
          available: true,
          status: "Playing",
          title: "Track One",
          artist: "Artist",
          player: "spotify",
          artUrl: null,
          trackId: "/track/1",
          positionUs: 30_000_000,
          lengthUs: 200_000_000,
          rate: 1,
          sampledAtMs: Date.now(),
        },
        audio: { available: true, volumePercent: 50, muted: false },
        mic: { available: true, muted: false },
      };

      render(
        h(MediaAudioWidget as any, {
          id: "media-audio",
          state: baseState,
          locked: false,
          sendAction,
        }),
        dom.container as any,
      );

      const scrubber = dom.container.find((n) =>
        n.className.includes("media-progress-scrubber"),
      )!;
      expect(scrubber).not.toBeNull();
      (scrubber as any).getBoundingClientRect = () => ({
        left: 100,
        width: 200,
        top: 0,
        height: 16,
      });

      // Drag from 25% -> 75% and release -> dispatches setPosition(150) once on pointerup
      scrubber.dispatch("pointerdown", {
        pointerId: 1,
        pointerType: "touch",
        button: 0,
        isPrimary: true,
        clientX: 150,
      });
      expect(actions).toHaveLength(0);
      expect(
        dom.container.find((n) => n.className.includes("media-progress-time"))!.textContent,
      ).toContain("0:50 / 3:20");

      scrubber.dispatch("pointermove", { pointerId: 1, clientX: 250 });
      expect(
        dom.container.find((n) => n.className.includes("media-progress-time"))!.textContent,
      ).toContain("2:30 / 3:20");

      scrubber.dispatch("pointerup", { pointerId: 1, clientX: 250 });
      expect(actions).toEqual([{ action: "setPosition", payload: { positionSeconds: 150 } }]);

      // Locked host blocks scrubbing
      actions.length = 0;
      render(
        h(MediaAudioWidget as any, {
          id: "media-audio",
          state: baseState,
          locked: true,
          sendAction,
        }),
        dom.container as any,
      );
      const lockedScrubber = dom.container.find((n) =>
        n.className.includes("media-progress-scrubber"),
      )!;
      (lockedScrubber as any).getBoundingClientRect = () => ({
        left: 100,
        width: 200,
        top: 0,
        height: 16,
      });
      lockedScrubber.dispatch("pointerdown", {
        pointerId: 2,
        pointerType: "touch",
        button: 0,
        isPrimary: true,
        clientX: 200,
      });
      lockedScrubber.dispatch("pointerup", { pointerId: 2, clientX: 200 });
      expect(actions).toHaveLength(0);
    } finally {
      dom.teardown();
    }
  });
});
