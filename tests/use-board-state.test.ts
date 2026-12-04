import { describe, expect, test } from "bun:test";
import { h, render } from "preact";
import {
  LAST_RELOADED_BUILD_STORAGE_KEY,
  useBoardState,
  type UseBoardStateResult,
} from "../src/board/use-board-state.ts";
import type { BoardState, ServerMessage } from "../src/shared/types.ts";

class FakeNode {
  nodeType: number;
  nodeName: string;
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  data = "";

  constructor(nodeType: number, nodeName: string) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild(child: FakeNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  url: string;
  sent: string[] = [];
  closedByClient = false;
  throwOnSend = false;
  listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  send(data: string) {
    if (this.throwOnSend) {
      throw new Error("socket send failed");
    }
    this.sent.push(data);
  }

  close() {
    this.closedByClient = true;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }

  emit(type: string, ev: unknown) {
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn(ev);
    }
  }

  simulateOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  simulateMessage(msg: ServerMessage | Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(msg) });
  }

  simulateClose() {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }
}

function makeBoardState(buildId?: string): BoardState {
  return {
    config: { face: "airport", grid: { columns: 2 }, widgets: [] },
    configError: null,
    locked: false,
    theme: {
      name: "dark",
      tokens: {
        bg: "#000",
        surface: "#111",
        fg: "#fff",
        muted: "#888",
        accent: "#f59e0b",
        border: "#333",
      },
      isFallback: true,
    },
    hyprland: {
      available: false,
      workspaces: [],
      activeWorkspaceId: null,
      activeWindow: null,
    },
    widgets: {},
    serverTime: "2026-01-01T00:00:00.000Z",
    ...(buildId ? { buildId } : {}),
  };
}

interface EnvOptions {
  clientBuildId?: string | null;
  storageMode?: "working" | "throw-set" | "throw-both" | "unavailable";
}

function setupBrowserEnv(opts: EnvOptions = {}) {
  FakeWebSocket.instances = [];
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();
  let reloadCount = 0;
  const storageMap = new Map<string, string>();
  const scheduledTimeouts: Array<{
    id: number;
    fn: () => void;
    ms: number;
    cleared: boolean;
  }> = [];
  let nextTimerId = 1;
  let perfNow = 1_000;

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origWebSocket = globalThis.WebSocket;
  const origPerfNow = performance.now.bind(performance);
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;

  performance.now = () => {
    perfNow += 10;
    return perfNow;
  };

  (globalThis as Record<string, unknown>).setTimeout = ((
    fn: () => void,
    ms?: number,
  ) => {
    const delay = ms ?? 0;
    const entry = { id: nextTimerId++, fn, ms: delay, cleared: false };
    scheduledTimeouts.push(entry);
    if (delay < 500) {
      queueMicrotask(() => {
        if (!entry.cleared) {
          entry.cleared = true;
          entry.fn();
        }
      });
    }
    return entry.id;
  }) as unknown as typeof setTimeout;

  (globalThis as Record<string, unknown>).clearTimeout = ((id: number) => {
    const entry = scheduledTimeouts.find((t) => t.id === id);
    if (entry) entry.cleared = true;
  }) as unknown as typeof clearTimeout;

  (globalThis as Record<string, unknown>).WebSocket = FakeWebSocket;
  (globalThis as Record<string, unknown>).document = {
    visibilityState: "visible",
    createElement: (tag: string) => new FakeNode(1, tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(1, tag),
    createTextNode: (t: string) => {
      const n = new FakeNode(3, "#text");
      n.data = t;
      return n;
    },
    querySelector: (sel: string) => {
      if (sel === 'meta[name="omaslate-build-id"]' && opts.clientBuildId) {
        return { getAttribute: () => opts.clientBuildId };
      }
      return null;
    },
    addEventListener: (t: string, fn: () => void) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: () => void) => {
      docListeners.get(t)?.delete(fn);
    },
  };
  (globalThis as Record<string, unknown>).window = {
    location: {
      protocol: "http:",
      host: "127.0.0.1:8765",
      reload: () => {
        reloadCount += 1;
      },
    },
    addEventListener: (t: string, fn: () => void) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: () => void) => {
      winListeners.get(t)?.delete(fn);
    },
  };

  const storageMode = opts.storageMode ?? "working";
  if (storageMode === "unavailable") {
    (globalThis as Record<string, unknown>).sessionStorage = undefined;
  } else {
    (globalThis as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => {
        if (storageMode === "throw-both") {
          throw new Error("SecurityError: storage disabled");
        }
        return storageMap.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        if (storageMode === "throw-both" || storageMode === "throw-set") {
          throw new Error("QuotaExceededError: private mode");
        }
        storageMap.set(k, v);
      },
    };
  }

  const mount = () => {
    const container = new FakeNode(1, "div");
    let latest!: UseBoardStateResult;
    function Harness() {
      latest = useBoardState();
      return h("div", null, latest.status);
    }
    render(h(Harness, null), container as unknown as Element);
    return {
      get current() {
        return latest;
      },
      unmount: () => render(null, container as unknown as Element),
    };
  };

  return {
    mount,
    get reloadCount() {
      return reloadCount;
    },
    scheduledTimeouts,
    storageMap,
    triggerVisibilityWake: () => {
      for (const fn of Array.from(docListeners.get("visibilitychange") ?? [])) {
        fn();
      }
    },
    triggerPageShowWake: () => {
      for (const fn of Array.from(winListeners.get("pageshow") ?? [])) {
        fn();
      }
    },
    restore: () => {
      performance.now = origPerfNow;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.WebSocket = origWebSocket;
      (globalThis as Record<string, unknown>).document = origDocument;
      (globalThis as Record<string, unknown>).window = origWindow;
      (globalThis as Record<string, unknown>).sessionStorage = origSessionStorage;
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("useBoardState reconnect & wake watchdog state machine", () => {
  describe("F1: wake watchdog pong correlation", () => {
    test("sendPing returns sent clientTime when OPEN and null otherwise", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const ws = FakeWebSocket.instances[0]!;
        // Not open yet -> returns null
        expect(mounted.current.sendPing()).toBeNull();
        expect(ws.sent.length).toBe(0);

        ws.simulateOpen();
        const sentTime = mounted.current.sendPing();
        expect(typeof sentTime).toBe("number");
        const parsed = JSON.parse(ws.sent[0]!) as {
          type: string;
          clientTime: number;
        };
        expect(parsed).toEqual({ type: "ping", clientTime: sentTime as number });

        // Send failure -> returns null
        ws.throwOnSend = true;
        expect(mounted.current.sendPing()).toBeNull();

        mounted.unmount();
      } finally {
        env.restore();
      }
    });

    test("pre-buffered earlier pong(T1) does NOT disarm 2500ms wake watchdog for ping(T2)", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const ws = FakeWebSocket.instances[0]!;
        ws.simulateOpen();
        ws.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();
        expect(mounted.current.status).toBe("connected");

        // Earlier ping(T1) sent before sleep
        const t1 = mounted.current.sendPing();
        expect(typeof t1).toBe("number");

        // Wake triggers probeSocketOnWake -> sends ping(T2) and arms 2500ms watchdog
        env.triggerVisibilityWake();
        const ping2 = JSON.parse(ws.sent[1]!) as {
          type: "ping";
          clientTime: number;
        };
        expect(ping2.type).toBe("ping");
        expect(ping2.clientTime).toBeGreaterThan(t1 as number);

        const staleTimer = env.scheduledTimeouts.find(
          (t) => t.ms === 2500 && !t.cleared,
        );
        expect(staleTimer).toBeDefined();

        // Stale pre-buffered pong(T1) arrives -> must NOT clear staleTimer
        ws.simulateMessage({
          type: "pong",
          clientTime: t1 as number,
          serverTime: Date.now(),
        });
        await flushMicrotasks();
        expect(staleTimer!.cleared).toBe(false);

        // Malformed pong with non-numeric clientTime must also NOT clear staleTimer
        ws.simulateMessage({
          type: "pong",
          clientTime: "not-a-number",
          serverTime: Date.now(),
        });
        await flushMicrotasks();
        expect(staleTimer!.cleared).toBe(false);

        // Watchdog expires -> closes dead socket and starts reconnecting
        staleTimer!.cleared = true;
        staleTimer!.fn();
        await flushMicrotasks();
        expect(ws.closedByClient).toBe(true);
        expect(mounted.current.status).toBe("reconnecting");

        mounted.unmount();
      } finally {
        env.restore();
      }
    });

    test("matching wake pong(T2) disarms 2500ms watchdog and keeps socket connected", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const ws = FakeWebSocket.instances[0]!;
        ws.simulateOpen();
        ws.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();

        env.triggerPageShowWake();
        const wakePing = JSON.parse(ws.sent[0]!) as {
          type: "ping";
          clientTime: number;
        };
        const staleTimer = env.scheduledTimeouts.find(
          (t) => t.ms === 2500 && !t.cleared,
        );
        expect(staleTimer).toBeDefined();

        // Matching pong arrives -> clears watchdog
        ws.simulateMessage({
          type: "pong",
          clientTime: wakePing.clientTime,
          serverTime: Date.now(),
        });
        await flushMicrotasks();

        expect(staleTimer!.cleared).toBe(true);
        expect(ws.closedByClient).toBe(false);
        expect(mounted.current.status).toBe("connected");

        mounted.unmount();
      } finally {
        env.restore();
      }
    });

    test("fresh snapshot clears armed 2500ms wake watchdog", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const ws = FakeWebSocket.instances[0]!;
        ws.simulateOpen();
        ws.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();

        env.triggerVisibilityWake();
        const staleTimer = env.scheduledTimeouts.find(
          (t) => t.ms === 2500 && !t.cleared,
        );
        expect(staleTimer).toBeDefined();

        ws.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();
        expect(staleTimer!.cleared).toBe(true);

        mounted.unmount();
      } finally {
        env.restore();
      }
    });

    test("socket close and hook unmount both clear armed 2500ms wake watchdog", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const ws1 = FakeWebSocket.instances[0]!;
        ws1.simulateOpen();
        ws1.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();

        env.triggerVisibilityWake();
        const staleTimer1 = env.scheduledTimeouts.find(
          (t) => t.ms === 2500 && !t.cleared,
        );
        expect(staleTimer1).toBeDefined();

        ws1.simulateClose();
        await flushMicrotasks();
        expect(staleTimer1!.cleared).toBe(true);

        // Reconnect, arm wake watchdog again, then unmount
        const backoff = env.scheduledTimeouts
          .filter((t) => !t.cleared && t.ms === 500)
          .pop()!;
        backoff.cleared = true;
        backoff.fn();
        await flushMicrotasks();

        const ws2 = FakeWebSocket.instances[1]!;
        ws2.simulateOpen();
        ws2.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();

        env.triggerVisibilityWake();
        const staleTimer2 = env.scheduledTimeouts.find(
          (t) => t.ms === 2500 && !t.cleared,
        );
        expect(staleTimer2).toBeDefined();

        mounted.unmount();
        expect(staleTimer2!.cleared).toBe(true);
      } finally {
        env.restore();
      }
    });
  });

  describe("F2: build auto-reload loop prevention when sessionStorage fails", () => {
    test("does NOT reload when sessionStorage.setItem throws and falls through to connected state", async () => {
      const env = setupBrowserEnv({
        clientBuildId: "build-1",
        storageMode: "throw-set",
      });
      try {
        const m1 = env.mount();
        await flushMicrotasks();
        const ws1 = FakeWebSocket.instances[0]!;
        ws1.simulateOpen();
        ws1.simulateMessage({
          type: "snapshot",
          state: makeBoardState("build-2"),
        });
        await flushMicrotasks();

        expect(env.reloadCount).toBe(0);
        expect(m1.current.status).toBe("connected");
        expect(m1.current.state?.buildId).toBe("build-2");
        m1.unmount();
      } finally {
        env.restore();
      }
    });

    test("does NOT reload when sessionStorage getItem & setItem both throw (Private Mode)", async () => {
      const env = setupBrowserEnv({
        clientBuildId: "build-1",
        storageMode: "throw-both",
      });
      try {
        const m1 = env.mount();
        await flushMicrotasks();
        const ws1 = FakeWebSocket.instances[0]!;
        ws1.simulateOpen();
        ws1.simulateMessage({
          type: "snapshot",
          state: makeBoardState("build-2"),
        });
        await flushMicrotasks();

        expect(env.reloadCount).toBe(0);
        expect(m1.current.status).toBe("connected");
        expect(m1.current.state?.buildId).toBe("build-2");
        m1.unmount();
      } finally {
        env.restore();
      }
    });

    test("does NOT reload when sessionStorage is unavailable", async () => {
      const env = setupBrowserEnv({
        clientBuildId: "build-1",
        storageMode: "unavailable",
      });
      try {
        const m1 = env.mount();
        await flushMicrotasks();
        const ws1 = FakeWebSocket.instances[0]!;
        ws1.simulateOpen();
        ws1.simulateMessage({
          type: "snapshot",
          state: makeBoardState("build-2"),
        });
        await flushMicrotasks();

        expect(env.reloadCount).toBe(0);
        expect(m1.current.status).toBe("connected");
        expect(m1.current.state?.buildId).toBe("build-2");
        m1.unmount();
      } finally {
        env.restore();
      }
    });

    test("reloads once and deduplicates on next mount when sessionStorage works", async () => {
      const env = setupBrowserEnv({
        clientBuildId: "build-1",
        storageMode: "working",
      });
      try {
        const m1 = env.mount();
        await flushMicrotasks();
        const ws1 = FakeWebSocket.instances[0]!;
        ws1.simulateOpen();
        ws1.simulateMessage({
          type: "snapshot",
          state: makeBoardState("build-2"),
        });
        await flushMicrotasks();

        expect(env.reloadCount).toBe(1);
        expect(env.storageMap.get(LAST_RELOADED_BUILD_STORAGE_KEY)).toBe(
          "build-2",
        );
        m1.unmount();

        // Second mount still serving cached build-1 must NOT reload again
        const m2 = env.mount();
        await flushMicrotasks();
        const ws2 = FakeWebSocket.instances[1]!;
        ws2.simulateOpen();
        ws2.simulateMessage({
          type: "snapshot",
          state: makeBoardState("build-2"),
        });
        await flushMicrotasks();

        expect(env.reloadCount).toBe(1);
        expect(m2.current.status).toBe("connected");
        expect(m2.current.state?.buildId).toBe("build-2");
        m2.unmount();
      } finally {
        env.restore();
      }
    });
  });

  describe("F3: exponential backoff preserved when socket closes before snapshot", () => {
    test("grows backoff [500, 1000, 2000] across open->close cycles without snapshot and resets only on snapshot", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const observedDelays: number[] = [];
        const observedAttempts: number[] = [];

        for (let cycle = 0; cycle < 3; cycle++) {
          const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
          ws.simulateOpen();
          ws.simulateClose();
          await flushMicrotasks();

          const backoffTimer = env.scheduledTimeouts
            .filter((t) => !t.cleared && t.ms >= 500 && t.ms <= 15_000)
            .pop()!;
          observedDelays.push(backoffTimer.ms);
          observedAttempts.push(mounted.current.reconnectAttempt);

          backoffTimer.cleared = true;
          backoffTimer.fn();
          await flushMicrotasks();
        }

        expect(observedDelays).toEqual([500, 1000, 2000]);
        expect(observedAttempts).toEqual([1, 2, 3]);

        // Now receive a valid snapshot -> reconnectAttempt resets to 0
        const ws4 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
        ws4.simulateOpen();
        await flushMicrotasks();
        expect(mounted.current.reconnectAttempt).toBe(3);

        ws4.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();
        expect(mounted.current.status).toBe("connected");
        expect(mounted.current.reconnectAttempt).toBe(0);

        // Subsequent disconnect restarts backoff at 500ms
        ws4.simulateClose();
        await flushMicrotasks();
        const nextBackoff = env.scheduledTimeouts
          .filter((t) => !t.cleared && t.ms >= 500 && t.ms <= 15_000)
          .pop()!;
        expect(nextBackoff.ms).toBe(500);
        expect(mounted.current.reconnectAttempt).toBe(1);

        mounted.unmount();
      } finally {
        env.restore();
      }
    });
  });

  describe("F4: sendAction gated on snapshotReceivedRef during open -> snapshot window", () => {
    test("rejects sendAction on initial open before snapshot and after reconnect open before snapshot", async () => {
      const env = setupBrowserEnv();
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        // Initial socket opens, no snapshot yet
        const ws1 = FakeWebSocket.instances[0]!;
        ws1.simulateOpen();
        await flushMicrotasks();
        expect(mounted.current.status).toBe("connecting");

        const earlyRes = await mounted.current.sendAction(
          "core",
          "workspace.focus",
          { workspace: 1 },
        );
        expect(earlyRes.ok).toBe(false);
        expect(earlyRes.code).toBe("command_failed");
        expect(earlyRes.message).toBe("Bridge is connecting");
        expect(ws1.sent.length).toBe(0);

        // Snapshot arrives -> actions now allowed
        ws1.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();
        expect(mounted.current.status).toBe("connected");
        expect(mounted.current.state).not.toBeNull();

        // Disconnect -> state stays populated while reconnecting
        ws1.simulateClose();
        await flushMicrotasks();
        expect(mounted.current.status).toBe("reconnecting");
        expect(mounted.current.state).not.toBeNull();

        const disconnectedRes = await mounted.current.sendAction(
          "core",
          "workspace.focus",
          { workspace: 2 },
        );
        expect(disconnectedRes.ok).toBe(false);
        expect(disconnectedRes.code).toBe("command_failed");
        expect(disconnectedRes.message).toBe("Bridge is disconnected");

        // Backoff fires -> ws2 opens, NO snapshot yet
        const backoff = env.scheduledTimeouts
          .filter((t) => !t.cleared && t.ms === 500)
          .pop()!;
        backoff.cleared = true;
        backoff.fn();
        await flushMicrotasks();

        const ws2 = FakeWebSocket.instances[1]!;
        ws2.simulateOpen();
        await flushMicrotasks();
        expect(mounted.current.status).toBe("connecting");

        // Must reject cleanly and NOT transmit over ws2 before snapshot
        const preSnapshotRes = await mounted.current.sendAction(
          "core",
          "workspace.focus",
          { workspace: 2 },
        );
        expect(preSnapshotRes.ok).toBe(false);
        expect(preSnapshotRes.code).toBe("command_failed");
        expect(ws2.sent.length).toBe(0);

        // Once ws2 receives snapshot, sendAction transmits and resolves on ack
        ws2.simulateMessage({ type: "snapshot", state: makeBoardState() });
        await flushMicrotasks();
        expect(mounted.current.status).toBe("connected");

        const actionPromise = mounted.current.sendAction(
          "core",
          "workspace.focus",
          { workspace: 3 },
        );
        expect(ws2.sent.length).toBe(1);
        const sentAction = JSON.parse(ws2.sent[0]!) as {
          type: string;
          requestId: string;
          target: string;
          action: string;
        };
        expect(sentAction.type).toBe("action");
        expect(sentAction.action).toBe("workspace.focus");

        ws2.simulateMessage({
          type: "action_ack",
          requestId: sentAction.requestId,
          target: "core",
          action: "workspace.focus",
          result: { ok: true, code: "ok" },
        });
        const okRes = await actionPromise;
        expect(okRes).toEqual({ ok: true, code: "ok" });

        mounted.unmount();
      } finally {
        env.restore();
      }
    });

    test("keeps sendAction blocked when snapshot triggers a buildId auto-reload", async () => {
      const env = setupBrowserEnv({
        clientBuildId: "build-1",
        storageMode: "working",
      });
      try {
        const mounted = env.mount();
        await flushMicrotasks();

        const ws = FakeWebSocket.instances[0]!;
        ws.simulateOpen();
        ws.simulateMessage({
          type: "snapshot",
          state: makeBoardState("build-2"),
        });
        await flushMicrotasks();
        expect(env.reloadCount).toBe(1);

        const res = await mounted.current.sendAction("core", "workspace.focus", {
          workspace: 2,
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe("command_failed");
        expect(ws.sent.length).toBe(0);

        mounted.unmount();
      } finally {
        env.restore();
      }
    });
  });
});
