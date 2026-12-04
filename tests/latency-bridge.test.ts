import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  SessionLockMonitor,
  createFastHyprlockProbe,
  type CommandResult,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import {
  createHyprlandIpcExecutor,
  formatHyprlandSocketCommand,
  queryHyprlandSocket1,
  resolveHyprlandSocketPaths,
} from "../src/bridge/hyprland-ipc.ts";
import { queryHyprlandSocket1 as reexportedQueryHyprlandSocket1 } from "../src/bridge/hyprland-state.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import { createMediaAudioProvider } from "../src/bridge/widgets/media-audio.ts";
import { createSuperwhisperProvider } from "../src/bridge/widgets/superwhisper.ts";
import type {
  ActionResult,
  ServerMessage,
  WidgetConfig,
  WidgetProvider,
} from "../src/shared/types.ts";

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
      const existing = queue.shift();
      if (existing) return Promise.resolve(existing);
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

describe("HyprlandIpcClient", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-ipc-test-"));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("formatHyprlandSocketCommand maps dispatch, -j, and plain commands and rejects unsafe/unsupported args", () => {
    expect(formatHyprlandSocketCommand(["dispatch", "workspace", "3"])).toBe(
      "dispatch workspace 3",
    );
    expect(
      formatHyprlandSocketCommand(["dispatch", "sendshortcut", ", Return, "]),
    ).toBe("dispatch sendshortcut , Return, ");
    expect(
      formatHyprlandSocketCommand(["dispatch", "focuswindow", "address:0x123"]),
    ).toBe("dispatch focuswindow address:0x123");
    expect(
      formatHyprlandSocketCommand(["dispatch", "togglespecialworkspace"]),
    ).toBe("dispatch togglespecialworkspace");
    expect(formatHyprlandSocketCommand(["-j", "workspaces"])).toBe(
      "j/workspaces",
    );
    expect(
      formatHyprlandSocketCommand(["-j", "getoption", "general:border_size"]),
    ).toBe("j/getoption general:border_size");
    expect(formatHyprlandSocketCommand(["version"])).toBe("version");

    // Rejects empty, malformed, control-char injection, and unsupported CLI flags
    expect(formatHyprlandSocketCommand([])).toBeNull();
    expect(formatHyprlandSocketCommand(["dispatch"])).toBeNull();
    expect(formatHyprlandSocketCommand(["-j"])).toBeNull();
    expect(
      formatHyprlandSocketCommand(["--batch", "dispatch workspace 1"]),
    ).toBeNull();
    expect(
      formatHyprlandSocketCommand(["-i", "0", "dispatch", "workspace", "1"]),
    ).toBeNull();
    expect(
      formatHyprlandSocketCommand(["dispatch", "workspace", "1\nexec evil"]),
    ).toBeNull();
    expect(
      formatHyprlandSocketCommand(["dispatch", "workspace", "1\rexec evil"]),
    ).toBeNull();
    expect(
      formatHyprlandSocketCommand(["dispatch", "workspace", "1\0exec evil"]),
    ).toBeNull();
  });

  test("re-exports queryHyprlandSocket1 from hyprland-state and resolves socket paths", () => {
    expect(reexportedQueryHyprlandSocket1).toBe(queryHyprlandSocket1);

    const hyprDir = join(tempDir, "hypr", "sig-test");
    mkdirSync(hyprDir, { recursive: true });
    const sock1 = join(hyprDir, ".socket.sock");
    const sock2 = join(hyprDir, ".socket2.sock");
    writeFileSync(sock1, "", "utf8");
    writeFileSync(sock2, "", "utf8");

    const paths = resolveHyprlandSocketPaths({
      HYPRLAND_INSTANCE_SIGNATURE: "sig-test",
      XDG_RUNTIME_DIR: tempDir,
    });
    expect(paths).toEqual({ socket1: sock1, socket2: sock2 });
    expect(resolveHyprlandSocketPaths({})).toEqual({
      socket1: null,
      socket2: null,
    });
  });

  test("createHyprlandIpcExecutor dispatches over Unix socket, surfaces dispatcher errors, and falls back to runCommand when unavailable", async () => {
    const socket1Path = join(tempDir, ".socket.sock");
    const receivedCommands: string[] = [];

    const server = Bun.listen({
      unix: socket1Path,
      socket: {
        data(socket, data) {
          const cmd = Buffer.from(data).toString("utf8");
          receivedCommands.push(cmd);
          if (cmd.includes("invalid-arg")) {
            socket.write("sendshortcut: invalid args\n");
          } else {
            socket.write("ok");
          }
          socket.end();
        },
      },
    });

    const fallbackCalls: string[][] = [];
    const runCommand: RunCommand = async (cmd) => {
      fallbackCalls.push([...cmd]);
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    };

    try {
      const ipc = createHyprlandIpcExecutor({ socket1Path, timeoutMs: 1000 });
      const executor = new ActionExecutor({
        runCommand,
        hyprlandIpc: ipc,
        isLocked: async () => false,
      });

      // 1. workspace.focus uses socket directly without spawning hyprctl
      const wsRes = await executor.execute({
        kind: "workspace.focus",
        workspace: 3,
      });
      expect(wsRes.ok).toBe(true);
      expect(wsRes.timing).toBeDefined();
      expect(wsRes.timing?.bridgeMs).toBe(0);
      expect(wsRes.timing?.lockMs).toBeGreaterThanOrEqual(0);
      expect(wsRes.timing?.execMs).toBeGreaterThanOrEqual(0);
      expect(fallbackCalls).toHaveLength(0);

      // 2. hyprctl sendshortcut preserves trailing space and detects dispatcher error
      const okShortcut = await executor.execute({
        kind: "hyprctl",
        args: ["dispatch", "sendshortcut", ", Return, "],
      });
      expect(okShortcut.ok).toBe(true);

      const errShortcut = await executor.execute({
        kind: "hyprctl",
        args: ["dispatch", "sendshortcut", "invalid-arg"],
      });
      expect(errShortcut.ok).toBe(false);
      expect(errShortcut.code).toBe("error");
      expect(errShortcut.message).toContain("sendshortcut: invalid args");
      expect(fallbackCalls).toHaveLength(0);

      // 3. Unsupported flag (--batch) returns null from IPC and falls back transparently to runCommand
      const batchRes = await executor.execute({
        kind: "hyprctl",
        args: ["--batch", "dispatch workspace 1 ; dispatch workspace 2"],
      });
      expect(batchRes.ok).toBe(true);
      expect(fallbackCalls).toEqual([
        [
          "hyprctl",
          "--batch",
          "dispatch workspace 1 ; dispatch workspace 2",
        ],
      ]);

      expect(receivedCommands).toEqual([
        "dispatch workspace 3",
        "dispatch sendshortcut , Return, ",
        "dispatch sendshortcut invalid-arg",
      ]);

      // 4. Missing socket returns null from IPC and falls back transparently to runCommand
      const missingIpc = createHyprlandIpcExecutor({
        socket1Path: join(tempDir, "missing.sock"),
      });
      expect(await missingIpc(["dispatch", "workspace", "1"])).toBeNull();

      fallbackCalls.length = 0;
      const fallbackExecutor = new ActionExecutor({
        runCommand,
        hyprlandIpc: missingIpc,
        isLocked: async () => false,
      });
      const moveRes = await fallbackExecutor.execute({
        kind: "workspace.moveActive",
        workspace: 4,
      });
      expect(moveRes.ok).toBe(true);
      expect(fallbackCalls).toEqual([
        ["hyprctl", "dispatch", "movetoworkspace", "4"],
      ]);
    } finally {
      server.stop(true);
    }
  });
});

describe("createFastHyprlockProbe caching, PID fast path, and invalidation", () => {
  let fakeProc = "";

  beforeEach(() => {
    fakeProc = mkdtempSync(join(tmpdir(), "omaslate-fast-lock-"));
    mkdirSync(join(fakeProc, "100"));
    writeFileSync(join(fakeProc, "100", "comm"), "systemd\n", "utf8");
  });

  afterEach(() => {
    if (fakeProc) {
      try {
        chmodSync(fakeProc, 0o755);
      } catch {
        // Ignore cleanup chmod errors.
      }
      rmSync(fakeProc, { recursive: true, force: true });
    }
  });

  test("caches probe result for cacheTtlMs, invalidates immediately, and checks lastLockedPid before scanning /proc", async () => {
    let nowMs = 1_000;
    const probe = createFastHyprlockProbe({
      procDir: fakeProc,
      cacheTtlMs: 150,
      now: () => nowMs,
    });

    // 1. Cold scan -> false, cached for 150ms
    expect(await probe()).toBe(false);

    // Add hyprlock while within cache TTL -> still returns cached false
    mkdirSync(join(fakeProc, "404"));
    writeFileSync(join(fakeProc, "404", "comm"), "hyprlock\n", "utf8");
    nowMs += 100;
    expect(await probe()).toBe(false);

    // Explicit invalidate clears cache immediately -> discovers PID 404
    probe.invalidate();
    expect(await probe()).toBe(true);

    // 2. After TTL expires, lastLockedPid fast path reads /proc/404/comm directly without needing readdirSync
    nowMs += 200;
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      // Execute-only (0o111) prevents readdirSync(fakeProc) while still allowing direct readFileSync(fakeProc/404/comm)
      chmodSync(fakeProc, 0o111);
      expect(await probe()).toBe(true);
      chmodSync(fakeProc, 0o755);
    } else {
      expect(await probe()).toBe(true);
    }

    // 3. When PID 404 exits and a new PID 505 starts, fast path misses and full scan finds 505
    rmSync(join(fakeProc, "404"), { recursive: true, force: true });
    mkdirSync(join(fakeProc, "505"));
    writeFileSync(join(fakeProc, "505", "comm"), "hyprlock\n", "utf8");
    nowMs += 200;
    expect(await probe()).toBe(true);

    // 4. Removing 505 returns false after TTL
    rmSync(join(fakeProc, "505"), { recursive: true, force: true });
    nowMs += 200;
    expect(await probe()).toBe(false);
  });

  test("SessionLockMonitor invalidates probe cache before each poll and ActionExecutor invalidates after hyprlock shell commands", async () => {
    let nowMs = 5_000;
    const probe = createFastHyprlockProbe({
      procDir: fakeProc,
      cacheTtlMs: 60_000,
      now: () => nowMs,
    });

    // Prime cache with unlocked state
    expect(await probe()).toBe(false);

    // Hyprlock starts while cache is still hot (60s TTL)
    mkdirSync(join(fakeProc, "707"));
    writeFileSync(join(fakeProc, "707", "comm"), "hyprlock\n", "utf8");
    expect(await probe()).toBe(false);

    // SessionLockMonitor must invalidate cache before checking and see true immediately
    const transitions: boolean[] = [];
    const monitor = new SessionLockMonitor({
      isLocked: probe,
      intervalMs: 60_000,
    });
    monitor.start((locked) => transitions.push(locked));
    await monitor.checkNow();
    expect(transitions).toEqual([true]);
    monitor.stop();

    // Remove hyprlock and re-prime unlocked cache
    rmSync(join(fakeProc, "707"), { recursive: true, force: true });
    probe.invalidate();
    expect(await probe()).toBe(false);

    // ActionExecutor executing a shell command mentioning hyprlock invalidates the probe cache immediately
    const runCommand: RunCommand = async () => {
      mkdirSync(join(fakeProc, "808"));
      writeFileSync(join(fakeProc, "808", "comm"), "hyprlock\n", "utf8");
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const executor = new ActionExecutor({ runCommand, isLocked: probe });
    const lockCmdRes = await executor.execute({
      kind: "shell",
      command: "hyprlock",
    });
    expect(lockCmdRes.ok).toBe(true);

    // Immediately after, without advancing time past 60s TTL, next action sees locked!
    const blocked = await executor.execute({
      kind: "workspace.focus",
      workspace: 1,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("locked");
  });
});

describe("BridgeServer ping/pong and action_ack timing telemetry", () => {
  let tempDir = "";
  let server: BridgeServer | null = null;
  let ws: WebSocket | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-ws-latency-"));
  });

  afterEach(() => {
    ws?.close();
    ws = null;
    server?.stop();
    server = null;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("handles WS ping/pong round-trip, rejects invalid ping, and attaches timing telemetry to action_ack", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: dummy
    enabled: true
`,
      "utf8",
    );

    const dummyProvider: WidgetProvider<{ ready: boolean }> = {
      id: "dummy",
      start() {},
      stop() {},
      snapshot: () => ({ ready: true }),
      execute: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
    };

    const executor = new ActionExecutor({
      runCommand: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }),
      isLocked: async () => false,
    });

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
      providers: [dummyProvider],
      actionHandler: (_target, action, payload) =>
        executor.executeCoreAction(action, payload),
    });

    const info = server.start();
    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);

    const snap = await messages.next();
    expect(snap.type).toBe("snapshot");

    // 1. Valid ping returns pong with echoed clientTime and numeric serverTime
    const clientTime = 123456.78;
    ws.send(JSON.stringify({ type: "ping", clientTime }));
    const pong = await messages.next();
    expect(pong.type).toBe("pong");
    if (pong.type === "pong") {
      expect(pong.clientTime).toBe(clientTime);
      expect(typeof pong.serverTime).toBe("number");
      expect(Number.isFinite(pong.serverTime)).toBe(true);
    }

    // 2. Invalid ping (non-numeric clientTime) returns error
    ws.send(JSON.stringify({ type: "ping", clientTime: "not-a-number" }));
    const badPing = await messages.next();
    expect(badPing.type).toBe("error");

    // 3. Core action routed through ActionExecutor merges bridgeMs + lockMs + execMs
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "core-timing-1",
        target: "core",
        action: "workspace.focus",
        payload: { workspace: 2 },
      }),
    );
    const coreAck = await messages.next();
    expect(coreAck.type).toBe("action_ack");
    if (coreAck.type === "action_ack") {
      expect(coreAck.result.ok).toBe(true);
      expect(coreAck.result.timing).toBeDefined();
      expect(typeof coreAck.result.timing?.bridgeMs).toBe("number");
      expect(coreAck.result.timing!.bridgeMs).toBeGreaterThanOrEqual(0);
      expect(typeof coreAck.result.timing?.lockMs).toBe("number");
      expect(typeof coreAck.result.timing?.execMs).toBe("number");
    }

    // 4. Widget action without provider-supplied timing still receives bridgeMs
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "widget-timing-1",
        target: "dummy",
        action: "noop",
      }),
    );
    const widgetAck = await messages.next();
    expect(widgetAck.type).toBe("action_ack");
    if (widgetAck.type === "action_ack") {
      expect(widgetAck.result.ok).toBe(true);
      expect(widgetAck.result.timing).toBeDefined();
      expect(typeof widgetAck.result.timing?.bridgeMs).toBe("number");
      expect(widgetAck.result.timing!.bridgeMs).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("Non-blocking post-action refreshes", () => {
  test("MediaAudioProvider.execute applies optimistic audio/mic state immediately, coalesces slow refreshAudio without spawning playerctl, and keeps media domain isolated", async () => {
    let sinkVolume = 0.5;
    let sinkMuted = false;
    let micMuted = false;
    let mediaStatus = "Paused";
    let releaseSlowAudioPoll: (() => void) | null = null;
    let slowAudioPollMode = false;
    let audioPollInvocations = 0;
    let mediaPollInvocations = 0;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "playerctl" && cmd[1] === "-l") {
        return { exitCode: 0, stdout: "spotify\n", stderr: "" };
      }
      if (cmd[0] === "playerctl" && cmd.includes("metadata")) {
        mediaPollInvocations += 1;
        return {
          exitCode: 0,
          stdout: `${mediaStatus}\tSong\tArtist\t\tspotify\t\t/track/1\t10000000\t180000000\n`,
          stderr: "",
        };
      }
      if (cmd[0] === "playerctl" && cmd.includes("play-pause")) {
        mediaStatus = mediaStatus === "Playing" ? "Paused" : "Playing";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "get-volume") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") {
          audioPollInvocations += 1;
          if (slowAudioPollMode) {
            await new Promise<void>((resolve) => {
              releaseSlowAudioPoll = resolve;
            });
          }
          return {
            exitCode: 0,
            stdout: `Volume: ${sinkVolume.toFixed(2)}${sinkMuted ? " [MUTED]" : ""}\n`,
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: `Volume: 1.00${micMuted ? " [MUTED]" : ""}\n`,
          stderr: "",
        };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "inspect") {
        return {
          exitCode: 0,
          stdout: '  * node.description = "USB Studio Mic"\n',
          stderr: "",
        };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "set-mute") {
        if (cmd[2] === "@DEFAULT_AUDIO_SINK@") sinkMuted = !sinkMuted;
        if (cmd[2] === "@DEFAULT_AUDIO_SOURCE@") micMuted = !micMuted;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "set-volume") {
        const arg = cmd[cmd.length - 1] ?? "";
        if (arg.endsWith("%+")) {
          sinkVolume = Math.min(1, sinkVolume + Number.parseInt(arg, 10) / 100);
        } else if (arg.endsWith("%-")) {
          sinkVolume = Math.max(0, sinkVolume - Number.parseInt(arg, 10) / 100);
        } else if (arg.endsWith("%")) {
          sinkVolume = Number.parseInt(arg, 10) / 100;
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    let pendingFallback: (() => void) | null = null;
    const provider = createMediaAudioProvider({
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
      mediaActionFallbackMs: 250,
      setTimeoutFn: (fn) => {
        pendingFallback = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {
        pendingFallback = null;
      },
    });

    const emitted: unknown[] = [];
    provider.start((s) => emitted.push(s), { id: "media-audio" });
    await provider.refreshNow();

    // Enable slow background audio polling: execute() MUST NOT wait for releaseSlowAudioPoll!
    slowAudioPollMode = true;
    const audioPollsBefore = audioPollInvocations;
    const mediaPollsBefore = mediaPollInvocations;

    const muteRes = await provider.execute("toggleMute");
    expect(muteRes.ok).toBe(true);
    expect(provider.snapshot().audio.muted).toBe(true);
    expect(releaseSlowAudioPoll).not.toBeNull();

    // Burst additional audio actions while slow audio poll #1 is still blocked -> optimistic updates apply immediately and refreshes coalesce
    const volRes = await provider.execute("setVolume", { volumePercent: 80 });
    expect(volRes.ok).toBe(true);
    expect(provider.snapshot().audio.volumePercent).toBe(80);

    const adjRes = await provider.execute("adjustVolume", { delta: -5 });
    expect(adjRes.ok).toBe(true);
    expect(provider.snapshot().audio.volumePercent).toBe(75);

    const micRes = await provider.execute("toggleMicMute");
    expect(micRes.ok).toBe(true);
    expect(provider.snapshot().mic.muted).toBe(true);

    // ZERO playerctl metadata polls were launched by audio actions, and only ONE audio poll ran during the burst!
    expect(mediaPollInvocations).toBe(mediaPollsBefore);
    expect(audioPollInvocations).toBe(audioPollsBefore + 1);

    // Media action returns immediately without blocking on slow audio poll and without Bridge-side optimistic status mutation
    const playRes = await provider.execute("playPause");
    expect(playRes.ok).toBe(true);
    expect(provider.snapshot().media.status).toBe("Paused");
    expect(pendingFallback).not.toBeNull();

    // Releasing slow audio poll #1 triggers ONE trailing coalesced audio refresh to reconcile final audio/mic state
    slowAudioPollMode = false;
    const done1 = releaseSlowAudioPoll!;
    releaseSlowAudioPoll = null;
    done1();
    for (let i = 0; i < 12; i++) await Promise.resolve();

    expect(audioPollInvocations).toBe(audioPollsBefore + 2);
    expect(provider.snapshot().audio.volumePercent).toBe(75);
    expect(provider.snapshot().audio.muted).toBe(true);
    expect(provider.snapshot().mic.muted).toBe(true);

    // Firing the media fallback refresh updates media status cleanly without touching audio
    const audioBeforeMediaFallback = audioPollInvocations;
    pendingFallback!();
    for (let i = 0; i < 12; i++) await Promise.resolve();
    expect(provider.snapshot().media.status).toBe("Playing");
    expect(audioPollInvocations).toBe(audioBeforeMediaFallback);

    provider.stop();
  });

  test("SuperwhisperProvider.execute applies optimistic unmuteMic/selectDevice and returns immediately before slow refreshNow finishes", async () => {
    const MIC_A = "alsa_input.usb-Mic_A";
    const MIC_B = "alsa_input.pci-Mic_B";
    let micAMuted = true;
    let activeDevice = MIC_A;
    let slowPollMode = false;
    let releaseSlowPoll: (() => void) | null = null;
    let statusPolls = 0;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd.length === 2) {
        statusPolls += 1;
        if (slowPollMode) {
          await new Promise<void>((resolve) => {
            releaseSlowPoll = resolve;
          });
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            phase: "idle",
            ready: true,
            recording_seconds: null,
          }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "status" && cmd[2] === "--bar") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ alt: "idle", class: "idle" }),
          stderr: "",
        };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio" && cmd[2] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            effectiveDevice: activeDevice,
            devices: [
              {
                name: MIC_A,
                label: "USB Mic A",
                selected: activeDevice === MIC_A,
                mute: micAMuted,
              },
              {
                name: MIC_B,
                label: "Built-in Mic B",
                selected: activeDevice === MIC_B,
                mute: false,
              },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd[0] === "wpctl" && cmd[1] === "set-mute") {
        micAMuted = false;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "superwhisper" && cmd[1] === "audio" && cmd[2] === "select") {
        activeDevice = cmd[3] ?? activeDevice;
        return { exitCode: 0, stdout: "", stderr: "" };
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
      pollIntervalMs: 60_000,
      enableFollow: false,
      cloudUsagePath: "/tmp/omaslate-nonexistent-cloud-usage.json",
    });

    const emitted: Array<{ muted: boolean; device?: string }> = [];
    provider.start(
      (s) =>
        emitted.push({ muted: s.activeMicMuted, device: s.activeDeviceName }),
      { id: "superwhisper" },
    );
    await provider.refreshNow();
    expect(provider.snapshot().activeMicMuted).toBe(true);

    // Enable slow background poll: execute() MUST return before releaseSlowPoll!
    slowPollMode = true;
    const pollsBefore = statusPolls;

    const unmuteRes = await provider.execute("unmuteMic");
    expect(unmuteRes.ok).toBe(true);
    expect(provider.snapshot().activeMicMuted).toBe(false);
    expect(
      provider.snapshot().devices.find((d) => d.name === MIC_A)?.mute,
    ).toBe(false);
    expect(releaseSlowPoll).not.toBeNull();

    const selectRes = await provider.execute("selectDevice", { name: MIC_B });
    expect(selectRes.ok).toBe(true);
    expect(provider.snapshot().activeDeviceName).toBe(MIC_B);
    expect(provider.snapshot().activeDeviceLabel).toBe("Built-in Mic B");
    expect(provider.snapshot().activeMicMuted).toBe(false);

    // Only one in-flight background poll during burst
    expect(statusPolls).toBe(pollsBefore + 1);

    // Release slow poll -> triggers one trailing coalesced refresh
    slowPollMode = false;
    const done = releaseSlowPoll!;
    releaseSlowPoll = null;
    done();
    for (let i = 0; i < 12; i++) await Promise.resolve();

    expect(statusPolls).toBe(pollsBefore + 2);
    expect(provider.snapshot().activeDeviceName).toBe(MIC_B);
    expect(emitted.length).toBeGreaterThanOrEqual(2);

    provider.stop();
  });
});
