import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { shouldAutoReloadForBuild } from "../src/board/use-board-state.ts";
import {
  resolveWidgetView,
  WIDGET_REGISTRY,
} from "../src/board/widget-registry.tsx";
import {
  buildEngineStripView,
  buildPrimaryActionPayload,
  buildSelectDevicePayload,
  buildSuperwhisperTopBarTooltip,
  formatCloudUsageSummary,
  formatRecordingSeconds,
  isDictationBlockedByMute,
  loadAutoEnterPreference,
  resolveEffectivePhase,
  saveAutoEnterPreference,
  superwhisperPhaseLabel,
  superwhisperPhaseTone,
  SuperwhisperWidget,
} from "../src/board/widgets/superwhisper.tsx";
import {
  ActionExecutor,
  type CommandResult,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import { createSuperwhisperProvider } from "../src/bridge/widgets/superwhisper.ts";
import type {
  SuperwhisperPhase,
  SuperwhisperState,
} from "../src/shared/types.ts";

describe("Superwhisper Board widget & helpers", () => {
  test("registers SuperwhisperWidget in WIDGET_REGISTRY under 'superwhisper'", () => {
    expect(WIDGET_REGISTRY["superwhisper"]).toBe(SuperwhisperWidget);
    expect(resolveWidgetView("superwhisper")).toBe(SuperwhisperWidget);
  });

  test("formats recording elapsed seconds cleanly as M:SS", () => {
    expect(formatRecordingSeconds(0)).toBe("0:00");
    expect(formatRecordingSeconds(4)).toBe("0:04");
    expect(formatRecordingSeconds(4.9)).toBe("0:04");
    expect(formatRecordingSeconds(59)).toBe("0:59");
    expect(formatRecordingSeconds(60)).toBe("1:00");
    expect(formatRecordingSeconds(65)).toBe("1:05");
    expect(formatRecordingSeconds(612)).toBe("10:12");
    expect(formatRecordingSeconds(null)).toBe("0:00");
    expect(formatRecordingSeconds(undefined)).toBe("0:00");
    expect(formatRecordingSeconds(-3)).toBe("0:00");
    expect(formatRecordingSeconds(Number.NaN)).toBe("0:00");
    expect(formatRecordingSeconds(Number.POSITIVE_INFINITY)).toBe("0:00");
  });

  test("maps Superwhisper phases to crisp minimalist status labels", () => {
    expect(superwhisperPhaseLabel("idle")).toBe("READY");
    expect(superwhisperPhaseLabel("recording")).toBe("RECORDING");
    expect(superwhisperPhaseLabel("recording", null)).toBe("RECORDING");
    expect(superwhisperPhaseLabel("recording", 0)).toBe("RECORDING 0:00");
    expect(superwhisperPhaseLabel("recording", 4)).toBe("RECORDING 0:04");
    expect(superwhisperPhaseLabel("recording", 73.8)).toBe("RECORDING 1:13");
    expect(superwhisperPhaseLabel("working")).toBe("TRANSCRIBING");
    expect(superwhisperPhaseLabel("complete")).toBe("DONE");
    expect(superwhisperPhaseLabel("init")).toBe("LOADING");
    expect(superwhisperPhaseLabel("unavailable")).toBe("OFFLINE");
    expect(superwhisperPhaseLabel(undefined)).toBe("OFFLINE");
  });

  test("maps Superwhisper phases to semantic visual tones", () => {
    expect(superwhisperPhaseTone("idle")).toBe("ready");
    expect(superwhisperPhaseTone("complete")).toBe("ready");
    expect(superwhisperPhaseTone("recording")).toBe("recording");
    expect(superwhisperPhaseTone("working")).toBe("working");
    expect(superwhisperPhaseTone("init")).toBe("loading");
    expect(superwhisperPhaseTone("unavailable")).toBe("offline");
    expect(superwhisperPhaseTone(undefined)).toBe("offline");
  });

  test("resolves effective phase cleanly with availability flag", () => {
    expect(resolveEffectivePhase("idle", true)).toBe("idle");
    expect(resolveEffectivePhase("recording", true)).toBe("recording");
    expect(resolveEffectivePhase("idle", false)).toBe("unavailable");
    expect(resolveEffectivePhase(undefined, true)).toBe("unavailable");
    expect(resolveEffectivePhase(undefined, undefined)).toBe("unavailable");
  });

  test("builds selectDevice action payload preserving exact device name", () => {
    expect(
      buildSelectDevicePayload(
        "alsa_input.usb-Generic_USB_Studio_Mic-02.analog-stereo",
      ),
    ).toEqual({
      name: "alsa_input.usb-Generic_USB_Studio_Mic-02.analog-stereo",
    });
  });

  test("builds informative TopBar SW tooltips with phase and muted-mic hints", () => {
    expect(
      buildSuperwhisperTopBarTooltip({
        phase: "idle",
        available: true,
        micMuted: false,
        open: false,
      }),
    ).toBe("Superwhisper: READY — Open drawer");

    expect(
      buildSuperwhisperTopBarTooltip({
        phase: "idle",
        available: true,
        micMuted: true,
        open: false,
      }),
    ).toBe("Superwhisper: READY • Mic muted — Open drawer");

    expect(
      buildSuperwhisperTopBarTooltip({
        phase: "recording",
        available: true,
        micMuted: false,
        open: true,
      }),
    ).toBe("Superwhisper: RECORDING — Close drawer");

    expect(
      buildSuperwhisperTopBarTooltip({
        phase: "working",
        available: true,
        micMuted: false,
        open: false,
      }),
    ).toBe("Superwhisper: TRANSCRIBING — Open drawer");

    expect(
      buildSuperwhisperTopBarTooltip({
        phase: "idle",
        available: false,
        micMuted: true,
        open: false,
      }),
    ).toBe("Superwhisper: OFFLINE — Open drawer");
  });

  test("isDictationBlockedByMute blocks starting dictation when mic is muted, but never blocks stopping an active recording", () => {
    const base: SuperwhisperState = {
      available: true,
      phase: "idle",
      ready: true,
      recordingSeconds: null,
      activeMicMuted: true,
      devices: [],
      cloudUsage: null,
      error: null,
    };

    expect(isDictationBlockedByMute(undefined)).toBe(false);
    expect(isDictationBlockedByMute({ ...base, available: false })).toBe(false);
    expect(isDictationBlockedByMute({ ...base, activeMicMuted: false })).toBe(
      false,
    );
    expect(isDictationBlockedByMute(base)).toBe(true);
    expect(isDictationBlockedByMute({ ...base, phase: "complete" })).toBe(true);
    expect(isDictationBlockedByMute({ ...base, phase: "working" })).toBe(true);
    expect(isDictationBlockedByMute({ ...base, phase: "init" })).toBe(true);
    // Active recording must remain stoppable even if mic was muted mid-recording
    expect(isDictationBlockedByMute({ ...base, phase: "recording" })).toBe(
      false,
    );
  });

  test("buildPrimaryActionPayload attaches { autoEnter: true } only when stopping an active recording with autoEnter ON", () => {
    expect(buildPrimaryActionPayload(false, false)).toBeUndefined();
    expect(buildPrimaryActionPayload(false, true)).toBeUndefined();
    expect(buildPrimaryActionPayload(true, false)).toBeUndefined();
    expect(buildPrimaryActionPayload(true, true)).toEqual({ autoEnter: true });
  });

  test("loadAutoEnterPreference and saveAutoEnterPreference persist under omaslate.superwhisperAutoEnter and survive storage errors", () => {
    const map = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };

    expect(loadAutoEnterPreference(fakeStorage)).toBe(false);

    saveAutoEnterPreference(true, fakeStorage);
    expect(map.get("omaslate.superwhisperAutoEnter")).toBe("true");
    expect(loadAutoEnterPreference(fakeStorage)).toBe(true);

    saveAutoEnterPreference(false, fakeStorage);
    expect(map.get("omaslate.superwhisperAutoEnter")).toBe("false");
    expect(loadAutoEnterPreference(fakeStorage)).toBe(false);

    // Missing / throwing storage degrades cleanly without throwing
    expect(loadAutoEnterPreference(null)).toBe(false);
    const throwingStorage = {
      getItem: () => {
        throw new Error("storage disabled");
      },
      setItem: () => {
        throw new Error("storage disabled");
      },
    };
    expect(loadAutoEnterPreference(throwingStorage)).toBe(false);
    expect(() => saveAutoEnterPreference(true, throwingStorage)).not.toThrow();
  });

  test("formatCloudUsageSummary formats word quota, tones (<75 ok, 75..90 warn, >=90 danger), clamping, and UTC reset label", () => {
    expect(
      formatCloudUsageSummary({
        usedWords: 25,
        wordLimit: 10000,
        resetsAt: "2027-01-03T04:06:48.000Z",
      }),
    ).toEqual({
      label: "25 / 10,000 words",
      pct: 0.25,
      tone: "ok",
      resetLabel: "resets Jan 3",
    });

    // Just below warn threshold (< 75%)
    expect(
      formatCloudUsageSummary({
        usedWords: 7499,
        wordLimit: 10000,
        resetsAt: null,
      }),
    ).toEqual({
      label: "7,499 / 10,000 words",
      pct: 74.99,
      tone: "ok",
      resetLabel: null,
    });

    // Exact 75% boundary -> warn
    expect(
      formatCloudUsageSummary({
        usedWords: 7500,
        wordLimit: 10000,
        resetsAt: "2026-12-15T00:00:00.000Z",
      }),
    ).toEqual({
      label: "7,500 / 10,000 words",
      pct: 75,
      tone: "warn",
      resetLabel: "resets Dec 15",
    });

    // Just below danger threshold (< 90%) -> warn
    expect(
      formatCloudUsageSummary({
        usedWords: 8999,
        wordLimit: 10000,
        resetsAt: null,
      }),
    ).toEqual({
      label: "8,999 / 10,000 words",
      pct: 89.99,
      tone: "warn",
      resetLabel: null,
    });

    // Exact 90% boundary -> danger
    expect(
      formatCloudUsageSummary({
        usedWords: 9000,
        wordLimit: 10000,
        resetsAt: "2027-03-01T12:00:00.000Z",
      }),
    ).toEqual({
      label: "9,000 / 10,000 words",
      pct: 90,
      tone: "danger",
      resetLabel: "resets Mar 1",
    });

    // Over-quota (> 100%) clamps pct cleanly to 100 and keeps danger tone
    expect(
      formatCloudUsageSummary({
        usedWords: 12500,
        wordLimit: 10000,
        resetsAt: "not-a-valid-date",
      }),
    ).toEqual({
      label: "12,500 / 10,000 words",
      pct: 100,
      tone: "danger",
      resetLabel: null,
    });
  });

  test("buildEngineStripView derives unified Cloud and Local engine strip views cleanly", () => {
    const base: SuperwhisperState = {
      available: true,
      phase: "idle",
      ready: true,
      recordingSeconds: null,
      activeMicMuted: false,
      devices: [],
      cloudUsage: null,
      error: null,
    };

    // Daemon unavailable or undefined -> null
    expect(buildEngineStripView(undefined)).toBeNull();
    expect(buildEngineStripView({ ...base, available: false })).toBeNull();

    // Cloud mode with quota
    expect(
      buildEngineStripView({
        ...base,
        model: "Cloud",
        backend: "Cloud",
        cloudUsage: {
          usedWords: 25,
          wordLimit: 10000,
          resetsAt: "2027-01-03T04:06:48.000Z",
        },
      }),
    ).toEqual({
      mode: "cloud",
      tag: "CLOUD",
      primaryText: "25 / 10,000 words",
      secondaryText: "resets Jan 3",
      progressPct: 0.25,
      tone: "ok",
    });

    // Cloud mode without quota (generic "Cloud" model falls back to "Online")
    expect(
      buildEngineStripView({
        ...base,
        model: "Cloud",
        backend: "Cloud",
        cloudUsage: null,
      }),
    ).toEqual({
      mode: "cloud",
      tag: "CLOUD",
      primaryText: "Online",
      secondaryText: null,
      progressPct: null,
      tone: "ok",
    });

    // Cloud mode without quota with distinct named cloud model
    expect(
      buildEngineStripView({
        ...base,
        model: "Pro Cloud",
        backend: "cloud",
        cloudUsage: null,
      }),
    ).toEqual({
      mode: "cloud",
      tag: "CLOUD",
      primaryText: "Pro Cloud",
      secondaryText: null,
      progressPct: null,
      tone: "ok",
    });

    // Local mode with Offline Lite + Vulkan0 (even if stale cloudUsage is present)
    expect(
      buildEngineStripView({
        ...base,
        model: "Offline Lite",
        backend: "Vulkan0",
        cloudUsage: {
          usedWords: 25,
          wordLimit: 10000,
          resetsAt: "2027-01-03T04:06:48.000Z",
        },
      }),
    ).toEqual({
      mode: "local",
      tag: "LOCAL",
      primaryText: "Offline Lite",
      secondaryText: "Vulkan0",
      progressPct: null,
      tone: "ok",
    });

    // Local mode deduplicates backend when it matches model (case-insensitive)
    expect(
      buildEngineStripView({
        ...base,
        model: "CPU",
        backend: "cpu",
        cloudUsage: null,
      }),
    ).toEqual({
      mode: "local",
      tag: "LOCAL",
      primaryText: "CPU",
      secondaryText: null,
      progressPct: null,
      tone: "ok",
    });

    // Local mode falls back to "Offline" when model is absent
    expect(
      buildEngineStripView({
        ...base,
        model: undefined,
        backend: "Vulkan0",
        cloudUsage: null,
      }),
    ).toEqual({
      mode: "local",
      tag: "LOCAL",
      primaryText: "Offline",
      secondaryText: "Vulkan0",
      progressPct: null,
      tone: "ok",
    });
  });

  test("shouldAutoReloadForBuild triggers once on build mismatch and guards against reload loops", () => {
    // Matching build IDs -> no reload
    expect(shouldAutoReloadForBuild("abc123def456", "abc123def456", null)).toBe(
      false,
    );

    // Mismatch with no prior reload -> triggers reload
    expect(shouldAutoReloadForBuild("abc123def456", "999888777666", null)).toBe(
      true,
    );

    // Anti-loop guard: already reloaded for this server buildId -> no repeat reload
    expect(
      shouldAutoReloadForBuild("abc123def456", "999888777666", "999888777666"),
    ).toBe(false);

    // New server buildId after an earlier reload -> triggers reload again
    expect(
      shouldAutoReloadForBuild("abc123def456", "111222333444", "999888777666"),
    ).toBe(true);

    // Missing or empty client/server buildId -> no-op
    expect(shouldAutoReloadForBuild(null, "999888777666", null)).toBe(false);
    expect(shouldAutoReloadForBuild("", "999888777666", null)).toBe(false);
    expect(shouldAutoReloadForBuild("abc123def456", undefined, null)).toBe(
      false,
    );
    expect(shouldAutoReloadForBuild("abc123def456", "", null)).toBe(false);
  });
});

function createMiniDom() {
  class MiniNode {
    nodeType: number;
    nodeName: string;
    childNodes: MiniNode[] = [];
    parentNode: MiniNode | null = null;
    props: Record<string, unknown> = {};
    attributes: Record<string, string> = {};
    listeners: Record<string, Array<(e: unknown) => void>> = {};
    style: Record<string, unknown> = {
      setProperty(k: string, v: string) {
        (this as Record<string, unknown>)[k] = v;
      },
    };
    data = "";
    disabled = false;
    className = "";
    onpointerdown: unknown = null;
    onpointerup: unknown = null;
    onpointercancel: unknown = null;
    onclick: unknown = null;

    constructor(nodeType: number, nodeName: string) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
    }

    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }

    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }

    insertBefore(child: MiniNode, ref: MiniNode | null) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i >= 0) this.childNodes.splice(i, 0, child);
      else this.childNodes.push(child);
      return child;
    }

    appendChild(child: MiniNode) {
      return this.insertBefore(child, null);
    }

    removeChild(child: MiniNode) {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) this.childNodes.splice(i, 1);
      child.parentNode = null;
      return child;
    }

    setAttribute(k: string, v: string) {
      this.attributes[k] = String(v);
      if (k === "disabled") this.disabled = true;
      if (k === "class") this.className = String(v);
    }

    removeAttribute(k: string) {
      delete this.attributes[k];
      if (k === "disabled") this.disabled = false;
    }

    addEventListener(type: string, fn: (e: unknown) => void) {
      const key = type.toLowerCase();
      (this.listeners[key] ??= []).push(fn);
    }

    removeEventListener(type: string, fn: (e: unknown) => void) {
      const key = type.toLowerCase();
      const list = this.listeners[key];
      if (list) this.listeners[key] = list.filter((f) => f !== fn);
    }

    dispatchPointerDown(ev: unknown) {
      for (const fn of this.listeners["pointerdown"] ?? []) {
        fn.call(this, ev);
      }
    }

    textContent(): string {
      if (this.nodeType === 3) return this.data;
      return this.childNodes.map((c) => c.textContent()).join("");
    }

    findAll(pred: (n: MiniNode) => boolean): MiniNode[] {
      const out: MiniNode[] = [];
      if (pred(this)) out.push(this);
      for (const c of this.childNodes) out.push(...c.findAll(pred));
      return out;
    }
  }

  const doc = {
    createElement: (tag: string) => new MiniNode(1, tag.toUpperCase()),
    createElementNS: (_ns: string, tag: string) =>
      new MiniNode(1, tag.toUpperCase()),
    createTextNode: (text: string) => {
      const n = new MiniNode(3, "#text");
      n.data = String(text);
      return n;
    },
  };
  return { doc, root: new MiniNode(1, "DIV") };
}

const MISSING_CLOUD = join(
  tmpdir(),
  "omaslate-sw-board-nonexistent-cloud-usage.json",
);
const USB_MIC = "alsa_input.usb-Generic_USB_Studio_Mic-02.analog-stereo";

function makeStatusJson(phase: SuperwhisperPhase): string {
  return JSON.stringify({
    phase,
    ready: phase !== "init" && phase !== "unavailable",
    recording_seconds: phase === "recording" ? 1.0 : null,
    workers: { asr: { backend: "Vulkan0" } },
  });
}

function makeBarJson(phase: SuperwhisperPhase): string {
  return JSON.stringify({
    text: "SW",
    alt: phase,
    class: phase,
    model: "Offline Lite",
    device: "USB Studio Mic",
    backend: "Vulkan0",
  });
}

function makeAudioJson(muted = false): string {
  return JSON.stringify({
    effectiveDevice: USB_MIC,
    systemDefault: USB_MIC,
    devices: [
      {
        name: USB_MIC,
        label: "USB Studio Mic",
        selected: true,
        mute: muted,
        ignored: false,
        volume: "100%",
      },
    ],
  });
}

describe("SuperwhisperWidget state machine hardening", () => {
  test("F4 (F8): fast DICTATE -> STOP dispatches explicit start then stop commands without intent inversion", async () => {
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const { doc, root } = createMiniDom();
    (globalThis as Record<string, unknown>).document = doc;
    try {
      const executedCmds: string[][] = [];
      const dispatchedActions: Array<{ action: string; payload?: unknown }> =
        [];
      let resolvePendingStart: ((res: CommandResult) => void) | null = null;
      const finishPendingStart = (res: CommandResult) => {
        resolvePendingStart?.(res);
      };
      let holdFirstStart = true;

      const runCommand: RunCommand = async (cmd) => {
        executedCmds.push([...cmd]);
        if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
          return { exitCode: 0, stdout: makeStatusJson("idle"), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "status") {
          return { exitCode: 0, stdout: makeBarJson("idle"), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
          return { exitCode: 0, stdout: makeAudioJson(false), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "start" && holdFirstStart) {
          holdFirstStart = false;
          return new Promise((resolve) => {
            resolvePendingStart = resolve;
          });
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const provider = createSuperwhisperProvider({
        runCommand,
        actionExecutor: new ActionExecutor({
          runCommand,
          isLocked: async () => false,
        }),
        pollIntervalMs: 60_000,
        enableFollow: false,
        cloudUsagePath: MISSING_CLOUD,
      });

      await provider.refreshNow();
      const currentState: SuperwhisperState = provider.snapshot();

      await act(async () => {
        render(
          h(SuperwhisperWidget, {
            config: { id: "superwhisper", title: "Superwhisper" },
            state: currentState,
            locked: false,
            sendAction: (action: string, payload?: unknown) => {
              dispatchedActions.push({ action, payload });
              return provider.execute(action, payload);
            },
          }),
          root as unknown as Element,
        );
      });

      const findPrimaryBtn = () =>
        root.findAll(
          (n) => n.nodeName === "BUTTON" && n.className.includes("sw-dictate-btn"),
        )[0]!;
      const findAutoEnterBtn = () =>
        root.findAll(
          (n) =>
            n.nodeName === "BUTTON" && n.className.includes("sw-auto-enter-btn"),
        )[0]!;

      const ptrEvent = {
        type: "pointerdown",
        pointerType: "touch",
        button: 0,
        isPrimary: true,
        preventDefault() {},
      };

      // Enable AUTO ↵ so stopping carries { autoEnter: true }
      await act(async () => {
        findAutoEnterBtn().dispatchPointerDown(ptrEvent);
      });

      // 1. Tap DICTATE (Bridge still idle, Board flips optimistically to RECORDING)
      expect(findPrimaryBtn().textContent()).toContain("DICTATE");
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });

      // 2. Tap STOP & SEND ↵ before Bridge finishes start and emits phase="recording"
      expect(findPrimaryBtn().textContent()).toContain("STOP");
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });

      finishPendingStart({ exitCode: 0, stdout: "", stderr: "" });
      for (let i = 0; i < 10; i++) await Promise.resolve();

      const superwhisperActions = executedCmds.filter(
        (c) =>
          c[0] === "superwhisper" && (c[1] === "start" || c[1] === "stop"),
      );
      provider.stop();

      expect(dispatchedActions).toEqual([
        { action: "start", payload: undefined },
        { action: "stop", payload: { autoEnter: true } },
      ]);
      expect(superwhisperActions).toEqual([
        ["superwhisper", "start"],
        ["superwhisper", "stop"],
      ]);
    } finally {
      await act(async () => {
        render(null, root as unknown as Element);
      });
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });

  test("F4 (F8b): fast CANCEL -> DICTATE dispatches explicit cancel then start instead of inverting to stop", async () => {
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const { doc, root } = createMiniDom();
    (globalThis as Record<string, unknown>).document = doc;
    try {
      const executedCmds: string[][] = [];
      let resolveCancel: ((res: CommandResult) => void) | null = null;
      const finishCancel = (res: CommandResult) => {
        resolveCancel?.(res);
      };
      let emitFollow: ((line: string) => void) | null = null;

      const runCommand: RunCommand = async (cmd) => {
        executedCmds.push([...cmd]);
        if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
          return {
            exitCode: 0,
            stdout: makeStatusJson("recording"),
            stderr: "",
          };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "status") {
          return { exitCode: 0, stdout: makeBarJson("recording"), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
          return { exitCode: 0, stdout: makeAudioJson(false), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "cancel") {
          return new Promise((resolve) => {
            resolveCancel = resolve;
          });
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const provider = createSuperwhisperProvider({
        runCommand,
        actionExecutor: new ActionExecutor({
          runCommand,
          isLocked: async () => false,
        }),
        enableFollow: true,
        cloudUsagePath: MISSING_CLOUD,
        startFollow: (onLine) => {
          emitFollow = onLine;
          return { stop() {} };
        },
      });
      provider.start(() => {}, { id: "superwhisper" });
      emitFollow!(makeBarJson("recording"));
      const currentState = provider.snapshot();

      await act(async () => {
        render(
          h(SuperwhisperWidget, {
            config: { id: "superwhisper", title: "Superwhisper" },
            state: currentState,
            locked: false,
            sendAction: (action: string, payload?: unknown) =>
              provider.execute(action, payload),
          }),
          root as unknown as Element,
        );
      });
      executedCmds.length = 0;

      const ptrEvent = {
        type: "pointerdown",
        pointerType: "touch",
        button: 0,
        isPrimary: true,
        preventDefault() {},
      };
      const findPrimaryBtn = () =>
        root.findAll(
          (n) => n.nodeName === "BUTTON" && n.className.includes("sw-dictate-btn"),
        )[0]!;
      const findCancelBtn = () =>
        root.findAll(
          (n) => n.nodeName === "BUTTON" && n.className.includes("sw-cancel-btn"),
        )[0]!;

      await act(async () => {
        findCancelBtn().dispatchPointerDown(ptrEvent);
      });
      expect(findPrimaryBtn().textContent()).toContain("DICTATE");
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });

      finishCancel({ exitCode: 0, stdout: "", stderr: "" });
      for (let i = 0; i < 10; i++) await Promise.resolve();

      const actionsAfterCancel = executedCmds.filter(
        (c) =>
          c[0] === "superwhisper" &&
          (c[1] === "start" || c[1] === "stop" || c[1] === "cancel"),
      );
      provider.stop();

      expect(actionsAfterCancel).toEqual([
        ["superwhisper", "cancel"],
        ["superwhisper", "start"],
      ]);
    } finally {
      await act(async () => {
        render(null, root as unknown as Element);
      });
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });

  test("F11: bounds Board optimisticPhase via reconciliation timeout and reconciles res.data.phase cleanly", async () => {
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const { doc, root } = createMiniDom();
    (globalThis as Record<string, unknown>).document = doc;

    type ScheduledTimer = { id: number; fn: () => void; ms: number };
    let nextTimerId = 1;
    const timers = new Map<number, ScheduledTimer>();
    const clearedIds: number[] = [];

    (globalThis as Record<string, unknown>).setTimeout = (
      fn: () => void,
      ms = 0,
    ) => {
      const id = nextTimerId++;
      timers.set(id, { id, fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    (globalThis as Record<string, unknown>).clearTimeout = (
      id: ReturnType<typeof setTimeout>,
    ) => {
      const numId = id as unknown as number;
      if (timers.delete(numId)) {
        clearedIds.push(numId);
      }
    };

    try {
      const idleState: SuperwhisperState = {
        available: true,
        phase: "idle",
        ready: true,
        recordingSeconds: null,
        activeMicMuted: false,
        devices: [],
        cloudUsage: null,
        error: null,
      };
      const recordingState: SuperwhisperState = {
        ...idleState,
        phase: "recording",
        recordingSeconds: 2,
      };

      let nextActionResult: {
        ok: boolean;
        code: "ok" | "error";
        data?: unknown;
      } = { ok: true, code: "ok", data: idleState };

      const renderWidget = (st: SuperwhisperState, locked = false) => {
        render(
          h(SuperwhisperWidget, {
            config: { id: "superwhisper", title: "Superwhisper" },
            state: st,
            locked,
            sendAction: async () => nextActionResult,
          }),
          root as unknown as Element,
        );
      };

      const findPrimaryBtn = () =>
        root.findAll(
          (n) => n.nodeName === "BUTTON" && n.className.includes("sw-dictate-btn"),
        )[0]!;
      const ptrEvent = {
        type: "pointerdown",
        pointerType: "touch",
        button: 0,
        isPrimary: true,
        preventDefault() {},
      };

      // 1. Tap DICTATE -> returns { ok: true } while Bridge stays idle -> bounded timeout clears optimisticPhase
      await act(async () => {
        renderWidget(idleState);
      });
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });
      expect(findPrimaryBtn().textContent()).toContain("STOP");

      // A bounded reconciliation timeout (2.5s..3s) must have been scheduled
      const getReconcileTimers = () =>
        [...timers.values()].filter((t) => t.ms >= 2000 && t.ms <= 3500);
      const reconcileTimers = getReconcileTimers();
      expect(reconcileTimers.length).toBeGreaterThanOrEqual(1);

      // Firing the bounded reconciliation timer clears optimisticPhase -> button returns to DICTATE
      await act(async () => {
        for (const t of reconcileTimers) {
          timers.delete(t.id);
          t.fn();
        }
      });
      expect(findPrimaryBtn().textContent()).toContain("DICTATE");

      // 2. If res.data.phase already moved past the optimistic phase (e.g. stop -> complete), reconcile immediately
      await act(async () => {
        renderWidget(recordingState);
      });
      nextActionResult = {
        ok: true,
        code: "ok",
        data: { ...idleState, phase: "complete" },
      };
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });
      expect(findPrimaryBtn().textContent()).toContain("DICTATE");
      expect(findPrimaryBtn().textContent()).not.toContain("TRANSCRIBING");

      // 3. Phase change clears pending reconciliation timer; unmount clears any remaining timer
      nextActionResult = { ok: true, code: "ok", data: idleState };
      await act(async () => {
        renderWidget(idleState);
      });
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });
      expect(getReconcileTimers()).toHaveLength(1);
      await act(async () => {
        renderWidget(recordingState);
      });
      expect(getReconcileTimers()).toHaveLength(0);

      // Next action schedules a timer, then unmount clears it cleanly
      await act(async () => {
        renderWidget(idleState);
      });
      await act(async () => {
        findPrimaryBtn().dispatchPointerDown(ptrEvent);
      });
      expect(getReconcileTimers()).toHaveLength(1);
      await act(async () => {
        render(null, root as unknown as Element);
      });
      expect(getReconcileTimers()).toHaveLength(0);
      expect(clearedIds.length).toBeGreaterThanOrEqual(1);
    } finally {
      await act(async () => {
        render(null, root as unknown as Element);
      });
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
      (globalThis as Record<string, unknown>).document = prevDoc;
    }
  });
});
