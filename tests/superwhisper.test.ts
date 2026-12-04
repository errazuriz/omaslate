import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  createFastHyprlockProbe,
  type CommandResult,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import {
  createSuperwhisperProvider,
  parseSuperwhisperAudioShow,
  parseSuperwhisperBarStatus,
  parseSuperwhisperCloudUsage,
  parseSuperwhisperStatus,
} from "../src/bridge/widgets/superwhisper.ts";
import type {
  ServerMessage,
  SuperwhisperPhase,
  SuperwhisperState,
} from "../src/shared/types.ts";

const USB_MIC_NAME =
  "alsa_input.usb-Generic_USB_Studio_Mic-02.analog-stereo";
const BUILTIN_NAME =
  "alsa_input.pci-0000_00_1f.3-platform-skl_hda_dsp_generic.HiFi__Mic1__source";
const MONITOR_NAME =
  "alsa_output.pci-0000_00_1f.3.analog-stereo.monitor";
const MISSING_CLOUD_USAGE_PATH = join(
  tmpdir(),
  "omaslate-nonexistent-superwhisper-cloud-usage.json",
);

function makeStatusJson(overrides?: {
  phase?: string;
  ready?: boolean;
  recording_seconds?: number | null;
  backend?: string | null;
}): string {
  return JSON.stringify({
    phase: overrides?.phase ?? "idle",
    ready: overrides?.ready ?? true,
    recording_seconds:
      overrides && "recording_seconds" in overrides
        ? overrides.recording_seconds
        : null,
    workers: {
      asr: {
        backend:
          overrides && "backend" in overrides
            ? overrides.backend
            : "Vulkan0",
      },
    },
  });
}

function makeBarJson(overrides?: {
  alt?: string;
  class?: string | string[];
  model?: string;
  device?: string;
  backend?: string;
}): string {
  return JSON.stringify({
    text: "SW",
    alt: overrides?.alt ?? "idle",
    class: overrides?.class ?? "idle",
    model: overrides?.model ?? "Offline Lite",
    device: overrides?.device ?? "USB Studio Mic",
    backend: overrides?.backend ?? "Vulkan0",
  });
}

function makeAudioShowJson(overrides?: {
  effectiveDevice?: string | null;
  systemDefault?: string | null;
  selectedName?: string | null;
  usbMicMuted?: boolean;
  builtinMuted?: boolean;
}): string {
  const effectiveDevice =
    overrides && "effectiveDevice" in overrides
      ? overrides.effectiveDevice
      : USB_MIC_NAME;
  const selectedName =
    overrides && "selectedName" in overrides
      ? overrides.selectedName
      : USB_MIC_NAME;

  return JSON.stringify({
    effectiveDevice,
    systemDefault:
      overrides && "systemDefault" in overrides
        ? overrides.systemDefault
        : USB_MIC_NAME,
    devices: [
      {
        name: USB_MIC_NAME,
        label: "USB Studio Mic",
        description: "USB Studio Mic Analog Stereo",
        selected: selectedName === USB_MIC_NAME,
        mute: overrides?.usbMicMuted ?? false,
        ignored: false,
        volume: "100%",
      },
      {
        name: BUILTIN_NAME,
        label: "Built-in Internal Microphone",
        description: "Built-in Internal Microphone",
        selected: selectedName === BUILTIN_NAME,
        mute: overrides?.builtinMuted ?? false,
        ignored: false,
        volume: "85%",
      },
      {
        name: MONITOR_NAME,
        label: "Monitor of Built-in Audio",
        description: "Monitor of Built-in Audio Analog Stereo",
        selected: false,
        mute: false,
        ignored: true,
        volume: "100%",
      },
    ],
  });
}

function createMessageQueue(ws: WebSocket) {
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data)) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) {
      waiter(parsed);
    } else {
      queue.push(parsed);
    }
  });

  return {
    next(timeoutMs = 2000): Promise<ServerMessage> {
      const queued = queue.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
        }, timeoutMs);
        waiters.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    },
  };
}

describe("parseSuperwhisperStatus", () => {
  test("parses idle, recording, working, complete, and init status JSON fixtures", () => {
    expect(parseSuperwhisperStatus(makeStatusJson())).toEqual({
      phase: "idle",
      ready: true,
      recordingSeconds: null,
      backend: "Vulkan0",
    });

    expect(
      parseSuperwhisperStatus(
        makeStatusJson({
          phase: "recording",
          ready: true,
          recording_seconds: 4.5,
          backend: "Vulkan0",
        }),
      ),
    ).toEqual({
      phase: "recording",
      ready: true,
      recordingSeconds: 4.5,
      backend: "Vulkan0",
    });

    expect(
      parseSuperwhisperStatus(
        makeStatusJson({
          phase: "working",
          ready: true,
          recording_seconds: null,
        }),
      ),
    ).toEqual({
      phase: "working",
      ready: true,
      recordingSeconds: null,
      backend: "Vulkan0",
    });

    expect(
      parseSuperwhisperStatus(
        makeStatusJson({
          phase: "init",
          ready: false,
          recording_seconds: null,
          backend: null,
        }),
      ),
    ).toEqual({
      phase: "init",
      ready: false,
      recordingSeconds: null,
    });

    expect(
      parseSuperwhisperStatus(
        makeStatusJson({ phase: "complete", ready: true }),
      ),
    ).toEqual({
      phase: "complete",
      ready: true,
      recordingSeconds: null,
      backend: "Vulkan0",
    });
  });

  test("degrades cleanly to null on empty, malformed, or unrecognized status output", () => {
    expect(parseSuperwhisperStatus("")).toBeNull();
    expect(parseSuperwhisperStatus("   \n")).toBeNull();
    expect(parseSuperwhisperStatus("Error: daemon not running")).toBeNull();
    expect(parseSuperwhisperStatus("{invalid json")).toBeNull();
    expect(parseSuperwhisperStatus("[]")).toBeNull();
    expect(parseSuperwhisperStatus("{}")).toBeNull();
    expect(
      parseSuperwhisperStatus(JSON.stringify({ phase: "mystery", ready: true })),
    ).toBeNull();
  });
});

describe("parseSuperwhisperBarStatus", () => {
  test("parses superwhisper status --bar --extended NDJSON line", () => {
    expect(parseSuperwhisperBarStatus(`${makeBarJson()}\n`)).toEqual({
      phase: "idle",
      model: "Offline Lite",
      device: "USB Studio Mic",
      backend: "Vulkan0",
    });

    // Supports Waybar class array fallback when alt is omitted
    expect(
      parseSuperwhisperBarStatus(
        JSON.stringify({
          class: ["working"],
          model: "Offline Pro",
          backend: "CPU",
        }),
      ),
    ).toEqual({
      phase: "working",
      model: "Offline Pro",
      backend: "CPU",
    });

    // Multiple NDJSON lines uses the latest non-empty line
    const multiLine = [
      makeBarJson({ alt: "idle", class: "idle" }),
      makeBarJson({ alt: "recording", class: "recording" }),
      "",
    ].join("\n");
    expect(parseSuperwhisperBarStatus(multiLine)).toEqual({
      phase: "recording",
      model: "Offline Lite",
      device: "USB Studio Mic",
      backend: "Vulkan0",
    });
  });

  test("returns null on empty, malformed, or unrecognized bar output", () => {
    expect(parseSuperwhisperBarStatus("")).toBeNull();
    expect(parseSuperwhisperBarStatus("not-json")).toBeNull();
    expect(parseSuperwhisperBarStatus("{}")).toBeNull();
    expect(parseSuperwhisperBarStatus('{"unrelated":123}')).toBeNull();
  });
});

describe("parseSuperwhisperAudioShow", () => {
  test("filters out ignored devices and resolves active effective device and mute status", () => {
    const parsed = parseSuperwhisperAudioShow(
      makeAudioShowJson({ usbMicMuted: true }),
    );
    expect(parsed).toEqual({
      effectiveDevice: USB_MIC_NAME,
      systemDefault: USB_MIC_NAME,
      activeDeviceName: USB_MIC_NAME,
      activeDeviceLabel: "USB Studio Mic",
      activeMicMuted: true,
      devices: [
        {
          name: USB_MIC_NAME,
          label: "USB Studio Mic",
          selected: true,
          mute: true,
          volume: "100%",
        },
        {
          name: BUILTIN_NAME,
          label: "Built-in Internal Microphone",
          selected: false,
          mute: false,
          volume: "85%",
        },
      ],
    });
  });

  test("falls back to selected device when effectiveDevice is null and falls back to description/name for labels", () => {
    const raw = JSON.stringify({
      effectiveDevice: null,
      systemDefault: null,
      devices: [
        {
          name: "mic-a",
          label: "",
          description: "USB Podcast Mic",
          selected: false,
          mute: false,
          ignored: false,
        },
        {
          name: "mic-b",
          description: "Desk Condenser",
          selected: true,
          mute: true,
          ignored: false,
        },
      ],
    });

    expect(parseSuperwhisperAudioShow(raw)).toEqual({
      activeDeviceName: "mic-b",
      activeDeviceLabel: "Desk Condenser",
      activeMicMuted: true,
      devices: [
        {
          name: "mic-a",
          label: "USB Podcast Mic",
          selected: false,
          mute: false,
        },
        {
          name: "mic-b",
          label: "Desk Condenser",
          selected: true,
          mute: true,
        },
      ],
    });
  });

  test("returns null on empty, malformed, or missing devices output", () => {
    expect(parseSuperwhisperAudioShow("")).toBeNull();
    expect(parseSuperwhisperAudioShow("not json")).toBeNull();
    expect(parseSuperwhisperAudioShow("{}")).toBeNull();
    expect(parseSuperwhisperAudioShow('{"devices":"bad"}')).toBeNull();
  });
});

describe("parseSuperwhisperCloudUsage", () => {
  test("parses valid cloud-usage.json, converts Unix seconds resetsAt to ISO, and never leaks device UUID or nudged", () => {
    const raw = JSON.stringify({
      device: "00000000-0000-4000-8000-000000000001",
      snapshot: {
        resetsAt: 1798949208,
        usedWords: 25,
        wordLimit: 10000,
      },
      nudged: "2026-12-01T00:00:00Z",
    });

    const parsed = parseSuperwhisperCloudUsage(raw);
    expect(parsed).toEqual({
      usedWords: 25,
      wordLimit: 10000,
      resetsAt: new Date(1798949208 * 1000).toISOString(),
    });
    expect(Object.keys(parsed!).sort()).toEqual([
      "resetsAt",
      "usedWords",
      "wordLimit",
    ]);
    expect("device" in (parsed as unknown as Record<string, unknown>)).toBe(
      false,
    );
    expect("nudged" in (parsed as unknown as Record<string, unknown>)).toBe(
      false,
    );
  });

  test("handles Unix millisecond resetsAt, missing/invalid resetsAt, and floors fractional counts", () => {
    const msTimestamp = 1798949208000;
    expect(
      parseSuperwhisperCloudUsage(
        JSON.stringify({
          snapshot: {
            resetsAt: msTimestamp,
            usedWords: 42.9,
            wordLimit: 10000.4,
          },
        }),
      ),
    ).toEqual({
      usedWords: 42,
      wordLimit: 10000,
      resetsAt: new Date(msTimestamp).toISOString(),
    });

    for (const badReset of [undefined, null, 0, -50, "2027-01-03", 1e25]) {
      const parsed = parseSuperwhisperCloudUsage(
        JSON.stringify({
          snapshot: {
            usedWords: 0,
            wordLimit: 5000,
            ...(badReset !== undefined ? { resetsAt: badReset } : {}),
          },
        }),
      );
      expect(parsed).toEqual({
        usedWords: 0,
        wordLimit: 5000,
        resetsAt: null,
      });
    }
  });

  test("returns null on empty, malformed, missing snapshot, negative usedWords, or non-positive wordLimit", () => {
    expect(parseSuperwhisperCloudUsage("")).toBeNull();
    expect(parseSuperwhisperCloudUsage("   \n")).toBeNull();
    expect(parseSuperwhisperCloudUsage("{not json")).toBeNull();
    expect(parseSuperwhisperCloudUsage("[]")).toBeNull();
    expect(parseSuperwhisperCloudUsage("{}")).toBeNull();
    expect(
      parseSuperwhisperCloudUsage(JSON.stringify({ snapshot: null })),
    ).toBeNull();
    expect(
      parseSuperwhisperCloudUsage(
        JSON.stringify({ snapshot: { usedWords: -1, wordLimit: 10000 } }),
      ),
    ).toBeNull();
    expect(
      parseSuperwhisperCloudUsage(
        JSON.stringify({ snapshot: { usedWords: 10, wordLimit: 0 } }),
      ),
    ).toBeNull();
    expect(
      parseSuperwhisperCloudUsage(
        JSON.stringify({ snapshot: { usedWords: 10, wordLimit: -100 } }),
      ),
    ).toBeNull();
    expect(
      parseSuperwhisperCloudUsage(
        JSON.stringify({ snapshot: { usedWords: "25", wordLimit: 10000 } }),
      ),
    ).toBeNull();
  });
});

describe("SuperwhisperProvider", () => {
  test("populates state, emits only when serialized state changes, and exposes onDemand = true", async () => {
    let phase: SuperwhisperPhase = "idle";
    let recordingSeconds: number | null = null;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({
            phase,
            ready: true,
            recording_seconds: recordingSeconds,
          }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return {
          exitCode: 0,
          stdout: makeAudioShowJson(),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    expect(provider.id).toBe("superwhisper");
    expect(provider.onDemand).toBe(true);

    const emitted: SuperwhisperState[] = [];
    provider.start((next) => emitted.push(next), { id: "superwhisper" });
    await provider.refreshNow();

    expect(emitted).toHaveLength(1);
    expect(provider.snapshot()).toEqual({
      available: true,
      phase: "idle",
      ready: true,
      recordingSeconds: null,
      model: "Offline Lite",
      backend: "Vulkan0",
      activeDeviceName: USB_MIC_NAME,
      activeDeviceLabel: "USB Studio Mic",
      activeMicMuted: false,
      devices: [
        {
          name: USB_MIC_NAME,
          label: "USB Studio Mic",
          selected: true,
          mute: false,
          volume: "100%",
        },
        {
          name: BUILTIN_NAME,
          label: "Built-in Internal Microphone",
          selected: false,
          mute: false,
          volume: "85%",
        },
      ],
      cloudUsage: null,
      error: null,
    });

    // Re-polling identical state does not emit a duplicate broadcast
    await provider.refreshNow();
    expect(emitted).toHaveLength(1);

    // Changing state emits exactly once
    phase = "recording";
    recordingSeconds = 3.2;
    await provider.refreshNow();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.phase).toBe("recording");
    expect(emitted[1]?.recordingSeconds).toBe(3.2);

    provider.stop();
  });

  test("handles toggle, start, stop, cancel, selectDevice (allowlisted), and unmuteMic with immediate refresh", async () => {
    let phase: SuperwhisperPhase = "idle";
    let recordingSeconds: number | null = null;
    let activeDevice = USB_MIC_NAME;
    let usbMicMuted = true;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({
            phase,
            ready: true,
            recording_seconds: recordingSeconds,
          }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return {
          exitCode: 0,
          stdout: makeAudioShowJson({
            effectiveDevice: activeDevice,
            selectedName: activeDevice,
            usbMicMuted,
          }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        recordingSeconds = 0.5;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "working";
        recordingSeconds = null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "cancel") {
        phase = "idle";
        recordingSeconds = null;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "select"
      ) {
        activeDevice = cmd[3] ?? activeDevice;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (
        cmd[0] === "wpctl" &&
        cmd[1] === "set-mute" &&
        cmd[2] === "@DEFAULT_AUDIO_SOURCE@" &&
        cmd[3] === "0"
      ) {
        usbMicMuted = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    await provider.refreshNow();
    expect(provider.snapshot().phase).toBe("idle");
    expect(provider.snapshot().activeMicMuted).toBe(true);

    const flushRefresh = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    // 1. unmuteMic runs wpctl set-mute @DEFAULT_AUDIO_SOURCE@ 0 and updates optimistically + refreshes
    const unmuteRes = await provider.execute("unmuteMic");
    expect(unmuteRes.ok).toBe(true);
    expect(calls).toContainEqual([
      "wpctl",
      "set-mute",
      "@DEFAULT_AUDIO_SOURCE@",
      "0",
    ]);
    expect(provider.snapshot().activeMicMuted).toBe(false);
    await flushRefresh();

    // 2. toggle when idle -> superwhisper start
    const toggleStartRes = await provider.execute("toggle");
    expect(toggleStartRes.ok).toBe(true);
    expect(calls).toContainEqual(["superwhisper", "start"]);
    await flushRefresh();
    expect(provider.snapshot().phase).toBe("recording");

    // 3. toggle when recording -> superwhisper stop
    const toggleStopRes = await provider.execute("toggle");
    expect(toggleStopRes.ok).toBe(true);
    expect(calls).toContainEqual(["superwhisper", "stop"]);
    await flushRefresh();
    expect(provider.snapshot().phase).toBe("working");

    // 4. cancel -> superwhisper cancel
    const cancelRes = await provider.execute("cancel");
    expect(cancelRes.ok).toBe(true);
    expect(calls).toContainEqual(["superwhisper", "cancel"]);
    await flushRefresh();
    expect(provider.snapshot().phase).toBe("idle");

    // 5. Explicit start and stop actions
    const startRes = await provider.execute("start");
    expect(startRes.ok).toBe(true);
    await flushRefresh();
    expect(provider.snapshot().phase).toBe("recording");

    const stopRes = await provider.execute("stop");
    expect(stopRes.ok).toBe(true);
    await flushRefresh();
    expect(provider.snapshot().phase).toBe("working");

    // 6. selectDevice with known allowlisted device succeeds
    const selectRes = await provider.execute("selectDevice", {
      name: BUILTIN_NAME,
    });
    expect(selectRes.ok).toBe(true);
    expect(calls).toContainEqual([
      "superwhisper",
      "audio",
      "select",
      BUILTIN_NAME,
    ]);
    expect(provider.snapshot().activeDeviceName).toBe(BUILTIN_NAME);
    expect(provider.snapshot().activeDeviceLabel).toBe(
      "Built-in Internal Microphone",
    );
    await flushRefresh();

    // 7. selectDevice rejects unknown / injected / ignored device names without running command
    const callsBeforeReject = calls.length;
    for (const badPayload of [
      { name: "evil; rm -rf /" },
      { name: MONITOR_NAME }, // ignored device is NOT in state.devices
      { name: "" },
      {},
      null,
      123,
    ]) {
      const rejected = await provider.execute("selectDevice", badPayload);
      expect(rejected.ok).toBe(false);
      expect(rejected.code).toBe("invalid_action");
    }
    expect(calls.length).toBe(callsBeforeReject);

    // 8. Unknown action returns invalid_action
    const unknownRes = await provider.execute("dropDatabase");
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.code).toBe("invalid_action");
    expect(calls.length).toBe(callsBeforeReject);

    provider.stop();
  });

  test("refuses every mutating action when hyprlock is active without invoking commands", async () => {
    const calls: string[][] = [];
    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson(), stderr: "" };
      }
      return { exitCode: 0, stdout: makeBarJson(), stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => true,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    await provider.refreshNow();
    const pollCallCount = calls.length;

    const actions: Array<[string, unknown?]> = [
      ["toggle"],
      ["start"],
      ["stop"],
      ["cancel"],
      ["sendEnter"],
      ["selectDevice", { name: USB_MIC_NAME }],
      ["unmuteMic"],
    ];

    for (const [action, payload] of actions) {
      const res = await provider.execute(action, payload);
      expect(res.ok).toBe(false);
      expect(res.code).toBe("locked");
    }

    expect(calls.length).toBe(pollCallCount);
  });

  test("degrades gracefully when superwhisper binary is missing or daemon is stopped", async () => {
    const runCommand: RunCommand = async () => ({
      exitCode: 127,
      stdout: "",
      stderr: "ENOENT: superwhisper not found",
    });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    await provider.refreshNow();
    expect(provider.snapshot()).toEqual({
      available: false,
      phase: "unavailable",
      ready: false,
      recordingSeconds: null,
      activeMicMuted: false,
      devices: [],
      cloudUsage: null,
      error: "ENOENT: superwhisper not found",
    });

    // Also survives thrown errors cleanly
    const throwingProvider = createSuperwhisperProvider({
      runCommand: async () => {
        throw new Error("spawn failed");
      },
      actionExecutor,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });
    await throwingProvider.refreshNow();
    expect(throwingProvider.snapshot().available).toBe(false);
    expect(throwingProvider.snapshot().phase).toBe("unavailable");
  });

  test("streams real-time NDJSON follow updates and cleans up follow handle on stop()", async () => {
    let emitFollowLine: ((line: string) => void) | null = null;
    let followStopped = false;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson(), stderr: "" };
      }
      return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return {
          stop() {
            followStopped = true;
          },
        };
      },
    });

    const emitted: SuperwhisperState[] = [];
    provider.start((next) => emitted.push(next), { id: "superwhisper" });
    await provider.refreshNow();
    expect(emitted).toHaveLength(1);
    expect(emitFollowLine).not.toBeNull();

    // Push a live NDJSON line transitioning to recording
    emitFollowLine!(
      makeBarJson({
        alt: "recording",
        class: "recording",
        model: "Offline Lite",
      }),
    );
    expect(emitted).toHaveLength(2);
    expect(provider.snapshot().phase).toBe("recording");
    expect(provider.snapshot().available).toBe(true);

    // Duplicate line does not re-emit
    emitFollowLine!(
      makeBarJson({
        alt: "recording",
        class: "recording",
        model: "Offline Lite",
      }),
    );
    expect(emitted).toHaveLength(2);

    // stop() cleans up the follow handle and ignores further lines
    provider.stop();
    expect(followStopped).toBe(true);
    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));
    expect(emitted).toHaveLength(2);
  });

  test("applies exponential backoff when superwhisper binary is missing or daemon is unavailable and resets on recovery", async () => {
    let available = false;
    let exitCode = 127;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (!available) {
        return {
          exitCode,
          stdout: "",
          stderr:
            exitCode === 127
              ? "ENOENT: superwhisper not found"
              : "daemon not running",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson(), stderr: "" };
      }
      return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 2500,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    // Initial delay before any failure is base pollIntervalMs
    expect(provider.getNextPollDelayMs()).toBe(2500);

    // Consecutive missing-binary (exitCode 127) polls back off: 5s -> 10s -> 20s -> 40s -> 60s -> 60s
    await provider.refreshNow();
    expect(provider.getNextPollDelayMs()).toBe(5_000);
    // On exitCode 127, should not spawn redundant --bar / audio show calls
    expect(calls).toEqual([["superwhisper", "status"]]);

    await provider.refreshNow();
    expect(provider.getNextPollDelayMs()).toBe(10_000);

    // Daemon unavailable (non-127 failure) also continues backoff
    exitCode = 1;
    await provider.refreshNow();
    expect(provider.getNextPollDelayMs()).toBe(20_000);

    await provider.refreshNow();
    expect(provider.getNextPollDelayMs()).toBe(40_000);

    await provider.refreshNow();
    expect(provider.getNextPollDelayMs()).toBe(60_000);

    await provider.refreshNow();
    expect(provider.getNextPollDelayMs()).toBe(60_000);

    // Recovery resets backoff immediately to base poll interval
    available = true;
    await provider.refreshNow();
    expect(provider.snapshot().available).toBe(true);
    expect(provider.getNextPollDelayMs()).toBe(2500);

    provider.stop();
  });

  test("guards start and idle toggle when active mic is muted, allows stopping active recording, and succeeds after unmuteMic", async () => {
    let phase: SuperwhisperPhase = "idle";
    let usbMicMuted = true;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({
            phase,
            ready: true,
            recording_seconds: phase === "recording" ? 2.0 : null,
          }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return {
          exitCode: 0,
          stdout: makeAudioShowJson({ usbMicMuted }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "working";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (
        cmd[0] === "wpctl" &&
        cmd[1] === "set-mute" &&
        cmd[2] === "@DEFAULT_AUDIO_SOURCE@" &&
        cmd[3] === "0"
      ) {
        usbMicMuted = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    await provider.refreshNow();
    expect(provider.snapshot().activeMicMuted).toBe(true);
    const callsAfterInitial = calls.length;

    // 1. start and toggle when idle + muted refuse immediately with code: "mic_muted"
    const startRefused = await provider.execute("start");
    expect(startRefused).toEqual({
      ok: false,
      code: "mic_muted",
      message: "Active microphone is muted — unmute before dictating",
    });

    const toggleRefused = await provider.execute("toggle");
    expect(toggleRefused).toEqual({
      ok: false,
      code: "mic_muted",
      message: "Active microphone is muted — unmute before dictating",
    });
    expect(calls.length).toBe(callsAfterInitial);

    // 2. Unmute mic -> start succeeds
    const unmuteRes = await provider.execute("unmuteMic");
    expect(unmuteRes.ok).toBe(true);
    expect(provider.snapshot().activeMicMuted).toBe(false);
    for (let i = 0; i < 8; i++) await Promise.resolve();

    const startOk = await provider.execute("start");
    expect(startOk.ok).toBe(true);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(provider.snapshot().phase).toBe("recording");

    // 3. Mic muted mid-recording -> toggle to STOP must still be allowed
    usbMicMuted = true;
    await provider.refreshNow();
    expect(provider.snapshot().phase).toBe("recording");
    expect(provider.snapshot().activeMicMuted).toBe(true);

    const toggleStopOk = await provider.execute("toggle");
    expect(toggleStopOk.ok).toBe(true);
    expect(calls).toContainEqual(["superwhisper", "stop"]);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(provider.snapshot().phase).toBe("working");

    provider.stop();
  });

  test("sendEnter dispatches Hyprland Return shortcut, detects dispatcher errors, and respects hyprlock", async () => {
    let locked = false;
    let hyprctlStdout = "ok\n";
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: hyprctlStdout, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    const okRes = await provider.execute("sendEnter");
    expect(okRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "dispatch", "sendshortcut", ", Return, "],
    ]);

    hyprctlStdout = "Invalid dispatcher\n";
    const errRes = await provider.execute("sendEnter");
    expect(errRes.ok).toBe(false);
    expect(errRes.code).toBe("error");

    locked = true;
    const callsBeforeLock = calls.length;
    const lockedRes = await provider.execute("sendEnter");
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.code).toBe("locked");
    expect(calls.length).toBe(callsBeforeLock);
  });

  test("autoEnter on stop/toggle waits for completion, settles, dispatches Return once, and supports clean cancellation", async () => {
    let phase: SuperwhisperPhase = "idle";
    let locked = false;
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];
    const sleepDelays: number[] = [];
    let pendingSleepResolve: (() => void) | null = null;
    let deferNextSleep = false;

    const sleep = (ms: number): Promise<void> => {
      sleepDelays.push(ms);
      if (deferNextSleep) {
        deferNextSleep = false;
        return new Promise((resolve) => {
          pendingSleepResolve = resolve;
        });
      }
      return Promise.resolve();
    };

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({
            phase,
            ready: true,
            recording_seconds: phase === "recording" ? 1.5 : null,
          }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "working";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "cancel") {
        phase = "idle";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const countReturns = () =>
      calls.filter(
        (c) =>
          c[0] === "hyprctl" &&
          c[1] === "dispatch" &&
          c[2] === "sendshortcut" &&
          c[3] === ", Return, ",
      ).length;

    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      sleep,
      autoEnterSettleMs: 150,
      autoEnterTimeoutMs: 15_000,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();

    // 1. toggle({ autoEnter: true }) when starting recording does NOT arm autoEnter
    const toggleStartRes = await provider.execute("toggle", {
      autoEnter: true,
    });
    expect(toggleStartRes.ok).toBe(true);
    await flushMicrotasks();
    expect(provider.snapshot().phase).toBe("recording");

    // 2. toggle({ autoEnter: true }) when stopping recording waits for working -> complete, settles, fires ONCE
    const toggleStopRes = await provider.execute("toggle", { autoEnter: true });
    expect(toggleStopRes.ok).toBe(true);
    await flushMicrotasks();
    expect(provider.snapshot().phase).toBe("working");
    expect(countReturns()).toBe(0);

    // Follow line reports complete -> settles 150ms -> dispatches Return once
    phase = "complete";
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    await flushMicrotasks();
    expect(sleepDelays).toEqual([150]);
    expect(countReturns()).toBe(1);

    // Follow line transitions complete -> idle -> must NOT fire a second Return
    phase = "idle";
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    await flushMicrotasks();
    expect(countReturns()).toBe(1);

    // 3. stop({ autoEnter: true }) cancelled while in working phase -> no Return
    await provider.execute("start");
    await flushMicrotasks();
    await provider.execute("stop", { autoEnter: true });
    await flushMicrotasks();
    expect(provider.snapshot().phase).toBe("working");
    await provider.execute("cancel");
    await flushMicrotasks();
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    await flushMicrotasks();
    expect(countReturns()).toBe(1);

    // 4. Cancelled DURING settle sleep via execute("cancel") -> no Return
    await provider.execute("start");
    await flushMicrotasks();
    await provider.execute("stop", { autoEnter: true });
    await flushMicrotasks();
    deferNextSleep = true;
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    expect(pendingSleepResolve).not.toBeNull();
    await provider.execute("cancel");
    pendingSleepResolve!();
    pendingSleepResolve = null;
    await flushMicrotasks();
    expect(countReturns()).toBe(1);

    // 5. Cancelled DURING settle sleep via provider.stop() -> no Return
    await provider.execute("start");
    await flushMicrotasks();
    await provider.execute("stop", { autoEnter: true });
    await flushMicrotasks();
    deferNextSleep = true;
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    expect(pendingSleepResolve).not.toBeNull();
    provider.stop();
    pendingSleepResolve!();
    pendingSleepResolve = null;
    await flushMicrotasks();
    expect(countReturns()).toBe(1);
  });

  test("autoEnter disarms automatically when autoEnterTimeoutMs expires and when starting a new recording", async () => {
    let phase: SuperwhisperPhase = "idle";
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({ phase, ready: true }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "working";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      sleep: () => Promise.resolve(),
      autoEnterSettleMs: 0,
      autoEnterTimeoutMs: 20,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();

    // 1. Timeout expiry disarms pendingAutoEnter before daemon finishes
    await provider.execute("start");
    await provider.execute("stop", { autoEnter: true });
    await new Promise((r) => setTimeout(r, 35));
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(0);

    // 2. Starting a new recording while armed disarms pendingAutoEnter
    await provider.execute("start");
    await provider.execute("stop", { autoEnter: true });
    await provider.execute("start");
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(0);

    provider.stop();
  });

  test("autoEnter fires when daemon finishes immediately on first post-stop update and respects hyprlock during settle", async () => {
    let phase: SuperwhisperPhase = "idle";
    let locked = false;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({ phase, ready: true }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        // Fast transcription finishes immediately to "complete" before refreshNow()
        phase = "complete";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });

    let resolveSleep: (() => void) | null = null;
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      sleep: () =>
        new Promise((resolve) => {
          resolveSleep = resolve;
        }),
      autoEnterSettleMs: 100,
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    await provider.execute("start");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    await provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    expect(resolveSleep).not.toBeNull();
    resolveSleep!();
    resolveSleep = null;
    for (let i = 0; i < 6; i++) await Promise.resolve();

    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(1);

    // If session locks during settle sleep, Return is NOT dispatched
    await provider.execute("start");
    for (let i = 0; i < 8; i++) await Promise.resolve();
    await provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(resolveSleep).not.toBeNull();
    locked = true;
    resolveSleep!();
    resolveSleep = null;
    for (let i = 0; i < 6; i++) await Promise.resolve();

    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(1);

    provider.stop();
  });

  test("skips redundant --bar polls and throttles status/audio when follow stream is active, while refreshNow bypasses throttle", async () => {
    let nowMs = 1_000;
    let usbMicMuted = false;
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson(), stderr: "" };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return { exitCode: 0, stdout: makeBarJson(), stderr: "" };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return {
          exitCode: 0,
          stdout: makeAudioShowJson({ usbMicMuted }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      audioPollIntervalMs: 15_000,
      statusReconcileIntervalMs: 30_000,
      now: () => nowMs,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    expect(provider.snapshot().available).toBe(true);
    expect(provider.snapshot().model).toBe("Offline Lite");
    calls.length = 0;

    // Scheduled poll at +5s: follow active -> 0 commands spawned
    nowMs += 5_000;
    await provider.poll();
    expect(calls).toEqual([]);

    // Scheduled poll at +15s (total +20s): only audio show runs, 0 --bar, 0 status
    usbMicMuted = true;
    nowMs += 15_000;
    await provider.poll();
    expect(calls).toEqual([["superwhisper", "audio", "show"]]);
    expect(provider.snapshot().activeMicMuted).toBe(true);
    expect(provider.snapshot().model).toBe("Offline Lite");
    calls.length = 0;

    // Follow updates phase in real time without polling
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    expect(provider.snapshot().phase).toBe("recording");

    // Scheduled poll at +15s (total +35s >= 30s status reconcile, >= 15s audio):
    // runs status + audio show, still 0 --bar --extended
    nowMs += 15_000;
    await provider.poll();
    expect(calls).toContainEqual(["superwhisper", "status"]);
    expect(calls).toContainEqual(["superwhisper", "audio", "show"]);
    expect(calls.some((c) => c.includes("--bar"))).toBe(false);
    expect(provider.snapshot().model).toBe("Offline Lite");
    calls.length = 0;

    // Explicit refreshNow() immediately bypasses throttles (still 0 --bar while follow active)
    nowMs += 1_000;
    await provider.refreshNow();
    expect(calls).toContainEqual(["superwhisper", "status"]);
    expect(calls).toContainEqual(["superwhisper", "audio", "show"]);
    expect(calls.some((c) => c.includes("--bar"))).toBe(false);

    provider.stop();
  });

  test("setActive(false) tears down follow stream and timers, and setActive(true) restores them with immediate refresh", async () => {
    let followStartCount = 0;
    let followStopCount = 0;
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson(), stderr: "" };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return { exitCode: 0, stdout: makeBarJson(), stderr: "" };
      }
      return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        followStartCount += 1;
        emitFollowLine = onLine;
        return {
          stop() {
            followStopCount += 1;
          },
        };
      },
    });

    const emitted: SuperwhisperState[] = [];
    provider.start((next) => emitted.push(next), { id: "superwhisper" });
    await provider.refreshNow();
    expect(followStartCount).toBe(1);
    expect(followStopCount).toBe(0);

    // Pause provider when no clients are connected
    provider.setActive(false);
    expect(followStopCount).toBe(1);

    // Stale follow lines while inactive are ignored
    const emittedCountBefore = emitted.length;
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    expect(emitted.length).toBe(emittedCountBefore);

    // Idempotent setActive(false) does not double-stop
    provider.setActive(false);
    expect(followStopCount).toBe(1);

    // Resume provider -> re-attaches follow stream and triggers immediate poll
    calls.length = 0;
    provider.setActive(true);
    expect(followStartCount).toBe(2);

    // Wait briefly for immediate async poll triggered by setActive(true)
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls).toContainEqual(["superwhisper", "status"]);
    expect(calls).toContainEqual(["superwhisper", "audio", "show"]);

    // New follow lines work again
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    expect(provider.snapshot().phase).toBe("recording");

    provider.stop();
    expect(followStopCount).toBe(2);
  });

  test("reads local cloud-usage.json on poll, falls back to null when missing, and live-refreshes when follow finishes dictation", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omaslate-sw-cloud-"));
    try {
      const cloudPath = join(tempDir, "cloud-usage.json");
      let emitFollowLine: ((line: string) => void) | null = null;
      const resetsAtSec = 1798949208;
      const expectedResetIso = new Date(resetsAtSec * 1000).toISOString();

      const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
        if (
          cmd[0] === "superwhisper" &&
          cmd[1] === "status" &&
          cmd.length === 2
        ) {
          return { exitCode: 0, stdout: makeStatusJson(), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "status") {
          return { exitCode: 0, stdout: makeBarJson(), stderr: "" };
        }
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      };

      const actionExecutor = new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      });

      // 1. Missing file degrades cleanly to cloudUsage: null
      const provider = createSuperwhisperProvider({
        runCommand,
        actionExecutor,
        pollIntervalMs: 60_000,
        enableFollow: true,
        cloudUsagePath: cloudPath,
        startFollow: (onLine) => {
          emitFollowLine = onLine;
          return { stop() {} };
        },
      });

      const emitted: SuperwhisperState[] = [];
      provider.start((next) => emitted.push(next), { id: "superwhisper" });
      await provider.refreshNow();
      expect(provider.snapshot().cloudUsage).toBeNull();
      expect(emitted).toHaveLength(1);

      // 2. Writing cloud-usage.json is picked up on refreshNow() without exposing device UUID
      writeFileSync(
        cloudPath,
        JSON.stringify({
          device: "00000000-0000-4000-8000-000000000099",
          snapshot: {
            resetsAt: resetsAtSec,
            usedWords: 25,
            wordLimit: 10000,
          },
          nudged: null,
        }),
        "utf8",
      );
      await provider.refreshNow();
      expect(provider.snapshot().cloudUsage).toEqual({
        usedWords: 25,
        wordLimit: 10000,
        resetsAt: expectedResetIso,
      });
      expect(emitted).toHaveLength(2);
      expect(JSON.stringify(provider.snapshot())).not.toContain(
        "00000000-0000-4000-8000-000000000099",
      );

      // 3. Dictation cycle via --follow: recording -> working -> complete immediately reloads updated word count
      emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
      emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));
      expect(provider.snapshot().phase).toBe("working");
      expect(provider.snapshot().cloudUsage?.usedWords).toBe(25);

      writeFileSync(
        cloudPath,
        JSON.stringify({
          device: "00000000-0000-4000-8000-000000000099",
          snapshot: {
            resetsAt: resetsAtSec,
            usedWords: 64,
            wordLimit: 10000,
          },
          nudged: null,
        }),
        "utf8",
      );
      emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
      expect(provider.snapshot().phase).toBe("complete");
      expect(provider.snapshot().cloudUsage).toEqual({
        usedWords: 64,
        wordLimit: 10000,
        resetsAt: expectedResetIso,
      });

      // 4. Subsequent update written before transitioning complete -> idle is also picked up live
      writeFileSync(
        cloudPath,
        JSON.stringify({
          device: "00000000-0000-4000-8000-000000000099",
          snapshot: {
            resetsAt: resetsAtSec,
            usedWords: 80,
            wordLimit: 10000,
          },
          nudged: null,
        }),
        "utf8",
      );
      emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
      expect(provider.snapshot().phase).toBe("idle");
      expect(provider.snapshot().cloudUsage?.usedWords).toBe(80);

      // 5. Same-phase refreshNow() detects incremented word count and emits live update
      const emittedBeforeRefresh = emitted.length;
      writeFileSync(
        cloudPath,
        JSON.stringify({
          device: "00000000-0000-4000-8000-000000000099",
          snapshot: {
            resetsAt: resetsAtSec,
            usedWords: 120,
            wordLimit: 10000,
          },
          nudged: null,
        }),
        "utf8",
      );
      await provider.refreshNow();
      expect(emitted.length).toBe(emittedBeforeRefresh + 1);
      expect(provider.snapshot().cloudUsage?.usedWords).toBe(120);

      provider.stop();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("delayed stop({ autoEnter: true }) resolving after cancel never arms autoEnter or fires Return", async () => {
    let phase: SuperwhisperPhase = "idle";
    let emitFollowLine: ((line: string) => void) | null = null;
    let resolveDelayedStop: ((res: CommandResult) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({ phase, ready: true }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        return new Promise((resolve) => {
          resolveDelayedStop = resolve;
        });
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "cancel") {
        phase = "idle";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      sleep: () => Promise.resolve(),
      autoEnterSettleMs: 0,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    await provider.execute("start");

    // Start stop({ autoEnter: true }) which hangs in flight
    const stopPromise = provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(resolveDelayedStop).not.toBeNull();

    // User cancels while stop is still in flight
    const cancelRes = await provider.execute("cancel");
    expect(cancelRes.ok).toBe(true);

    // Delayed stop now resolves and daemon later reports complete -> Return must NEVER fire
    phase = "complete";
    resolveDelayedStop!({ exitCode: 0, stdout: "", stderr: "" });
    await stopPromise;
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    for (let i = 0; i < 6; i++) await Promise.resolve();

    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(0);

    provider.stop();
  });

  test("autoEnter requires complete or working->idle transition and does not blindly fire on immediate empty idle", async () => {
    let phase: SuperwhisperPhase = "idle";
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({ phase, ready: true }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        // Immediate empty idle (no working/complete transition)
        phase = "idle";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      sleep: () => Promise.resolve(),
      autoEnterSettleMs: 0,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    const countReturns = () =>
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, ").length;

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();

    // 1. recording -> immediate idle (without working or complete) does NOT fire Return
    await provider.execute("start");
    await provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(countReturns()).toBe(0);

    // 2. Subsequent working -> idle DOES fire Return once
    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(countReturns()).toBe(1);

    provider.stop();
  });

  test("redacts homedir prefix in state.error", async () => {
    const fakeHome = "/home/example-user";
    const runCommand: RunCommand = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: `failed to open ${fakeHome}/.config/superwhisper/state.json`,
    });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      homeDir: fakeHome,
    });

    await provider.refreshNow();
    expect(provider.snapshot().error).toBe(
      "failed to open ~/.config/superwhisper/state.json",
    );
    expect(provider.snapshot().error).not.toContain(fakeHome);
  });

  test("F1: performs a fresh uncached hyprlock check before autonomous autoEnter Return", async () => {
    const fakeProc = mkdtempSync(join(tmpdir(), "omaslate-sw-proc-"));
    try {
      let nowMs = 1_000;
      let phase: SuperwhisperPhase = "recording";
      let emitFollowLine: ((line: string) => void) | null = null;
      let resolveSettle: (() => void) | null = null;
      const calls: string[][] = [];

      const runCommand: RunCommand = async (cmd) => {
        calls.push([...cmd]);
        if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
          return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "status") {
          return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
          return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
        }
        if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "hyprctl") {
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      };

      const isLocked = createFastHyprlockProbe({
        procDir: fakeProc,
        cacheTtlMs: 150,
        now: () => nowMs,
      });
      const actionExecutor = new ActionExecutor({ runCommand, isLocked });
      const provider = createSuperwhisperProvider({
        runCommand,
        actionExecutor,
        pollIntervalMs: 60_000,
        enableFollow: true,
        autoEnterSettleMs: 150,
        sleep: () =>
          new Promise((resolve) => {
            resolveSettle = resolve;
          }),
        cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
        startFollow: (onLine) => {
          emitFollowLine = onLine;
          return { stop() {} };
        },
      });

      provider.start(() => {}, { id: "superwhisper" });
      await provider.refreshNow();
      await provider.execute("stop", { autoEnter: true });

      nowMs += 200;
      phase = "complete";
      emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(resolveSettle).not.toBeNull();

      // Warm FastLockProbe cache to false mid-settle, then engage hyprlock inside TTL
      nowMs += 50;
      expect(await isLocked()).toBe(false);
      nowMs += 10;
      mkdirSync(join(fakeProc, "4242"));
      writeFileSync(join(fakeProc, "4242", "comm"), "hyprlock\n", "utf8");

      // Settle finishes while TTL cache is still warm (< 150ms): fresh check MUST block Return
      nowMs += 90;
      resolveSettle!();
      for (let i = 0; i < 12; i++) await Promise.resolve();

      provider.stop();
      expect(
        calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
      ).toHaveLength(0);
    } finally {
      rmSync(fakeProc, { recursive: true, force: true });
    }
  });

  test("F2: increments autoEnterGen on trigger so concurrent stop({ autoEnter: true }) never dispatches Return twice", async () => {
    let phase: SuperwhisperPhase = "recording";
    let emitFollowLine: ((line: string) => void) | null = null;
    let stopCount = 0;
    let resolveStop2: ((res: CommandResult) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        stopCount += 1;
        if (stopCount === 1) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return new Promise((resolve) => {
          resolveStop2 = resolve;
        });
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: true,
      sleep: async () => {},
      autoEnterSettleMs: 0,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();

    await provider.execute("stop", { autoEnter: true });
    const stop2Promise = provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(resolveStop2).not.toBeNull();

    phase = "complete";
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(1);

    resolveStop2!({ exitCode: 0, stdout: "", stderr: "" });
    await stop2Promise;
    for (let i = 0; i < 20; i++) await Promise.resolve();

    provider.stop();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(1);
  });

  test("F3: manual sendEnter disarms pending or settling autoEnter to prevent double Return", async () => {
    let phase: SuperwhisperPhase = "recording";
    let emitFollowLine: ((line: string) => void) | null = null;
    let resolveSettle: (() => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: true,
      autoEnterSettleMs: 150,
      sleep: () =>
        new Promise((resolve) => {
          resolveSettle = resolve;
        }),
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    await provider.execute("stop", { autoEnter: true });

    phase = "complete";
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(resolveSettle).not.toBeNull();

    // Manual SEND ↵ during settle window disarms the settling autoEnter
    const sendRes = await provider.execute("sendEnter");
    expect(sendRes.ok).toBe(true);
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(1);

    resolveSettle!();
    for (let i = 0; i < 12; i++) await Promise.resolve();

    provider.stop();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(1);
  });

  test("F5: cancel completing while stop({ autoEnter: true }) awaits guardLocked prevents arming autoEnter", async () => {
    let phase: SuperwhisperPhase = "recording";
    let emitFollowLine: ((line: string) => void) | null = null;
    let lockCallCount = 0;
    let resolveStopLock: ((locked: boolean) => void) | null = null;
    let holdPostCancelStatus = false;
    let resolvePostCancelStatus: ((res: CommandResult) => void) | null = null;
    const finishPostCancelStatus = (res: CommandResult) => {
      resolvePostCancelStatus?.(res);
    };
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        if (holdPostCancelStatus) {
          holdPostCancelStatus = false;
          return new Promise((resolve) => {
            resolvePostCancelStatus = resolve;
          });
        }
        return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "cancel") {
        phase = "idle";
        holdPostCancelStatus = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => {
        lockCallCount += 1;
        if (lockCallCount === 1) {
          return new Promise((resolve) => {
            resolveStopLock = resolve;
          });
        }
        return false;
      },
    });

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: true,
      autoEnterSettleMs: 0,
      sleep: async () => {},
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();

    const stopPromise = provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(resolveStopLock).not.toBeNull();

    phase = "working";
    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));

    const cancelRes = await provider.execute("cancel");
    expect(cancelRes.ok).toBe(true);

    resolveStopLock!(false);
    await stopPromise;
    finishPostCancelStatus({
      exitCode: 0,
      stdout: makeStatusJson({ phase: "idle" }),
      stderr: "",
    });
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    for (let i = 0; i < 20; i++) await Promise.resolve();

    provider.stop();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(0);
  });

  test("F6: daemon crash (working -> unavailable -> idle) disarms autoEnter and never fires rogue Return", async () => {
    let phase: SuperwhisperPhase = "recording";
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "working";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: true,
      autoEnterSettleMs: 0,
      sleep: async () => {},
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    await provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();

    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));
    phase = "unavailable";
    emitFollowLine!(makeBarJson({ alt: "unavailable", class: "unavailable" }));
    phase = "idle";
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    for (let i = 0; i < 12; i++) await Promise.resolve();

    provider.stop();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(0);
  });

  test("F7: setActive(false) disarms pending autoEnter so reconnecting within 15s never fires a stale Return", async () => {
    let phase: SuperwhisperPhase = "recording";
    let emitFollowLine: ((line: string) => void) | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "working";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: true,
      autoEnterSettleMs: 0,
      sleep: async () => {},
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    await provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));

    provider.setActive(false);
    phase = "idle";
    provider.setActive(true);
    for (let i = 0; i < 20; i++) await Promise.resolve();

    provider.stop();
    expect(
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, "),
    ).toHaveLength(0);
  });

  test("F8: arms autoEnter before superwhisper stop so fast working->idle fires once without stranding, and disarms on command error", async () => {
    let phase: SuperwhisperPhase = "recording";
    let emitFollowLine: ((line: string) => void) | null = null;
    let resolveStop: ((res: CommandResult) => void) | null = null;
    let failNextStop: "exit" | "throw" | null = null;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: phase, class: phase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        if (failNextStop === "exit") {
          failNextStop = null;
          return { exitCode: 1, stdout: "", stderr: "stop failed" };
        }
        if (failNextStop === "throw") {
          failNextStop = null;
          throw new Error("spawn stop failed");
        }
        return new Promise((resolve) => {
          resolveStop = resolve;
        });
      }
      if (cmd[0] === "hyprctl") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const countReturns = () =>
      calls.filter((c) => c[0] === "hyprctl" && c[3] === ", Return, ").length;

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: true,
      autoEnterSettleMs: 0,
      sleep: async () => {},
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();

    // 1. Fast working -> idle finishes before `superwhisper stop` exits
    const stopPromise = provider.execute("stop", { autoEnter: true });
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(resolveStop).not.toBeNull();

    phase = "working";
    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));
    phase = "idle";
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));

    resolveStop!({ exitCode: 0, stdout: "", stderr: "" });
    await stopPromise;
    for (let i = 0; i < 15; i++) await Promise.resolve();
    expect(countReturns()).toBe(1);

    // 2. Subsequent unrelated desktop-hotkey dictation must NOT get a stranded rogue Return
    phase = "recording";
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    phase = "working";
    emitFollowLine!(makeBarJson({ alt: "working", class: "working" }));
    phase = "idle";
    emitFollowLine!(makeBarJson({ alt: "idle", class: "idle" }));
    for (let i = 0; i < 15; i++) await Promise.resolve();
    expect(countReturns()).toBe(1);

    // 3. Failed stop (exitCode !== 0) disarms autoEnter cleanly
    phase = "recording";
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    failNextStop = "exit";
    const failExitRes = await provider.execute("stop", { autoEnter: true });
    expect(failExitRes.ok).toBe(false);
    phase = "complete";
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(countReturns()).toBe(1);

    // 4. Thrown stop error also disarms autoEnter cleanly
    phase = "recording";
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    failNextStop = "throw";
    const failThrowRes = await provider.execute("stop", { autoEnter: true });
    expect(failThrowRes.ok).toBe(false);
    phase = "complete";
    emitFollowLine!(makeBarJson({ alt: "complete", class: "complete" }));
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(countReturns()).toBe(1);

    provider.stop();
  });

  test("F9: transient audio show failure preserves activeMicMuted, devices, and mic-muted dictation guard", async () => {
    let failAudio = false;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase: "idle" }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: "idle", class: "idle" }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        if (failAudio) {
          return { exitCode: 124, stdout: "", stderr: "timed out" };
        }
        return {
          exitCode: 0,
          stdout: makeAudioShowJson({ usbMicMuted: true }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    await provider.refreshNow();
    expect(provider.snapshot().activeMicMuted).toBe(true);
    expect(provider.snapshot().devices).toHaveLength(2);
    expect(provider.snapshot().activeDeviceName).toBe(USB_MIC_NAME);
    expect(provider.snapshot().activeDeviceLabel).toBe("USB Studio Mic");

    // Transient audio show failure must preserve mic mute & device list
    failAudio = true;
    await provider.refreshNow();
    expect(provider.snapshot().activeMicMuted).toBe(true);
    expect(provider.snapshot().devices).toHaveLength(2);
    expect(provider.snapshot().activeDeviceName).toBe(USB_MIC_NAME);
    expect(provider.snapshot().activeDeviceLabel).toBe("USB Studio Mic");

    const startRes = await provider.execute("start");
    expect(startRes.ok).toBe(false);
    expect(startRes.code).toBe("mic_muted");

    const toggleRes = await provider.execute("toggle");
    expect(toggleRes.ok).toBe(false);
    expect(toggleRes.code).toBe("mic_muted");

    provider.stop();
  });

  test("F10: in-flight pollOnce does not clobber newer live --follow phase transitions", async () => {
    let emitFollowLine: ((line: string) => void) | null = null;
    let resolveAudioShow: ((res: CommandResult) => void) | null = null;
    let holdAudio = false;

    const runCommand: RunCommand = async (cmd) => {
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return { exitCode: 0, stdout: makeStatusJson({ phase: "idle" }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status") {
        return { exitCode: 0, stdout: makeBarJson({ alt: "idle", class: "idle" }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        if (holdAudio) {
          holdAudio = false;
          return new Promise((resolve) => {
            resolveAudioShow = resolve;
          });
        }
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor: new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      }),
      pollIntervalMs: 60_000,
      enableFollow: true,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
      startFollow: (onLine) => {
        emitFollowLine = onLine;
        return { stop() {} };
      },
    });

    provider.start(() => {}, { id: "superwhisper" });
    await provider.refreshNow();
    expect(provider.snapshot().phase).toBe("idle");

    // 1. Poll starts while status returns "idle" and audio show stays in flight
    holdAudio = true;
    const pollPromise = provider.refreshNow();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    expect(resolveAudioShow).not.toBeNull();

    // 2. Live --follow advances phase to "recording" while pollOnce is still in flight
    emitFollowLine!(makeBarJson({ alt: "recording", class: "recording" }));
    expect(provider.snapshot().phase).toBe("recording");
    expect(provider.snapshot().recordingSeconds).toBe(0);

    // 3. Stale pollOnce completes with fresh audio state (muted=true) -> must preserve live "recording" phase AND apply audio update
    resolveAudioShow!({
      exitCode: 0,
      stdout: makeAudioShowJson({ usbMicMuted: true }),
      stderr: "",
    });
    await pollPromise;

    expect(provider.snapshot().phase).toBe("recording");
    expect(provider.snapshot().recordingSeconds).toBe(0);
    expect(provider.snapshot().activeMicMuted).toBe(true);

    provider.stop();
  });
});

describe("BridgeServer + SuperwhisperProvider WebSocket seam", () => {
  let tempDir = "";
  let server: BridgeServer | null = null;
  let deckConfig: DeckConfigModule | null = null;
  let ws: WebSocket | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-superwhisper-hub-"));
  });

  afterEach(() => {
    ws?.close();
    ws = null;
    server?.stop();
    server = null;
    deckConfig?.stop();
    deckConfig = null;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("includes widgets['superwhisper'] on-demand when omitted from DeckConfig and routes toggle action over WebSocket", async () => {
    const deckPath = join(tempDir, "config.yaml");
    writeFileSync(
      deckPath,
      `
face: airport
grid:
  columns: 12
widgets:
  - id: system-clock
    title: Clock
    enabled: true
`,
      "utf8",
    );

    let phase: SuperwhisperPhase = "idle";
    let locked = false;
    const calls: string[][] = [];

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      calls.push([...cmd]);
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        return {
          exitCode: 0,
          stdout: makeStatusJson({
            phase,
            ready: true,
            recording_seconds: phase === "recording" ? 1.0 : null,
          }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "status" &&
        cmd[2] === "--bar"
      ) {
        return {
          exitCode: 0,
          stdout: makeBarJson({ alt: phase, class: phase }),
          stderr: "",
        };
      }
      if (
        cmd[0] === "superwhisper" &&
        cmd[1] === "audio" &&
        cmd[2] === "show"
      ) {
        return {
          exitCode: 0,
          stdout: makeAudioShowJson(),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        phase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "stop") {
        phase = "idle";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const superwhisperProvider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: MISSING_CLOUD_USAGE_PATH,
    });

    deckConfig = new DeckConfigModule({ configPath: deckPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      deckConfig,
      providers: [superwhisperProvider],
    });
    const info = server.start();

    // Ensure initial poll completes before opening WS so snapshot has live state
    await superwhisperProvider.refreshNow();

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);

    const snapshot = await messages.next();
    expect(snapshot.type).toBe("snapshot");
    if (snapshot.type !== "snapshot") throw new Error("Expected snapshot");
    expect(snapshot.state.config.widgets.map((w) => w.id)).toEqual([
      "system-clock",
    ]);
    const swInitial = snapshot.state.widgets[
      "superwhisper"
    ] as SuperwhisperState;
    expect(swInitial.available).toBe(true);
    expect(swInitial.phase).toBe("idle");
    expect(swInitial.model).toBe("Offline Lite");
    expect(swInitial.activeDeviceLabel).toBe("USB Studio Mic");

    // Dispatch toggle over WebSocket -> superwhisper start + patch + action_ack
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "sw-1",
        target: "superwhisper",
        action: "toggle",
      }),
    );

    const received: ServerMessage[] = [await messages.next(), await messages.next()];
    const patchMsg = received.find((m) => m.type === "patch");
    const ackMsg = received.find((m) => m.type === "action_ack");

    expect(patchMsg).toBeDefined();
    if (patchMsg?.type === "patch") {
      const updated = patchMsg.patch.widgets?.[
        "superwhisper"
      ] as SuperwhisperState;
      expect(updated.phase).toBe("recording");
    }

    expect(ackMsg).toBeDefined();
    if (ackMsg?.type === "action_ack") {
      expect(ackMsg.requestId).toBe("sw-1");
      expect(ackMsg.target).toBe("superwhisper");
      expect(ackMsg.action).toBe("toggle");
      expect(ackMsg.result.ok).toBe(true);
    }
    expect(calls).toContainEqual(["superwhisper", "start"]);

    // When hyprlock is active, WebSocket action is refused with code: "locked"
    locked = true;
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "sw-2",
        target: "superwhisper",
        action: "toggle",
      }),
    );

    const lockedAck = await messages.next();
    expect(lockedAck.type).toBe("action_ack");
    if (lockedAck.type === "action_ack") {
      expect(lockedAck.requestId).toBe("sw-2");
      expect(lockedAck.result.ok).toBe(false);
      expect(lockedAck.result.code).toBe("locked");
    }
  });

  test("does not drop postActionRefresh across stop() -> start() when a prior generation refresh finishes late (P2 F12)", async () => {
    let statusPolls = 0;
    let holdFirstActionPoll = false;
    let resolveFirstActionPoll: ((res: CommandResult) => void) | null = null;
    let currentPhase = "idle";

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "superwhisper" && cmd[1] === "start") {
        currentPhase = "recording";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        statusPolls += 1;
        if (holdFirstActionPoll) {
          holdFirstActionPoll = false;
          return new Promise<CommandResult>((resolve) => {
            resolveFirstActionPoll = resolve;
          });
        }
        return { exitCode: 0, stdout: makeStatusJson({ phase: currentPhase }), stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio") {
        return { exitCode: 0, stdout: makeAudioShowJson(), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createSuperwhisperProvider({
      runCommand,
      actionExecutor,
      enableFollow: false,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, { id: "superwhisper" });
    await Bun.sleep(5);

    // Action 1 starts a postActionRefresh in gen=1 that stays pending across stop() -> start()
    holdFirstActionPoll = true;
    await provider.execute("start");
    expect(resolveFirstActionPoll).not.toBeNull();

    provider.stop();
    provider.start(() => {}, { id: "superwhisper" });
    await Bun.sleep(5);

    const pollsBeforeAction2 = statusPolls;
    await provider.execute("start");
    await Bun.sleep(5);

    // Stale gen=1 poll finally settles — must NOT clobber or drop Action 2's refresh
    resolveFirstActionPoll!({
      exitCode: 0,
      stdout: makeStatusJson({ phase: "idle" }),
      stderr: "",
    });
    await Bun.sleep(5);

    expect(statusPolls).toBeGreaterThan(pollsBeforeAction2);
    expect(provider.snapshot().phase).toBe("recording");
    provider.stop();
  });
});
