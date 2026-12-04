import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import {
  createNumpadProvider,
  mapNumpadKeyToAction,
  NUMPAD_KEYS,
} from "../src/bridge/widgets/numpad.ts";
import type { ServerMessage } from "../src/shared/types.ts";

function createFakeRunner() {
  const calls: string[][] = [];
  const runCommand: RunCommand = async (cmd) => {
    calls.push([...cmd]);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, runCommand };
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

describe("NumpadProvider", () => {
  test("maps all digits 0-9, operators, punctuation, and control keys to Hyprland sendshortcut actions", async () => {
    const { calls, runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createNumpadProvider({ actionExecutor });

    const expectedKeysyms: Record<string, string> = {
      "0": "0",
      "1": "1",
      "2": "2",
      "3": "3",
      "4": "4",
      "5": "5",
      "6": "6",
      "7": "7",
      "8": "8",
      "9": "9",
      ".": "period",
      ",": "comma",
      "+": "KP_Add",
      "-": "KP_Subtract",
      "*": "KP_Multiply",
      "/": "KP_Divide",
      Return: "Return",
      BackSpace: "BackSpace",
      Tab: "Tab",
      Escape: "Escape",
    };

    for (const key of NUMPAD_KEYS) {
      const expectedArg = `, ${expectedKeysyms[key]!}, `;
      const action = mapNumpadKeyToAction(key);
      expect(action).toEqual({
        kind: "hyprctl",
        args: ["dispatch", "sendshortcut", expectedArg],
      });

      const result = await provider.execute("key", { key });
      expect(result.ok).toBe(true);
      expect(result.code).toBe("ok");
    }

    expect(calls.length).toBe(NUMPAD_KEYS.length);
    for (let i = 0; i < NUMPAD_KEYS.length; i++) {
      const key = NUMPAD_KEYS[i]!;
      expect(calls[i]).toEqual([
        "hyprctl",
        "dispatch",
        "sendshortcut",
        `, ${expectedKeysyms[key]!}, `,
      ]);
    }
  });

  test("rejects unsupported keys, invalid payloads, and unknown actions without invoking hyprctl", async () => {
    const { calls, runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createNumpadProvider({ actionExecutor });

    const badKey = await provider.execute("key", { key: "rm -rf /" });
    expect(badKey.ok).toBe(false);
    expect(badKey.code).toBe("invalid_action");

    const badPayload = await provider.execute("key", { nope: 123 });
    expect(badPayload.ok).toBe(false);
    expect(badPayload.code).toBe("invalid_action");

    const badAction = await provider.execute("reboot", { key: "5" });
    expect(badAction.ok).toBe(false);
    expect(badAction.code).toBe("invalid_action");

    expect(calls).toHaveLength(0);
  });

  test("refuses digits, operators, punctuation, and control keys when hyprlock session lock is active", async () => {
    const { calls, runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => true,
    });
    const provider = createNumpadProvider({ actionExecutor });

    for (const key of ["7", "+", "-", "*", "/", ".", ",", "Return"]) {
      const res = await provider.execute("key", { key });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("locked");
    }
    expect(calls).toHaveLength(0);
  });

  test("surfaces Hyprland sendshortcut dispatcher errors cleanly", async () => {
    const actionExecutor = new ActionExecutor({
      runCommand: async () => ({
        exitCode: 0,
        stdout: "sendshortcut: key not found\n",
        stderr: "",
      }),
      isLocked: async () => false,
    });
    const provider = createNumpadProvider({ actionExecutor });

    const res = await provider.execute("key", { key: "+" });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("error");
    expect(res.message).toContain("sendshortcut: key not found");
  });
});

describe("Numpad on-demand BridgeServer routing", () => {
  let tmpDir = "";
  let server: BridgeServer | null = null;
  let deckConfig: DeckConfigModule | null = null;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "omaslate-numpad-"));
  });

  afterEach(async () => {
    await server?.stop();
    deckConfig?.stop();
    server = null;
    deckConfig = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test("executes numpad actions on-demand over WebSocket even when numpad is omitted from DeckConfig", async () => {
    const configPath = join(tmpDir, "config.yaml");
    writeFileSync(
      configPath,
      [
        "face: airport",
        "grid:",
        "  columns: 12",
        "widgets:",
        "  - id: system-clock",
        "    title: Clock",
        "    enabled: true",
      ].join("\n"),
      "utf8",
    );

    const { calls, runCommand } = createFakeRunner();
    let locked = false;
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const numpadProvider = createNumpadProvider({ actionExecutor });

    deckConfig = new DeckConfigModule({
      configPath,
    });

    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      deckConfig,
      providers: [numpadProvider],
    });
    const info = server.start();

    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`);
    const q = createMessageQueue(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(e));
    });

    const snap = await q.next();
    expect(snap.type).toBe("snapshot");

    // Send a direct target="numpad" action even though numpad is not in DeckConfig.widgets
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "req-num-1",
        target: "numpad",
        action: "key",
        payload: { key: "." },
      }),
    );

    const ack1 = await q.next();
    expect(ack1.type).toBe("action_ack");
    if (ack1.type === "action_ack") {
      expect(ack1.requestId).toBe("req-num-1");
      expect(ack1.result.ok).toBe(true);
    }

    // Also verify calculator operators route on-demand over WebSocket
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "req-num-op",
        target: "numpad",
        action: "key",
        payload: { key: "+" },
      }),
    );

    const ackOp = await q.next();
    expect(ackOp.type).toBe("action_ack");
    if (ackOp.type === "action_ack") {
      expect(ackOp.requestId).toBe("req-num-op");
      expect(ackOp.result.ok).toBe(true);
    }
    expect(calls).toEqual([
      ["hyprctl", "dispatch", "sendshortcut", ", period, "],
      ["hyprctl", "dispatch", "sendshortcut", ", KP_Add, "],
    ]);

    // Now lock the session and ensure numpad is refused
    locked = true;
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "req-num-2",
        target: "numpad",
        action: "key",
        payload: { key: "Return" },
      }),
    );
    const ack2 = await q.next();
    expect(ack2.type).toBe("action_ack");
    if (ack2.type === "action_ack") {
      expect(ack2.requestId).toBe("req-num-2");
      expect(ack2.result.ok).toBe(false);
      expect(ack2.result.code).toBe("locked");
    }
    expect(calls).toHaveLength(2);

    ws.close();
  });
});
