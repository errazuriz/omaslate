import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import {
  BridgeServer,
  isAllowedHostHeader,
  sanitizeConfigForBoard,
} from "../src/bridge/server.ts";
import { createMacropadProvider } from "../src/bridge/widgets/macropad.ts";
import type {
  ActionResult,
  MacropadState,
  ServerMessage,
  WidgetConfig,
  WidgetId,
  WidgetProvider,
  WidgetProviderFactory,
} from "../src/shared/types.ts";

interface FakeCounterState {
  count: number;
  label: string;
}

class FakeCounterProvider implements WidgetProvider<FakeCounterState> {
  public readonly id = "fake-counter";
  public started = false;
  public stoppedCount = 0;
  public lastAction: { action: string; payload?: unknown } | null = null;

  private state: FakeCounterState = { count: 0, label: "init" };
  private emitFn: ((state: FakeCounterState) => void) | null = null;

  public start(
    emit: (state: FakeCounterState) => void,
    config: WidgetConfig,
  ): void {
    this.started = true;
    this.emitFn = emit;
    const label =
      typeof config.options?.label === "string"
        ? config.options.label
        : "counter";
    this.state = { ...this.state, label };
  }

  public stop(): void {
    this.started = false;
    this.stoppedCount += 1;
    this.emitFn = null;
  }

  public snapshot(): FakeCounterState {
    return { ...this.state };
  }

  public push(next: FakeCounterState): void {
    this.state = { ...next };
    this.emitFn?.(this.snapshot());
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    this.lastAction = { action, payload };
    if (action === "increment") {
      const by =
        typeof payload === "object" &&
        payload !== null &&
        "by" in payload &&
        typeof (payload as { by: unknown }).by === "number"
          ? (payload as { by: number }).by
          : 1;
      this.push({ ...this.state, count: this.state.count + by });
      return { ok: true, code: "ok", data: { count: this.state.count } };
    }
    return { ok: false, code: "invalid_action", message: `Unknown: ${action}` };
  }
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

describe("BridgeServer State Hub", () => {
  let tempDir: string;
  let server: BridgeServer | null = null;
  let ws: WebSocket | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-hub-test-"));
  });

  afterEach(() => {
    ws?.close();
    ws = null;
    server?.stop();
    server = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("pushes initial snapshot, broadcasts live widget patches, and handles action_ack round-trip", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: fake-counter
    title: Fake Counter
    enabled: true
    options:
      label: bench
`,
      "utf8",
    );

    const deckConfig = new DeckConfigModule({ configPath });
    const counter = new FakeCounterProvider();
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
      providers: [counter],
    });

    const info = server.start();
    expect(counter.started).toBe(true);

    // Health check endpoint responds cleanly
    const healthRes = await fetch(`${info.url}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; widgets: string[] };
    expect(health.ok).toBe(true);
    expect(health.widgets).toEqual(["fake-counter"]);

    // Connect real WebSocket client
    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);

    // 1. Immediate initial snapshot
    const initial = await messages.next();
    expect(initial.type).toBe("snapshot");
    if (initial.type !== "snapshot") throw new Error("Expected snapshot");
    expect(initial.state.config.face).toBe("airport");
    expect(initial.state.configError).toBeNull();
    expect(initial.state.locked).toBe(false);
    expect(initial.state.widgets["fake-counter"]).toEqual({
      count: 0,
      label: "bench",
    });

    // 2. Live push when widget provider emits
    counter.push({ count: 5, label: "bench" });
    const livePatch = await messages.next();
    expect(livePatch.type).toBe("patch");
    if (livePatch.type !== "patch") throw new Error("Expected patch");
    expect(livePatch.patch.widgets?.["fake-counter"]).toEqual({
      count: 5,
      label: "bench",
    });

    // 3. Action dispatch + action_ack round-trip
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "req-42",
        target: "fake-counter",
        action: "increment",
        payload: { by: 3 },
      }),
    );

    // Expect both patch (from increment pushing count: 8) and action_ack (order may vary)
    const received = [await messages.next(), await messages.next()];
    const ack = received.find((m) => m.type === "action_ack");
    const patchAfterAction = received.find((m) => m.type === "patch");

    expect(ack).toBeDefined();
    if (ack?.type === "action_ack") {
      expect(ack.requestId).toBe("req-42");
      expect(ack.target).toBe("fake-counter");
      expect(ack.action).toBe("increment");
      expect(ack.result).toMatchObject({
        ok: true,
        code: "ok",
        data: { count: 8 },
      });
      expect(ack.result.timing?.bridgeMs).toBeGreaterThanOrEqual(0);
    }
    expect(patchAfterAction?.type).toBe("patch");
    if (patchAfterAction?.type === "patch") {
      expect(patchAfterAction.patch.widgets?.["fake-counter"]).toEqual({
        count: 8,
        label: "bench",
      });
    }

    // 4. Reloading DeckConfig to disable the widget stops provider and notifies client
    writeFileSync(
      configPath,
      `
face: omarchy
grid:
  columns: 2
widgets:
  - id: fake-counter
    enabled: false
`,
      "utf8",
    );
    deckConfig.reload();

    const configPatch = await messages.next();
    expect(configPatch.type).toBe("patch");
    if (configPatch.type === "patch") {
      expect(configPatch.patch.config?.face).toBe("omarchy");
      expect(configPatch.patch.removedWidgets).toEqual(["fake-counter"]);
    }
    expect(counter.started).toBe(false);
    expect(counter.stoppedCount).toBe(1);
  });

  test("routes core workspace and macropad actions through ActionExecutor and refuses when locked", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: macropad
    title: Macropad
    enabled: true
macropad:
  columns: 2
  buttons:
    - id: term
      label: Terminal
      icon: terminal
      action:
        kind: hyprctl
        args: ["dispatch", "exec", "alacritty"]
`,
      "utf8",
    );

    const executedCmds: string[][] = [];
    const runCommand: RunCommand = async (cmd) => {
      executedCmds.push([...cmd]);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    let locked = false;

    const deckConfig = new DeckConfigModule({ configPath });
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });

    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
      providers: [createMacropadProvider(deckConfig, executor)],
      actionHandler: (_target, action, payload) =>
        executor.executeCoreAction(action, payload),
    });

    const info = server.start();
    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);

    // 1. Initial snapshot contains sanitized macropad state (without raw actions)
    // and strips config.macropad so raw shell/hyprctl actions are never broadcast
    const initial = await messages.next();
    expect(initial.type).toBe("snapshot");
    if (initial.type !== "snapshot") throw new Error("Expected snapshot");
    expect(initial.state.config.macropad).toBeUndefined();
    const padState = initial.state.widgets.macropad as MacropadState;
    expect(padState).toEqual({
      columns: 2,
      buttons: [{ id: "term", label: "Terminal", icon: "terminal" }],
    });

    // 2. Core workspace.moveActive round-trip
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "ws-move-1",
        target: "core",
        action: "workspace.moveActive",
        payload: { workspace: 4 },
      }),
    );
    const wsAck = await messages.next();
    expect(wsAck.type).toBe("action_ack");
    if (wsAck.type === "action_ack") {
      expect(wsAck.requestId).toBe("ws-move-1");
      expect(wsAck.result.ok).toBe(true);
    }

    // 3. Macropad button press round-trip
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "pad-1",
        target: "macropad",
        action: "press",
        payload: { buttonId: "term" },
      }),
    );
    const padAck = await messages.next();
    expect(padAck.type).toBe("action_ack");
    if (padAck.type === "action_ack") {
      expect(padAck.requestId).toBe("pad-1");
      expect(padAck.result.ok).toBe(true);
    }

    expect(executedCmds).toEqual([
      ["hyprctl", "dispatch", "movetoworkspace", "4"],
      ["hyprctl", "dispatch", "exec", "alacritty"],
    ]);

    // 4. Locked session refuses both core and macropad actions with code: "locked"
    locked = true;
    server.updateLocked(true);
    const lockPatch = await messages.next();
    expect(lockPatch.type).toBe("patch");
    if (lockPatch.type === "patch") {
      expect(lockPatch.patch.locked).toBe(true);
    }

    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "locked-1",
        target: "macropad",
        action: "press",
        payload: { buttonId: "term" },
      }),
    );
    const lockedAck = await messages.next();
    expect(lockedAck.type).toBe("action_ack");
    if (lockedAck.type === "action_ack") {
      expect(lockedAck.requestId).toBe("locked-1");
      expect(lockedAck.result).toMatchObject({
        ok: false,
        code: "locked",
        message: "Host session is locked (hyprlock active)",
      });
      expect(lockedAck.result.timing?.bridgeMs).toBeGreaterThanOrEqual(0);
    }

    // Core workspace.focus must also be refused when locked
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "locked-core-1",
        target: "core",
        action: "workspace.focus",
        payload: { workspace: 2 },
      }),
    );
    const lockedCoreAck = await messages.next();
    expect(lockedCoreAck.type).toBe("action_ack");
    if (lockedCoreAck.type === "action_ack") {
      expect(lockedCoreAck.requestId).toBe("locked-core-1");
      expect(lockedCoreAck.result).toMatchObject({
        ok: false,
        code: "locked",
        message: "Host session is locked (hyprlock active)",
      });
      expect(lockedCoreAck.result.timing?.bridgeMs).toBeGreaterThanOrEqual(0);
    }
    expect(executedCmds.length).toBe(2);

    // 5. Hot-reloading DeckConfig macropad buttons updates macropad widget state live
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: macropad
    title: Macropad
    enabled: true
macropad:
  columns: 3
  buttons:
    - id: launcher
      label: Launcher
      icon: search
      action:
        kind: hyprctl
        args: ["dispatch", "exec", "walker"]
`,
      "utf8",
    );
    deckConfig.reload();

    const reloadMessages = [await messages.next(), await messages.next()];
    const configPatch = reloadMessages.find(
      (m) => m.type === "patch" && m.patch.config !== undefined,
    );
    expect(configPatch).toBeDefined();
    if (configPatch?.type === "patch") {
      expect(configPatch.patch.config?.macropad).toBeUndefined();
    }
    const padPatch = reloadMessages.find(
      (m) => m.type === "patch" && m.patch.widgets?.macropad !== undefined,
    );
    expect(padPatch).toBeDefined();
    if (padPatch?.type === "patch") {
      expect(padPatch.patch.widgets?.macropad).toEqual({
        columns: 3,
        buttons: [{ id: "launcher", label: "Launcher", icon: "search" }],
      });
    }
  });

  test("enforces WebSocket Origin check (403 on mismatch/malformed, allows same-origin and missing Origin)", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
    });
    const info = server.start();

    const wsUpgradeHeaders = (origin?: string): Record<string, string> => ({
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version": "13",
      ...(origin !== undefined ? { Origin: origin } : {}),
    });

    // 1. Cross-origin request is rejected with 403 Forbidden
    const crossOriginRes = await fetch(`${info.url}/ws`, {
      headers: wsUpgradeHeaders("https://evil.example"),
    });
    expect(crossOriginRes.status).toBe(403);

    // 2. Different port on same host is rejected with 403 Forbidden
    const wrongPortRes = await fetch(`${info.url}/ws`, {
      headers: wsUpgradeHeaders(`http://127.0.0.1:${info.port + 1}`),
    });
    expect(wrongPortRes.status).toBe(403);

    // 3. Malformed Origin header is rejected with 403 Forbidden
    const malformedRes = await fetch(`${info.url}/ws`, {
      headers: wsUpgradeHeaders("not a valid url"),
    });
    expect(malformedRes.status).toBe(403);

    // 4. Null Origin header is rejected with 403 Forbidden
    const nullOriginRes = await fetch(`${info.url}/ws`, {
      headers: wsUpgradeHeaders("null"),
    });
    expect(nullOriginRes.status).toBe(403);

    // 5. Same-origin WebSocket connection succeeds (case-insensitive host)
    ws = new WebSocket(info.wsUrl, {
      headers: { Origin: `HTTP://127.0.0.1:${info.port}` },
    } as unknown as string[]);
    const messages = createMessageQueue(ws);
    const initial = await messages.next();
    expect(initial.type).toBe("snapshot");
  });

  test("rejects non-GET/HEAD HTTP methods with 405 and blocks directory & escaping-symlink static requests", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    const subDir = join(publicDir, "assets");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(publicDir, "index.html"), "<h1>OmaSlate</h1>", "utf8");
    writeFileSync(join(subDir, "app.js"), "console.log('ok');", "utf8");

    // Create a secret file outside publicDir and symlink to it from inside publicDir
    const outsideSecret = join(tempDir, "secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
    symlinkSync(outsideSecret, join(publicDir, "leak.txt"));

    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
    });
    const info = server.start();

    // Non-GET/HEAD methods return 405 Method Not Allowed
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      const healthMethodRes = await fetch(`${info.url}/health`, { method });
      expect(healthMethodRes.status).toBe(405);

      const rootMethodRes = await fetch(`${info.url}/`, { method });
      expect(rootMethodRes.status).toBe(405);
    }

    // GET and HEAD work for valid static files
    const getIndex = await fetch(`${info.url}/`);
    expect(getIndex.status).toBe(200);
    expect(await getIndex.text()).toContain("OmaSlate");

    const headIndex = await fetch(`${info.url}/`, { method: "HEAD" });
    expect(headIndex.status).toBe(200);

    // Directory request returns 404 (not 200 or 500)
    const dirRes = await fetch(`${info.url}/assets`);
    expect(dirRes.status).toBe(404);

    // Symlink escaping publicDir returns 404 (never leaks outside file)
    const symlinkRes = await fetch(`${info.url}/leak.txt`);
    expect(symlinkRes.status).toBe(404);
    expect(await symlinkRes.text()).not.toContain("TOP_SECRET");
  });

  test("rejects arbitrary core shell/hyprctl/key/macro/desktop/execute over WebSocket", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const executedCmds: string[][] = [];
    const runCommand: RunCommand = async (cmd) => {
      executedCmds.push([...cmd]);
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    };
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      actionHandler: (_target, action, payload) =>
        executor.executeCoreAction(action, payload),
    });

    const info = server.start();
    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    await messages.next(); // snapshot

    const forbiddenPayloads: Array<[string, unknown]> = [
      ["shell", { command: "id" }],
      ["hyprctl", { args: ["dispatch", "exec", "alacritty"] }],
      ["key", { keys: "Return" }],
      ["macro", { steps: [{ kind: "shell", command: "id" }] }],
      ["desktop", { kind: "shell", command: "id" }],
      ["execute", { kind: "shell", command: "id" }],
    ];

    for (const [action, payload] of forbiddenPayloads) {
      ws.send(
        JSON.stringify({
          type: "action",
          requestId: `deny-${action}`,
          target: "core",
          action,
          payload,
        }),
      );
      const ack = await messages.next();
      expect(ack.type).toBe("action_ack");
      if (ack.type === "action_ack") {
        expect(ack.result.ok).toBe(false);
        expect(ack.result.code).toBe("invalid_action");
      }
    }

    expect(executedCmds).toEqual([]);
  });

  test("respects explicit enabled: false for onDemand providers", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: fake-ondemand
    enabled: false
`,
      "utf8",
    );

    class FakeOnDemandProvider implements WidgetProvider<{ ready: boolean }> {
      public readonly id = "fake-ondemand";
      public readonly onDemand = true;
      public started = false;
      public executeCalls = 0;

      public start(): void {
        this.started = true;
      }
      public stop(): void {
        this.started = false;
      }
      public snapshot(): { ready: boolean } {
        return { ready: true };
      }
      public async execute(): Promise<ActionResult> {
        this.executeCalls += 1;
        return { ok: true, code: "ok" };
      }
    }

    const onDemand = new FakeOnDemandProvider();
    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      providers: [onDemand],
    });
    const info = server.start();

    expect(onDemand.started).toBe(false);
    expect(server.getState().widgets["fake-ondemand"]).toBeUndefined();

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    const snap = await messages.next();
    expect(snap.type).toBe("snapshot");
    if (snap.type === "snapshot") {
      expect(snap.state.widgets["fake-ondemand"]).toBeUndefined();
    }

    // WS action targeting explicitly disabled onDemand provider must be refused
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "od-1",
        target: "fake-ondemand",
        action: "ping",
      }),
    );
    const ack = await messages.next();
    expect(ack.type).toBe("action_ack");
    if (ack.type === "action_ack") {
      expect(ack.result.ok).toBe(false);
      expect(ack.result.code).toBe("not_found");
    }
    expect(onDemand.executeCalls).toBe(0);
  });

  test("suspends providers and callbacks after idleGraceMs with 0 clients, wakes on connect, and suspends newly enabled providers while idle", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: fake-idle-a
    enabled: true
`,
      "utf8",
    );

    class FakeIdleProvider implements WidgetProvider<{ v: number }> {
      public readonly id: string;
      public activeEvents: boolean[] = [];
      public started = false;

      constructor(id: string) {
        this.id = id;
      }

      public start(): void {
        this.started = true;
      }
      public stop(): void {
        this.started = false;
      }
      public setActive(active: boolean): void {
        this.activeEvents.push(active);
      }
      public snapshot(): { v: number } {
        return { v: 1 };
      }
      public async execute(): Promise<ActionResult> {
        return { ok: true, code: "ok" };
      }
    }

    const providerA = new FakeIdleProvider("fake-idle-a");
    const providerB = new FakeIdleProvider("fake-idle-b");
    const activityChanges: boolean[] = [];
    const deckConfig = new DeckConfigModule({ configPath });

    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      providers: [providerA, providerB],
      idleGraceMs: 25,
      onClientActivityChange: (active) => activityChanges.push(active),
    });

    const info = server.start();
    expect(providerA.started).toBe(true);
    expect(providerA.activeEvents).toEqual([]);

    // After idleGraceMs with 0 clients, server transitions to suspended
    await Bun.sleep(55);
    expect(providerA.activeEvents).toEqual([false]);
    expect(activityChanges).toEqual([false]);

    // Enabling a new provider while idle immediately suspends it too
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: fake-idle-a
    enabled: true
  - id: fake-idle-b
    enabled: true
`,
      "utf8",
    );
    deckConfig.reload();
    expect(providerB.started).toBe(true);
    expect(providerB.activeEvents).toEqual([false]);

    // Connecting a client wakes all active providers and fires onClientActivityChange(true)
    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    const snap = await messages.next();
    expect(snap.type).toBe("snapshot");
    expect(providerA.activeEvents).toEqual([false, true]);
    expect(providerB.activeEvents).toEqual([false, true]);
    expect(activityChanges).toEqual([false, true]);

    // Closing the last client suspends again after idleGraceMs
    ws.close();
    ws = null;
    await Bun.sleep(55);
    expect(providerA.activeEvents).toEqual([false, true, false]);
    expect(providerB.activeEvents).toEqual([false, true, false]);
    expect(activityChanges).toEqual([false, true, false]);
  });

  test("skips JSON.stringify in broadcast when 0 clients are connected and serves woff2 fonts with immutable cache headers", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    const fontsDir = join(publicDir, "fonts");
    mkdirSync(fontsDir, { recursive: true });
    writeFileSync(join(fontsDir, "test-font.woff2"), "FAKE_WOFF2", "utf8");
    writeFileSync(join(publicDir, "app.js"), "console.log(1);", "utf8");
    writeFileSync(join(publicDir, "index.html"), "<h1>Hi</h1>", "utf8");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
      idleGraceMs: 60_000,
    });
    const info = server.start();

    // Broadcast with 0 clients must return before JSON.stringify
    let getterCalled = false;
    const trickyPatch = {
      widgets: {
        probe: {
          toJSON() {
            getterCalled = true;
            return { ok: true };
          },
        },
      },
    };
    server.broadcast(trickyPatch);
    expect(getterCalled).toBe(false);

    // Font assets receive immutable 1-year Cache-Control header
    const fontRes = await fetch(`${info.url}/fonts/test-font.woff2`);
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    expect(fontRes.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );

    const jsRes = await fetch(`${info.url}/app.js`);
    expect(jsRes.headers.get("cache-control")).toBe("public, max-age=300");

    const htmlRes = await fetch(`${info.url}/`);
    expect(htmlRes.headers.get("cache-control")).toBe("no-store");
    expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlRes.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlRes.headers.get("referrer-policy")).toBe("no-referrer");

    const healthRes = await fetch(`${info.url}/health`);
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("enforces Host-header allowlist on HTTP and /ws (DNS rebinding protection)", async () => {
    // Pure helper unit assertions
    expect(isAllowedHostHeader("localhost")).toBe(true);
    expect(isAllowedHostHeader("localhost:8765")).toBe(true);
    expect(isAllowedHostHeader("127.0.0.1:8765")).toBe(true);
    expect(isAllowedHostHeader("::1")).toBe(true);
    expect(isAllowedHostHeader("[::1]")).toBe(true);
    expect(isAllowedHostHeader("[::1]:8765")).toBe(true);
    expect(isAllowedHostHeader("host.tailnet.ts.net")).toBe(true);
    expect(isAllowedHostHeader("desk-01.example-tailnet.ts.net:443")).toBe(true);
    expect(isAllowedHostHeader("custom.local:8765", ["custom.local"])).toBe(true);

    expect(isAllowedHostHeader(null)).toBe(false);
    expect(isAllowedHostHeader("")).toBe(false);
    expect(isAllowedHostHeader("   ")).toBe(false);
    expect(isAllowedHostHeader("evil.example:8765")).toBe(false);
    expect(isAllowedHostHeader("127.0.0.1.evil.com:8765")).toBe(false);
    expect(isAllowedHostHeader("ts.net")).toBe(false);
    expect(isAllowedHostHeader(".ts.net")).toBe(false);
    expect(isAllowedHostHeader("evil.ts.net.attacker.com")).toBe(false);
    expect(isAllowedHostHeader("bad_label.ts.net")).toBe(false);
    expect(isAllowedHostHeader("localhost:notaport")).toBe(false);

    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(join(publicDir, "index.html"), "<h1>OmaSlate</h1>", "utf8");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
      allowedHosts: ["slate.lan"],
    });
    const info = server.start();

    // Disallowed Host rejected with 403 on HTTP routes and /ws
    const badHealth = await fetch(`${info.url}/health`, {
      headers: { Host: "evil.example:8765" },
    });
    expect(badHealth.status).toBe(403);

    const badRoot = await fetch(`${info.url}/`, {
      headers: { Host: "127.0.0.1.evil.com:8765" },
    });
    expect(badRoot.status).toBe(403);

    const badWs = await fetch(`${info.url}/ws`, {
      headers: {
        Host: "evil.example:8765",
        Origin: "http://evil.example:8765",
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
      },
    });
    expect(badWs.status).toBe(403);

    // Tailnet *.ts.net and explicit allowedHosts are accepted
    const tsHealth = await fetch(`${info.url}/health`, {
      headers: { Host: "host.tailnet.ts.net" },
    });
    expect(tsHealth.status).toBe(200);

    const customHealth = await fetch(`${info.url}/health`, {
      headers: { Host: `slate.lan:${info.port}` },
    });
    expect(customHealth.status).toBe(200);

    // OMASLATE_ALLOWED_HOSTS comma-separated env var is honored
    const prevEnv = process.env.OMASLATE_ALLOWED_HOSTS;
    process.env.OMASLATE_ALLOWED_HOSTS = "env-one.local, env-two.local";
    try {
      expect(isAllowedHostHeader("env-one.local:8765")).toBe(true);
      expect(isAllowedHostHeader("env-two.local")).toBe(true);
      expect(isAllowedHostHeader("not-in-env.local")).toBe(false);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.OMASLATE_ALLOWED_HOSTS;
      } else {
        process.env.OMASLATE_ALLOWED_HOSTS = prevEnv;
      }
    }
  });

  test("blocks path traversal (/../, /%2e%2e/, sibling prefix public-secret/) and exposes buildId from build-id.txt", async () => {
    const configPath = join(tempDir, "config.yaml");
    const publicDir = join(tempDir, "public");
    const siblingSecretDir = join(tempDir, "public-secret");
    mkdirSync(publicDir, { recursive: true });
    mkdirSync(siblingSecretDir, { recursive: true });
    writeFileSync(join(publicDir, "index.html"), "<h1>OmaSlate</h1>", "utf8");
    writeFileSync(join(publicDir, "build-id.txt"), "a1b2c3d4e5f6\n", "utf8");
    writeFileSync(join(tempDir, "secret.txt"), "PARENT_SECRET", "utf8");
    writeFileSync(join(siblingSecretDir, "secret.txt"), "SIBLING_SECRET", "utf8");
    symlinkSync(
      join(siblingSecretDir, "secret.txt"),
      join(publicDir, "sibling-link.txt"),
    );

    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir,
      deckConfig,
    });
    const info = server.start();

    const sendRawGet = (rawPath: string) =>
      new Promise<string>((resolvePromise, reject) => {
        let chunks = "";
        void Bun.connect({
          hostname: "127.0.0.1",
          port: info.port,
          socket: {
            open(socket) {
              socket.write(
                `GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${info.port}\r\nConnection: close\r\n\r\n`,
              );
            },
            data(_socket, data) {
              chunks += new TextDecoder().decode(data);
            },
            close() {
              resolvePromise(chunks);
            },
            error(_socket, err) {
              reject(err);
            },
          },
        });
      });

    // Percent-encoded and raw traversal over wire are blocked (400/403/404) and never leak secrets
    const rawEncodedParent = await sendRawGet("/%2e%2e/secret.txt");
    expect(rawEncodedParent).toMatch(/^HTTP\/1\.1 (400|403|404)/);
    expect(rawEncodedParent).not.toContain("PARENT_SECRET");

    const rawEncodedSibling = await sendRawGet(
      "/%2e%2e/public-secret/secret.txt",
    );
    expect(rawEncodedSibling).toMatch(/^HTTP\/1\.1 (400|403|404)/);
    expect(rawEncodedSibling).not.toContain("SIBLING_SECRET");

    // Backslash-encoded traversal reaches serveStatic directly and is rejected with 403
    const rawBackslashTraversal = await sendRawGet("/%2e%2e%5csecret.txt");
    expect(rawBackslashTraversal).toMatch(/^HTTP\/1\.1 403/);
    expect(rawBackslashTraversal).not.toContain("PARENT_SECRET");

    // Raw ../ path over wire never leaks parent secret
    const rawDotDotParent = await sendRawGet("/../secret.txt");
    expect(rawDotDotParent).toMatch(/^HTTP\/1\.1 (400|403|404)/);
    expect(rawDotDotParent).not.toContain("PARENT_SECRET");

    // fetch()-normalized traversal also never leaks secrets
    const fetchedParent = await fetch(`${info.url}/%2e%2e/secret.txt`);
    expect([403, 404]).toContain(fetchedParent.status);
    expect(await fetchedParent.text()).not.toContain("PARENT_SECRET");

    // Symlink pointing into sibling prefix directory public-secret/ is rejected
    const siblingSymlinkRes = await fetch(`${info.url}/sibling-link.txt`);
    expect(siblingSymlinkRes.status).toBe(404);
    expect(await siblingSymlinkRes.text()).not.toContain("SIBLING_SECRET");

    // buildId is loaded from build-id.txt and included in WebSocket snapshot
    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    const snap = await messages.next();
    expect(snap.type).toBe("snapshot");
    if (snap.type === "snapshot") {
      expect(snap.state.buildId).toBe("a1b2c3d4e5f6");
    }
  });

  test("survives throwing provider start()/stop(), sanitizes config.macropad, and rejects non-string requestId", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: broken-widget
    enabled: true
  - id: fake-counter
    enabled: true
macropad:
  columns: 2
  buttons:
    - id: secret-cmd
      label: Secret
      action:
        kind: shell
        command: echo super-secret-shell-arg
`,
      "utf8",
    );

    class ThrowingProvider implements WidgetProvider<{ ok: boolean }> {
      public readonly id = "broken-widget";
      public start(): void {
        throw new Error("provider start boom");
      }
      public stop(): void {
        throw new Error("provider stop boom");
      }
      public snapshot(): { ok: boolean } {
        return { ok: false };
      }
      public async execute(): Promise<ActionResult> {
        return { ok: false, code: "error" };
      }
    }

    const deckConfig = new DeckConfigModule({ configPath });
    expect(
      sanitizeConfigForBoard(deckConfig.snapshot().config).macropad,
    ).toBeUndefined();

    const counter = new FakeCounterProvider();
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      providers: [new ThrowingProvider(), counter],
    });

    // BridgeServer starts cleanly even when a provider throws in start()
    const info = server.start();
    expect(counter.started).toBe(true);

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    const snap = await messages.next();
    expect(snap.type).toBe("snapshot");
    if (snap.type === "snapshot") {
      expect(snap.state.config.macropad).toBeUndefined();
      expect(snap.state.widgets["broken-widget"]).toBeUndefined();
      expect(snap.state.widgets["fake-counter"]).toBeDefined();
    }

    // Non-string requestId is rejected as invalid_message without executing action
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: { nested: 123 },
        target: "fake-counter",
        action: "increment",
      }),
    );
    const errMsg = await messages.next();
    expect(errMsg.type).toBe("error");
    if (errMsg.type === "error") {
      expect("code" in errMsg.error && errMsg.error.code).toBe("invalid_message");
    }
    expect(counter.lastAction).toBeNull();
  });

  test("runs multiple simultaneous factory instances of the same WidgetType with independent state, action routing, hot-reload swaps, idle suspension, and sanitizeOptions", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: counter-a
    type: multi-counter
    title: Counter A
    options:
      label: alpha
      secretToken: host-only-token-a
  - id: counter-b
    type: multi-counter
    title: Counter B
    options:
      label: beta
      secretToken: host-only-token-b
`,
      "utf8",
    );

    interface MultiState {
      instanceId: WidgetId;
      label: string;
      count: number;
      hasSecretOnHost: boolean;
    }

    class MultiCounterInstance implements WidgetProvider<MultiState> {
      public readonly id: WidgetId;
      public activeEvents: boolean[] = [];
      public stopped = false;
      private state: MultiState;
      private emitFn: ((state: MultiState) => void) | null = null;

      constructor(id: WidgetId) {
        this.id = id;
        this.state = {
          instanceId: id,
          label: "init",
          count: 0,
          hasSecretOnHost: false,
        };
      }

      public start(emit: (state: MultiState) => void, config: WidgetConfig): void {
        this.emitFn = emit;
        this.state = {
          instanceId: this.id,
          label: typeof config.options?.label === "string" ? config.options.label : "none",
          count: 0,
          hasSecretOnHost: typeof config.options?.secretToken === "string",
        };
      }

      public stop(): void {
        this.stopped = true;
        this.emitFn = null;
      }

      public setActive(active: boolean): void {
        this.activeEvents.push(active);
      }

      public snapshot(): MultiState {
        return { ...this.state };
      }

      public async execute(action: string, payload?: unknown): Promise<ActionResult> {
        if (action === "inc") {
          const by =
            typeof payload === "object" &&
            payload !== null &&
            typeof (payload as { by?: unknown }).by === "number"
              ? (payload as { by: number }).by
              : 1;
          this.state = { ...this.state, count: this.state.count + by };
          this.emitFn?.(this.snapshot());
          return { ok: true, code: "ok", data: this.snapshot() };
        }
        return { ok: false, code: "invalid_action", message: `Unknown ${action}` };
      }
    }

    const createdInstances: MultiCounterInstance[] = [];
    const multiCounterFactory: WidgetProviderFactory<MultiState> = {
      type: "multi-counter",
      sanitizeOptions(options) {
        if (!options) return undefined;
        const { secretToken: _secret, ...safe } = options;
        return safe;
      },
      create(instanceId) {
        const inst = new MultiCounterInstance(instanceId);
        createdInstances.push(inst);
        return inst;
      },
    };

    const altInstances: Array<{ id: WidgetId; stopped: boolean }> = [];
    const altFactory: WidgetProviderFactory<{ kind: string; id: WidgetId }> = {
      type: "alt-tile",
      create(instanceId) {
        const record = { id: instanceId, stopped: false };
        altInstances.push(record);
        return {
          id: instanceId,
          start() {},
          stop() {
            record.stopped = true;
          },
          snapshot: () => ({ kind: "alt", id: instanceId }),
          execute: async () => ({ ok: true, code: "ok" }),
        };
      },
    };

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      factories: [multiCounterFactory, altFactory],
      idleGraceMs: 25,
    });

    const info = server.start();
    expect(createdInstances.map((i) => i.id)).toEqual(["counter-a", "counter-b"]);

    // Wait for idle suspension before connecting to verify newly-started + idle behavior
    await Bun.sleep(50);
    expect(createdInstances[0]?.activeEvents).toEqual([false]);
    expect(createdInstances[1]?.activeEvents).toEqual([false]);

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    const initial = await messages.next();
    expect(initial.type).toBe("snapshot");
    if (initial.type !== "snapshot") throw new Error("Expected snapshot");

    // Both instances woke on client connect
    expect(createdInstances[0]?.activeEvents).toEqual([false, true]);
    expect(createdInstances[1]?.activeEvents).toEqual([false, true]);

    // Host providers received unsanitized options, while BoardState.config stripped secretToken
    expect(initial.state.widgets["counter-a"]).toEqual({
      instanceId: "counter-a",
      label: "alpha",
      count: 0,
      hasSecretOnHost: true,
    });
    expect(initial.state.widgets["counter-b"]).toEqual({
      instanceId: "counter-b",
      label: "beta",
      count: 0,
      hasSecretOnHost: true,
    });
    const configA = initial.state.config.widgets.find((w) => w.id === "counter-a");
    const configB = initial.state.config.widgets.find((w) => w.id === "counter-b");
    expect(configA?.options).toEqual({ label: "alpha" });
    expect(configB?.options).toEqual({ label: "beta" });

    // Action routed specifically to counter-b does not affect counter-a
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "multi-1",
        target: "counter-b",
        action: "inc",
        payload: { by: 4 },
      }),
    );
    const msgsAfterInc = [await messages.next(), await messages.next()];
    const ack = msgsAfterInc.find((m) => m.type === "action_ack");
    expect(ack?.type).toBe("action_ack");
    if (ack?.type === "action_ack") {
      expect(ack.result.ok).toBe(true);
    }
    expect(server.getState().widgets["counter-a"]).toEqual({
      instanceId: "counter-a",
      label: "alpha",
      count: 0,
      hasSecretOnHost: true,
    });
    expect(server.getState().widgets["counter-b"]).toEqual({
      instanceId: "counter-b",
      label: "beta",
      count: 4,
      hasSecretOnHost: true,
    });

    // Hot-reload: change counter-a options (restarts fresh instance) and swap counter-b type to alt-tile
    const oldCounterA = createdInstances[0]!;
    const oldCounterB = createdInstances[1]!;
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: counter-a
    type: multi-counter
    options:
      label: alpha-v2
      secretToken: host-only-token-v2
  - id: counter-b
    type: alt-tile
`,
      "utf8",
    );
    deckConfig.reload();

    const reloadPatch = await messages.next();
    expect(reloadPatch.type).toBe("patch");
    expect(oldCounterA.stopped).toBe(true);
    expect(oldCounterB.stopped).toBe(true);
    expect(createdInstances).toHaveLength(3);
    expect(createdInstances[2]?.id).toBe("counter-a");
    expect(altInstances).toEqual([{ id: "counter-b", stopped: false }]);

    if (reloadPatch.type === "patch") {
      expect(reloadPatch.patch.widgets?.["counter-a"]).toEqual({
        instanceId: "counter-a",
        label: "alpha-v2",
        count: 0,
        hasSecretOnHost: true,
      });
      expect(reloadPatch.patch.widgets?.["counter-b"]).toEqual({
        kind: "alt",
        id: "counter-b",
      });
      const patchedA = reloadPatch.patch.config?.widgets.find(
        (w) => w.id === "counter-a",
      );
      expect(patchedA?.options).toEqual({ label: "alpha-v2" });
    }
  });

  test("clears state.widgets on stop(), syncs onClientActivityChange on idle restart, and schedules idle suspend if sendToClient drops last client (P2)", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: w-ghost
    enabled: true
`,
      "utf8",
    );

    const ghostProvider: WidgetProvider<{ secret: string }> = {
      id: "w-ghost",
      start(emit) {
        emit({ secret: "run-1-only" });
      },
      stop() {},
      snapshot() {
        return { secret: "run-1-only" };
      },
      async execute() {
        return { ok: true, code: "ok" };
      },
    };

    const activityEvents: boolean[] = [];
    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      providers: [ghostProvider],
      idleGraceMs: 25,
      onClientActivityChange: (active) => activityEvents.push(active),
    });

    server.start();
    expect(server.getState().widgets["w-ghost"]).toEqual({ secret: "run-1-only" });

    // Wait for idle suspend -> onClientActivityChange(false)
    await Bun.sleep(55);
    expect(activityEvents).toEqual([false]);

    // Stop server -> widgets cleared; remove widget from config -> restart server
    server.stop();
    expect(server.getState().widgets).toEqual({});

    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );
    deckConfig.reload();

    const info = server.start();
    // Restarting after idle notifies onClientActivityChange(true) cleanly
    expect(activityEvents).toEqual([false, true]);
    expect(server.getState().widgets["w-ghost"]).toBeUndefined();

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    const snap = await messages.next();
    expect(snap.type).toBe("snapshot");
    if (snap.type === "snapshot") {
      expect(snap.state.widgets["w-ghost"]).toBeUndefined();
    }
    ws.close();
    ws = null;

    // Verify sendToClient catch arming idleTimer when throwing socket is the last client
    const srvAny = server as unknown as {
      clients: Set<unknown>;
      clientsActive: boolean;
      idleTimer: ReturnType<typeof setTimeout> | null;
      sendToClient: (ws: unknown, msg: unknown) => void;
    };
    srvAny.clients.clear();
    if (srvAny.idleTimer) {
      clearTimeout(srvAny.idleTimer);
      srvAny.idleTimer = null;
    }
    srvAny.clientsActive = true;
    const throwingWs = {
      send() {
        throw new Error("broken pipe");
      },
      close() {},
    };
    srvAny.clients.add(throwingWs);
    srvAny.sendToClient(throwingWs, { type: "pong", serverTime: Date.now() });
    expect(srvAny.clients.size).toBe(0);
    expect(srvAny.idleTimer).not.toBeNull();
  });

  test("redacts host homedir paths from action_ack messages and stdout payloads", async () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: leaky-widget
    enabled: true
`,
      "utf8",
    );

    const home = homedir();
    const leakyProvider: WidgetProvider<{ ok: boolean }> = {
      id: "leaky-widget",
      start() {},
      stop() {},
      snapshot() {
        return { ok: true };
      },
      async execute(action) {
        if (action === "throw") {
          throw new Error(`Failed reading ${home}/secret/file.txt`);
        }
        return {
          ok: false,
          code: "error",
          message: `command failed at ${home}/.config/private.yaml`,
          data: { stdout: `path=${home}/workspace/project` },
        };
      },
    };

    const deckConfig = new DeckConfigModule({ configPath });
    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      providers: [leakyProvider],
    });
    const info = server.start();

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);
    await messages.next(); // snapshot

    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "r-err",
        target: "leaky-widget",
        action: "fail",
      }),
    );
    const ack1 = await messages.next();
    expect(ack1.type).toBe("action_ack");
    if (ack1.type === "action_ack") {
      expect(ack1.result.message).toBe("command failed at ~/.config/private.yaml");
      expect(ack1.result.message).not.toContain(home);
      expect((ack1.result.data as { stdout: string }).stdout).toBe(
        "path=~/workspace/project",
      );
    }

    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "r-throw",
        target: "leaky-widget",
        action: "throw",
      }),
    );
    const ack2 = await messages.next();
    expect(ack2.type).toBe("action_ack");
    if (ack2.type === "action_ack") {
      expect(ack2.result.message).toBe("Failed reading ~/secret/file.txt");
      expect(ack2.result.message).not.toContain(home);
    }
  });
});
