import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ActionExecutor,
  createBunCommandRunner,
  type CommandResult,
  type RunCommand,
  type RunCommandOptions,
  type SleepFn,
} from "../src/bridge/action-executor.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import {
  isTerminalWindowClass,
  PasteEngine,
} from "../src/bridge/paste-engine.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import {
  parseSnippetsYaml,
  resolveSnippetsConfigPath,
  SnippetsConfigModule,
  type SnippetsConfigSnapshot,
} from "../src/bridge/snippets-config.ts";
import { createSnippetsProvider } from "../src/bridge/widgets/snippets.ts";
import type { ServerMessage, SnippetsState } from "../src/shared/types.ts";

const REPO_SNIPPETS_SEED = resolve(import.meta.dir, "../snippets.example.yaml");

interface RecordedCommand {
  cmd: string[];
  stdin?: string;
  ignoreOutput?: boolean;
}

function createFakePasteEnv(options?: {
  activeWindowClass?: string;
  activeWindowExitCode?: number;
  clipboardText?: string | null;
  clipboardTypes?: string[] | null;
  clipboardExitCode?: number;
  dispatchOutputs?: string[];
  wlCopyExitCode?: number;
  wlCopyExitCodes?: number[];
}) {
  const calls: RecordedCommand[] = [];
  const sleeps: number[] = [];
  let dispatchIndex = 0;
  let wlCopyIndex = 0;
  let currentClipboard: string | null =
    options?.clipboardText === undefined ? null : options.clipboardText;
  let currentTypes: string[] | null | undefined = options?.clipboardTypes;

  const runCommand: RunCommand = async (
    cmd: string[],
    callOptions?: RunCommandOptions,
  ): Promise<CommandResult> => {
    calls.push({
      cmd: [...cmd],
      ...(callOptions?.stdin !== undefined ? { stdin: callOptions.stdin } : {}),
      ...(callOptions?.ignoreOutput !== undefined
        ? { ignoreOutput: callOptions.ignoreOutput }
        : {}),
    });

    if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
      if ((options?.activeWindowExitCode ?? 0) !== 0) {
        return {
          exitCode: options?.activeWindowExitCode ?? 1,
          stdout: "",
          stderr: "hyprctl failed",
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          class: options?.activeWindowClass ?? "brave-127.0.0.1__-Default",
          title: "Window",
        }),
        stderr: "",
      };
    }

    if (cmd[0] === "wl-paste") {
      if (cmd[1] === "--list-types") {
        if (currentTypes !== undefined) {
          if (currentTypes === null) {
            return { exitCode: 1, stdout: "", stderr: "Nothing is copied" };
          }
          return {
            exitCode: 0,
            stdout: `${currentTypes.join("\n")}\n`,
            stderr: "",
          };
        }
        if (options?.clipboardExitCode !== undefined && options.clipboardExitCode !== 0) {
          return {
            exitCode: options.clipboardExitCode,
            stdout: "",
            stderr: "Nothing is copied",
          };
        }
        if (currentClipboard === null) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Nothing is copied",
          };
        }
        return {
          exitCode: 0,
          stdout: "text/plain;charset=utf-8\n",
          stderr: "",
        };
      }
      if (options?.clipboardExitCode !== undefined && options.clipboardExitCode !== 0) {
        return {
          exitCode: options.clipboardExitCode,
          stdout: "",
          stderr: "Nothing is copied",
        };
      }
      if (currentClipboard === null) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Nothing is copied",
        };
      }
      return {
        exitCode: 0,
        stdout: currentClipboard,
        stderr: "",
      };
    }

    if (cmd[0] === "wl-copy") {
      const code =
        options?.wlCopyExitCodes?.[wlCopyIndex] !== undefined
          ? options.wlCopyExitCodes[wlCopyIndex]!
          : (options?.wlCopyExitCode ?? 0);
      wlCopyIndex += 1;
      if (code === 0) {
        currentClipboard = callOptions?.stdin ?? "";
        currentTypes = ["text/plain;charset=utf-8"];
      }
      return {
        exitCode: code,
        stdout: "",
        stderr: code === 0 ? "" : "wl-copy failed",
      };
    }

    if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
      const out =
        options?.dispatchOutputs?.[dispatchIndex] !== undefined
          ? options.dispatchOutputs[dispatchIndex]!
          : "ok\n";
      dispatchIndex += 1;
      return { exitCode: 0, stdout: out, stderr: "" };
    }

    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const sleep: SleepFn = async (ms) => {
    sleeps.push(ms);
  };

  return { calls, sleeps, runCommand, sleep };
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

describe("parseSnippetsYaml", () => {
  test("parses valid YAML with categories, autoEnter, and UTF-8 text", () => {
    const result = parseSnippetsYaml(`
snippets:
  - id: continua
    label: Continúa
    text: "continua"
    category: dev
    autoEnter: true
  - id: review-tdd
    label: Revisar con TDD
    text: "Revisa los cambios con ñ y acentos: áéíóú.\\nSegunda línea."
    category: review
    autoEnter: false
  - id: plain
    label: Plain Note
    text: "Just paste this"
`);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected valid snippets YAML");
    expect(result.config.snippets).toEqual([
      {
        id: "continua",
        label: "Continúa",
        text: "continua",
        category: "dev",
        autoEnter: true,
      },
      {
        id: "review-tdd",
        label: "Revisar con TDD",
        text: "Revisa los cambios con ñ y acentos: áéíóú.\nSegunda línea.",
        category: "review",
        autoEnter: false,
      },
      {
        id: "plain",
        label: "Plain Note",
        text: "Just paste this",
      },
    ]);
  });

  test("rejects duplicate IDs, missing required fields, wrong field types, and unknown keys", () => {
    const result = parseSnippetsYaml(`
bogusTop: 1
snippets:
  - id: dup
    label: First
    text: "hello"
  - id: dup
    label: Second
    text: "world"
  - id: ""
    label: Missing ID
    text: "abc"
  - id: no-label
    text: "abc"
  - id: no-text
    label: Missing Text
  - id: bad-types
    label: Bad Types
    text: "ok"
    category: 123
    autoEnter: "yes"
    extraField: nope
`);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected validation failure");
    expect(result.details?.length).toBeGreaterThanOrEqual(6);
    expect(result.details?.some((d) => d.includes("duplicated"))).toBe(true);
    expect(result.details?.some((d) => d.includes("autoEnter"))).toBe(true);
    expect(result.details?.some((d) => d.includes("category"))).toBe(true);
    expect(result.details?.some((d) => d.includes("unknown key"))).toBe(true);
  });

  test("rejects malformed YAML syntax cleanly", () => {
    const result = parseSnippetsYaml("snippets: [unterminated\n  - id: :");
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected syntax error");
    expect(result.message.toLowerCase()).toContain("yaml");
  });
});

describe("SnippetsConfigModule", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-snippets-config-"));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("auto-seeds from snippets.example.yaml when missing and includes valid default snippets", () => {
    const configPath = join(tempDir, "nested", "omaslate", "snippets.yaml");
    expect(existsSync(configPath)).toBe(false);

    const mod = new SnippetsConfigModule({
      configPath,
      seedPath: REPO_SNIPPETS_SEED,
    });

    const snap = mod.snapshot();
    expect(existsSync(configPath)).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(
      readFileSync(REPO_SNIPPETS_SEED, "utf8"),
    );
    expect(snap.error).toBeNull();
    expect(snap.config.snippets.length).toBeGreaterThanOrEqual(3);
    expect(snap.config.snippets.some((s) => s.autoEnter === true)).toBe(true);
    expect(snap.config.snippets.some((s) => typeof s.category === "string")).toBe(
      true,
    );
  });

  test("resolves OMASLATE_SNIPPETS_PATH when explicit path is omitted", () => {
    const envPath = join(tempDir, "env-snippets.yaml");
    const prev = process.env.OMASLATE_SNIPPETS_PATH;
    process.env.OMASLATE_SNIPPETS_PATH = envPath;
    try {
      expect(resolveSnippetsConfigPath()).toBe(resolve(envPath));
    } finally {
      if (prev === undefined) {
        delete process.env.OMASLATE_SNIPPETS_PATH;
      } else {
        process.env.OMASLATE_SNIPPETS_PATH = prev;
      }
    }
  });

  test("retains last valid snippets on bad reload and clears error on valid reload", () => {
    const configPath = join(tempDir, "snippets.yaml");
    writeFileSync(
      configPath,
      `
snippets:
  - id: first
    label: First Prompt
    text: "initial prompt"
    category: dev
`,
      "utf8",
    );

    const mod = new SnippetsConfigModule({
      configPath,
      seedPath: REPO_SNIPPETS_SEED,
    });
    const events: SnippetsConfigSnapshot[] = [];
    const unsubscribe = mod.subscribe((snap) => events.push(snap));

    try {
      expect(mod.snapshot().error).toBeNull();
      expect(mod.snapshot().config.snippets).toHaveLength(1);

      // 1. Corrupt YAML syntax
      writeFileSync(configPath, "snippets: [broken", "utf8");
      const syntaxSnap = mod.reload();
      expect(syntaxSnap.error).not.toBeNull();
      expect(syntaxSnap.error?.path).toBe(configPath);
      expect(syntaxSnap.config.snippets[0]?.id).toBe("first");

      // 2. Schema validation error (duplicate IDs)
      writeFileSync(
        configPath,
        `
snippets:
  - id: dup
    label: One
    text: "a"
  - id: dup
    label: Two
    text: "b"
`,
        "utf8",
      );
      const schemaSnap = mod.reload();
      expect(schemaSnap.error).not.toBeNull();
      expect(schemaSnap.error?.details?.length).toBeGreaterThanOrEqual(1);
      expect(schemaSnap.config.snippets[0]?.id).toBe("first");

      // 3. Valid recovery edit
      writeFileSync(
        configPath,
        `
snippets:
  - id: recovered
    label: Recovered
    text: "recovered prompt"
    category: review
    autoEnter: true
`,
        "utf8",
      );
      const recoveredSnap = mod.reload();
      expect(recoveredSnap.error).toBeNull();
      expect(recoveredSnap.config.snippets).toEqual([
        {
          id: "recovered",
          label: "Recovered",
          text: "recovered prompt",
          category: "review",
          autoEnter: true,
        },
      ]);
      expect(events).toHaveLength(3);
      expect(events[2]?.error).toBeNull();
    } finally {
      unsubscribe();
      mod.stop();
    }
  });

  test("redacts homedir prefix to ~ in client-visible SnippetsConfig errors without touching real HOME", () => {
    const fakeHome = join(tempDir, "fake-home");
    const configPath = join(fakeHome, ".config", "omaslate", "snippets.yaml");
    const mod = new SnippetsConfigModule({
      configPath,
      seedPath: REPO_SNIPPETS_SEED,
      homeDir: fakeHome,
    });
    writeFileSync(configPath, "snippets: [broken", "utf8");
    const snap = mod.reload();
    expect(snap.error).not.toBeNull();
    expect(snap.error?.path).toBe("~/.config/omaslate/snippets.yaml");
    expect(snap.error?.path).not.toContain(fakeHome);
    expect(snap.error?.message).not.toContain(fakeHome);
  });
});

describe("RunCommand stdin and ignoreOutput support", () => {
  test("createBunCommandRunner pipes arbitrary UTF-8, newlines, quotes, and leading dash via stdin", async () => {
    const runCommand = createBunCommandRunner({ timeoutMs: 3000 });
    const payload = '-flag "quoted" \'single\' áéíóú ñ\nline 2 $(echo nope)';
    const res = await runCommand(["cat"], { stdin: payload });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe(payload);
    expect(res.stderr).toBe("");
  });

  test("createBunCommandRunner with ignoreOutput returns immediately even when a forked background child keeps stdout/stderr open", async () => {
    const runCommand = createBunCommandRunner({ timeoutMs: 2000 });
    const startedAt = performance.now();
    const res = await runCommand(["sh", "-c", "sleep 1 & exit 0"], {
      stdin: "clipboard payload",
      ignoreOutput: true,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(elapsedMs).toBeLessThan(500);
  });
});

describe("isTerminalWindowClass", () => {
  test("recognizes terminal window classes case-insensitively and rejects non-terminals", () => {
    const terminals = [
      "Alacritty",
      "alacritty",
      "kitty",
      "KITTY",
      "foot",
      "footclient",
      "wezterm",
      "org.wezfurlong.wezterm",
      "ghostty",
      "com.mitchellh.ghostty",
      "konsole",
      "org.kde.konsole",
      "gnome-terminal",
      "org.gnome.Terminal",
      "xterm",
      "xterm-256color",
      "st",
      "st-256color",
      "rio",
    ];
    for (const cls of terminals) {
      expect(isTerminalWindowClass(cls)).toBe(true);
    }

    const nonTerminals = [
      "",
      "brave-127.0.0.1__-Default",
      "firefox",
      "chromium",
      "code",
      "obsidian",
      "postman",
      "rustdesk",
      "fast-browser",
    ];
    for (const cls of nonTerminals) {
      expect(isTerminalWindowClass(cls)).toBe(false);
    }
  });
});

describe("PasteEngine", () => {
  test("uses CTRL SHIFT, v for terminals, passes snippet via wl-copy stdin with ignoreOutput, settles clipboard, and restores prior clipboard", async () => {
    const snippetText = '-leading "quote" áéíóú ñ\nsecond line';
    const priorClipboard = "previous clipboard content with ñ";
    const env = createFakePasteEnv({
      activeWindowClass: "Alacritty",
      clipboardText: priorClipboard,
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
    });

    const result = await engine.paste(snippetText);
    expect(result.ok).toBe(true);
    expect(result.code).toBe("ok");

    expect(env.calls).toEqual([
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: snippetText, ignoreOutput: true },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL SHIFT, v, "] },
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: priorClipboard, ignoreOutput: true },
    ]);
    expect(env.sleeps).toEqual([30, 250]);
  });

  test("uses CTRL, v for non-terminal windows, honors custom clipboardSettleMs, and skips restore when clipboard was empty", async () => {
    const env = createFakePasteEnv({
      activeWindowClass: "brave-127.0.0.1__-Default",
      clipboardText: null,
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
      clipboardSettleMs: 45,
    });

    const result = await engine.paste("hello browser");
    expect(result.ok).toBe(true);
    expect(env.calls).toEqual([
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: "hello browser", ignoreOutput: true },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL, v, "] },
    ]);
    expect(env.sleeps).toEqual([45]);
  });

  test("skips clipboard restore when prior clipboard already equals snippet text", async () => {
    const env = createFakePasteEnv({
      activeWindowClass: "firefox",
      clipboardText: "same text",
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
      clipboardSettleMs: 0,
    });

    const result = await engine.paste("same text");
    expect(result.ok).toBe(true);
    expect(env.calls).toEqual([
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: "same text", ignoreOutput: true },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL, v, "] },
    ]);
    expect(env.sleeps).toEqual([]);
  });

  test("dispatches Return after 30ms delay only when autoEnter is true", async () => {
    const env = createFakePasteEnv({
      activeWindowClass: "kitty",
      clipboardText: "old text",
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
      restoreDelayMs: 300,
    });

    const result = await engine.paste("continua", { autoEnter: true });
    expect(result.ok).toBe(true);
    expect(env.calls).toEqual([
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: "continua", ignoreOutput: true },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL SHIFT, v, "] },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", ", Return, "] },
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: "old text", ignoreOutput: true },
    ]);
    expect(env.sleeps).toEqual([30, 30, 300]);
  });

  test("detects hyprctl dispatch stdout errors and restores prior clipboard cleanly", async () => {
    const env = createFakePasteEnv({
      activeWindowClass: "firefox",
      clipboardText: "keep me safe",
      dispatchOutputs: ["sendshortcut: invalid key\n"],
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
    });

    const result = await engine.paste("snippet text");
    expect(result.ok).toBe(false);
    expect(result.code).toBe("error");
    expect(result.message).toContain("sendshortcut: invalid key");
    expect(env.calls[env.calls.length - 1]).toEqual({
      cmd: ["wl-copy"],
      stdin: "keep me safe",
      ignoreOutput: true,
    });
  });

  test("refuses immediately when hyprlock is active without touching clipboard or Hyprland", async () => {
    const env = createFakePasteEnv({
      activeWindowClass: "Alacritty",
      clipboardText: "secret",
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => true,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
    });

    const result = await engine.paste("continua", { autoEnter: true });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("locked");
    expect(env.calls).toHaveLength(0);
    expect(env.sleeps).toHaveLength(0);
  });

  test("serializes overlapping paste calls via mutex without cross-contaminating clipboard", async () => {
    let clipboard = "user-original";
    const pasted: string[] = [];
    const runCommand: RunCommand = async (cmd, callOptions) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ class: "Alacritty" }),
          stderr: "",
        };
      }
      if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
        return { exitCode: 0, stdout: "text/plain;charset=utf-8\n", stderr: "" };
      }
      if (cmd[0] === "wl-paste") {
        return { exitCode: 0, stdout: clipboard, stderr: "" };
      }
      if (cmd[0] === "wl-copy") {
        clipboard = callOptions?.stdin ?? "";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        pasted.push(clipboard);
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep: async () => {
        // Yield across microtasks/timers so concurrent calls would interleave without mutex
        await new Promise((r) => setTimeout(r, 2));
      },
      clipboardSettleMs: 1,
      restoreDelayMs: 1,
    });

    const [res1, res2] = await Promise.all([
      engine.paste("first-snippet"),
      engine.paste("second-snippet"),
    ]);

    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);
    expect(pasted).toEqual(["first-snippet", "second-snippet"]);
    expect(clipboard).toBe("user-original");
  });

  test("skips text snapshot and restore when clipboard holds only non-text MIME types (e.g. image/png)", async () => {
    const env = createFakePasteEnv({
      activeWindowClass: "firefox",
      clipboardText: "PNG_BINARY_BYTES",
      clipboardTypes: ["image/png", "image/jpeg"],
    });
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
      clipboardSettleMs: 0,
    });

    const result = await engine.paste("hello text");
    expect(result.ok).toBe(true);
    expect(env.calls).toEqual([
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-copy"], stdin: "hello text", ignoreOutput: true },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL, v, "] },
    ]);
    expect(env.sleeps).toEqual([]);
  });

  test("re-checks hyprlock immediately before paste shortcut and before Return, restoring clipboard if locked mid-paste", async () => {
    // 1. Lock engages after wl-copy, before paste shortcut
    let lockChecks = 0;
    const env1 = createFakePasteEnv({
      activeWindowClass: "firefox",
      clipboardText: "keep-before-paste",
    });
    const executor1 = new ActionExecutor({
      runCommand: env1.runCommand,
      isLocked: async () => {
        lockChecks += 1;
        return lockChecks >= 2;
      },
    });
    const engine1 = new PasteEngine({
      runCommand: env1.runCommand,
      actionExecutor: executor1,
      sleep: env1.sleep,
      clipboardSettleMs: 0,
    });

    const res1 = await engine1.paste("snippet-1");
    expect(res1.ok).toBe(false);
    expect(res1.code).toBe("locked");
    expect(
      env1.calls.some((c) => c.cmd[0] === "hyprctl" && c.cmd[1] === "dispatch"),
    ).toBe(false);
    expect(env1.calls[env1.calls.length - 1]).toEqual({
      cmd: ["wl-copy"],
      stdin: "keep-before-paste",
      ignoreOutput: true,
    });

    // 2. Lock engages after paste shortcut, before Return (autoEnter: true)
    let lockChecks2 = 0;
    const env2 = createFakePasteEnv({
      activeWindowClass: "firefox",
      clipboardText: "keep-before-enter",
    });
    const executor2 = new ActionExecutor({
      runCommand: env2.runCommand,
      isLocked: async () => {
        lockChecks2 += 1;
        return lockChecks2 >= 3;
      },
    });
    const engine2 = new PasteEngine({
      runCommand: env2.runCommand,
      actionExecutor: executor2,
      sleep: env2.sleep,
      clipboardSettleMs: 0,
      autoEnterDelayMs: 0,
      restoreDelayMs: 0,
    });

    const res2 = await engine2.paste("snippet-2", { autoEnter: true });
    expect(res2.ok).toBe(false);
    expect(res2.code).toBe("locked");
    expect(
      env2.calls.filter(
        (c) => c.cmd[0] === "hyprctl" && c.cmd[1] === "dispatch",
      ),
    ).toEqual([
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL, v, "] },
    ]);
    expect(env2.calls[env2.calls.length - 1]).toEqual({
      cmd: ["wl-copy"],
      stdin: "keep-before-enter",
      ignoreOutput: true,
    });
  });

  test("does not clobber clipboard on wl-copy failure and restores prior clipboard on autoEnter Return dispatch failure", async () => {
    // 1. wl-copy fails on write -> never attempts blind restore (F6: avoids clobbering newer user copy)
    const envCopyFail = createFakePasteEnv({
      activeWindowClass: "firefox",
      clipboardText: "original-text",
      wlCopyExitCodes: [1, 0],
    });
    const execCopyFail = new ActionExecutor({
      runCommand: envCopyFail.runCommand,
      isLocked: async () => false,
    });
    const engineCopyFail = new PasteEngine({
      runCommand: envCopyFail.runCommand,
      actionExecutor: execCopyFail,
      sleep: envCopyFail.sleep,
      clipboardSettleMs: 0,
    });

    const copyFailRes = await engineCopyFail.paste("new-snippet");
    expect(copyFailRes.ok).toBe(false);
    expect(copyFailRes.code).toBe("error");
    expect(envCopyFail.calls.filter((c) => c.cmd[0] === "wl-copy")).toEqual([
      {
        cmd: ["wl-copy"],
        stdin: "new-snippet",
        ignoreOutput: true,
      },
    ]);

    // 2. autoEnter Return dispatch fails -> restores clipboard and returns error
    const envEnterFail = createFakePasteEnv({
      activeWindowClass: "kitty",
      clipboardText: "original-before-enter",
      dispatchOutputs: ["ok\n", "sendshortcut: failed return\n"],
    });
    const execEnterFail = new ActionExecutor({
      runCommand: envEnterFail.runCommand,
      isLocked: async () => false,
    });
    const engineEnterFail = new PasteEngine({
      runCommand: envEnterFail.runCommand,
      actionExecutor: execEnterFail,
      sleep: envEnterFail.sleep,
      clipboardSettleMs: 0,
      autoEnterDelayMs: 0,
      restoreDelayMs: 0,
    });

    const enterFailRes = await engineEnterFail.paste("run-cmd", {
      autoEnter: true,
    });
    expect(enterFailRes.ok).toBe(false);
    expect(enterFailRes.code).toBe("error");
    expect(enterFailRes.message).toContain("failed return");
    expect(envEnterFail.calls[envEnterFail.calls.length - 1]).toEqual({
      cmd: ["wl-copy"],
      stdin: "original-before-enter",
      ignoreOutput: true,
    });
  });
});

describe("SnippetsProvider & BridgeServer on-demand live state seam", () => {
  let tempDir = "";
  let server: BridgeServer | null = null;
  let deckConfig: DeckConfigModule | null = null;
  let snippetsConfig: SnippetsConfigModule | null = null;
  let ws: WebSocket | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-snippets-hub-"));
  });

  afterEach(() => {
    ws?.close();
    ws = null;
    server?.stop();
    server = null;
    deckConfig?.stop();
    deckConfig = null;
    snippetsConfig?.stop();
    snippetsConfig = null;
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("streams widgets['snippets'] in snapshot & hot-reload patches and routes snippets/paste even when omitted from DeckConfig.widgets", async () => {
    const deckPath = join(tempDir, "config.yaml");
    const snippetsPath = join(tempDir, "snippets.yaml");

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

    writeFileSync(
      snippetsPath,
      `
snippets:
  - id: continua
    label: Continúa
    text: "continua"
    category: dev
    autoEnter: true
  - id: review
    label: Review TDD
    text: "Revisa con TDD y áéíóú ñ"
    category: review
    autoEnter: false
`,
      "utf8",
    );

    const env = createFakePasteEnv({
      activeWindowClass: "Alacritty",
      clipboardText: "original",
    });
    let locked = false;
    const actionExecutor = new ActionExecutor({
      runCommand: env.runCommand,
      isLocked: async () => locked,
    });
    const pasteEngine = new PasteEngine({
      runCommand: env.runCommand,
      actionExecutor,
      sleep: env.sleep,
    });

    deckConfig = new DeckConfigModule({ configPath: deckPath });
    snippetsConfig = new SnippetsConfigModule({
      configPath: snippetsPath,
      seedPath: REPO_SNIPPETS_SEED,
    });
    const snippetsProvider = createSnippetsProvider({
      snippetsConfig,
      pasteEngine,
    });

    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      deckConfig,
      providers: [snippetsProvider],
    });
    const info = server.start();

    ws = new WebSocket(info.wsUrl);
    const messages = createMessageQueue(ws);

    // 1. Initial snapshot includes live snippets state even though snippets is NOT in DeckConfig.widgets
    const initial = await messages.next();
    expect(initial.type).toBe("snapshot");
    if (initial.type !== "snapshot") throw new Error("Expected snapshot");
    expect(initial.state.config.widgets.map((w) => w.id)).toEqual([
      "system-clock",
    ]);
    const initialSnippets = initial.state.widgets["snippets"] as SnippetsState;
    expect(initialSnippets).toEqual({
      available: true,
      snippets: [
        {
          id: "continua",
          label: "Continúa",
          text: "continua",
          category: "dev",
          autoEnter: true,
        },
        {
          id: "review",
          label: "Review TDD",
          text: "Revisa con TDD y áéíóú ñ",
          category: "review",
          autoEnter: false,
        },
      ],
      categories: ["dev", "review"],
      configError: null,
    });

    // 2. Hot-reloading snippets.yaml broadcasts a live patch with updated widgets["snippets"]
    writeFileSync(
      snippetsPath,
      `
snippets:
  - id: continua
    label: Continúa
    text: "continua"
    category: dev
    autoEnter: true
  - id: git-status
    label: Git Status
    text: "git status"
    category: git
`,
      "utf8",
    );
    snippetsConfig.reload();

    const reloadPatch = await messages.next();
    expect(reloadPatch.type).toBe("patch");
    if (reloadPatch.type !== "patch") throw new Error("Expected patch");
    const updatedSnippets = reloadPatch.patch.widgets?.[
      "snippets"
    ] as SnippetsState;
    expect(updatedSnippets.categories).toEqual(["dev", "git"]);
    expect(updatedSnippets.snippets.map((s) => s.id)).toEqual([
      "continua",
      "git-status",
    ]);
    expect(updatedSnippets.configError).toBeNull();

    // 3. Action target="snippets", action="paste" uses snippet's autoEnter and round-trips action_ack
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "snip-1",
        target: "snippets",
        action: "paste",
        payload: { id: "continua" },
      }),
    );

    const ack1 = await messages.next();
    expect(ack1.type).toBe("action_ack");
    if (ack1.type !== "action_ack") throw new Error("Expected action_ack");
    expect(ack1.requestId).toBe("snip-1");
    expect(ack1.target).toBe("snippets");
    expect(ack1.action).toBe("paste");
    expect(ack1.result.ok).toBe(true);
    expect(env.calls).toEqual([
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: "continua", ignoreOutput: true },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", "CTRL SHIFT, v, "] },
      { cmd: ["hyprctl", "activewindow", "-j"] },
      { cmd: ["hyprctl", "dispatch", "sendshortcut", ", Return, "] },
      { cmd: ["wl-paste", "--list-types"] },
      { cmd: ["wl-paste", "--no-newline"] },
      { cmd: ["wl-copy"], stdin: "original", ignoreOutput: true },
    ]);

    // 4. Explicit autoEnter override in payload overrides snippet default
    env.calls.length = 0;
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "snip-override",
        target: "snippets",
        action: "paste",
        payload: { id: "continua", autoEnter: false },
      }),
    );
    const ackOverride = await messages.next();
    expect(ackOverride.type).toBe("action_ack");
    if (ackOverride.type === "action_ack") {
      expect(ackOverride.result.ok).toBe(true);
    }
    expect(
      env.calls.some(
        (c) =>
          c.cmd[0] === "hyprctl" &&
          c.cmd[3] === ", Return, ",
      ),
    ).toBe(false);

    // 5. Unknown snippet ID returns not_found, invalid action/payload returns invalid_action
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "snip-missing",
        target: "snippets",
        action: "paste",
        payload: { id: "does-not-exist" },
      }),
    );
    const ackMissing = await messages.next();
    expect(ackMissing.type).toBe("action_ack");
    if (ackMissing.type === "action_ack") {
      expect(ackMissing.result.ok).toBe(false);
      expect(ackMissing.result.code).toBe("not_found");
    }

    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "snip-bad-action",
        target: "snippets",
        action: "shell",
        payload: { id: "continua" },
      }),
    );
    const ackBadAction = await messages.next();
    expect(ackBadAction.type).toBe("action_ack");
    if (ackBadAction.type === "action_ack") {
      expect(ackBadAction.result.ok).toBe(false);
      expect(ackBadAction.result.code).toBe("invalid_action");
    }

    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "snip-bad-autoenter",
        target: "snippets",
        action: "paste",
        payload: { id: "continua", autoEnter: "yes" },
      }),
    );
    const ackBadAutoEnter = await messages.next();
    expect(ackBadAutoEnter.type).toBe("action_ack");
    if (ackBadAutoEnter.type === "action_ack") {
      expect(ackBadAutoEnter.result.ok).toBe(false);
      expect(ackBadAutoEnter.result.code).toBe("invalid_action");
    }

    // 6. Invalid snippets.yaml reload broadcasts configError while retaining last valid snippets
    writeFileSync(snippetsPath, "snippets: [broken", "utf8");
    snippetsConfig.reload();
    const errPatch = await messages.next();
    expect(errPatch.type).toBe("patch");
    if (errPatch.type === "patch") {
      const errSnippets = errPatch.patch.widgets?.["snippets"] as SnippetsState;
      expect(errSnippets.configError).not.toBeNull();
      expect(errSnippets.snippets.map((s) => s.id)).toEqual([
        "continua",
        "git-status",
      ]);
    }

    // 7. Locked session refuses paste cleanly
    locked = true;
    env.calls.length = 0;
    ws.send(
      JSON.stringify({
        type: "action",
        requestId: "snip-locked",
        target: "snippets",
        action: "paste",
        payload: { id: "git-status" },
      }),
    );
    const ackLocked = await messages.next();
    expect(ackLocked.type).toBe("action_ack");
    if (ackLocked.type === "action_ack") {
      expect(ackLocked.result.ok).toBe(false);
      expect(ackLocked.result.code).toBe("locked");
    }
    expect(env.calls).toHaveLength(0);
  });
});
