import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  createFastHyprlockProbe,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import { PasteEngine } from "../src/bridge/paste-engine.ts";

describe("PasteEngine state-machine hardening", () => {
  test("F1A: fresh lock re-checks catch hyprlock engaging during clipboardSettleMs and autoEnterDelayMs despite 150ms FastLockProbe TTL", async () => {
    // 1. hyprlock engages during 30ms clipboardSettleMs (< 150ms TTL)
    {
      const procDir = mkdtempSync(join(tmpdir(), "omaslate-pe-f1a-1-"));
      try {
        let nowMs = 10_000;
        const isLocked = createFastHyprlockProbe({
          procDir,
          cacheTtlMs: 150,
          now: () => nowMs,
        });

        let clipboard = "ORIG";
        const dispatches: string[] = [];

        const runCommand: RunCommand = async (cmd, opts) => {
          if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ address: "0x1", class: "brave-browser" }),
              stderr: "",
            };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
            return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
            return { exitCode: 0, stdout: clipboard, stderr: "" };
          }
          if (cmd[0] === "wl-copy") {
            clipboard = opts?.stdin ?? "";
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (
            cmd[0] === "hyprctl" &&
            cmd[1] === "dispatch" &&
            cmd[2] === "sendshortcut"
          ) {
            dispatches.push(cmd[3]!);
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        };

        const sleep = async (ms: number) => {
          nowMs += ms;
          if (ms === 30) {
            mkdirSync(join(procDir, "4242"), { recursive: true });
            writeFileSync(join(procDir, "4242", "comm"), "hyprlock\n");
          }
        };

        const actionExecutor = new ActionExecutor({
          runCommand,
          isLocked,
          sleep,
        });
        const engine = new PasteEngine({
          runCommand,
          actionExecutor,
          sleep,
          lockFilePath: null,
        });

        const res = await engine.paste("secret-command", { autoEnter: true });
        expect(res).toMatchObject({ ok: false, code: "locked" });
        expect(dispatches).toEqual([]);
        expect(clipboard).toBe("ORIG");
      } finally {
        rmSync(procDir, { recursive: true, force: true });
      }
    }

    // 2. hyprlock engages during 30ms autoEnterDelayMs (< 150ms TTL)
    {
      const procDir = mkdtempSync(join(tmpdir(), "omaslate-pe-f1a-2-"));
      try {
        let nowMs = 20_000;
        const isLocked = createFastHyprlockProbe({
          procDir,
          cacheTtlMs: 150,
          now: () => nowMs,
        });

        let clipboard = "ORIG_ENTER";
        const dispatches: string[] = [];

        const runCommand: RunCommand = async (cmd, opts) => {
          if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ address: "0x1", class: "brave-browser" }),
              stderr: "",
            };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
            return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
            return { exitCode: 0, stdout: clipboard, stderr: "" };
          }
          if (cmd[0] === "wl-copy") {
            clipboard = opts?.stdin ?? "";
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (
            cmd[0] === "hyprctl" &&
            cmd[1] === "dispatch" &&
            cmd[2] === "sendshortcut"
          ) {
            dispatches.push(cmd[3]!);
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        };

        const sleep = async (ms: number) => {
          nowMs += ms;
          if (ms === 30 && dispatches.length === 1) {
            // Engage hyprlock during autoEnterDelayMs (after paste, before Return)
            mkdirSync(join(procDir, "4243"), { recursive: true });
            writeFileSync(join(procDir, "4243", "comm"), "hyprlock\n");
          }
        };

        const actionExecutor = new ActionExecutor({
          runCommand,
          isLocked,
          sleep,
        });
        const engine = new PasteEngine({
          runCommand,
          actionExecutor,
          sleep,
          restoreDelayMs: 0,
          lockFilePath: null,
        });

        const res = await engine.paste("secret-command", { autoEnter: true });
        expect(res).toMatchObject({ ok: false, code: "locked" });
        expect(dispatches).toEqual(["CTRL, v, "]);
        expect(clipboard).toBe("ORIG_ENTER");
      } finally {
        rmSync(procDir, { recursive: true, force: true });
      }
    }
  });

  test("F3: expectedWindowAddress aborts without pasting or pressing Return if focus moved, and restores clipboard safely", async () => {
    let activeAddress = "0x1";
    let activeClass = "t3-code";
    let clipboard = "ORIG";
    const dispatches: string[] = [];

    const runCommand: RunCommand = async (cmd, opts) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ address: activeAddress, class: activeClass }),
          stderr: "",
        };
      }
      if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
        return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
      }
      if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
        return { exitCode: 0, stdout: clipboard, stderr: "" };
      }
      if (cmd[0] === "wl-copy") {
        clipboard = opts?.stdin ?? "";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (
        cmd[0] === "hyprctl" &&
        cmd[1] === "dispatch" &&
        cmd[2] === "sendshortcut"
      ) {
        dispatches.push(cmd[3]!);
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    // 1. Focus moves during clipboardSettleMs before paste shortcut
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const engine = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep: async (ms) => {
        if (ms === 30) {
          activeAddress = "0x999";
          activeClass = "slack";
        }
      },
      clipboardSettleMs: 30,
      restoreDelayMs: 0,
      lockFilePath: null,
    });

    const resBeforePaste = await engine.paste("thread-secret-9999", {
      autoEnter: false,
      expectedWindowAddress: "0x1",
    });
    expect(resBeforePaste.ok).toBe(false);
    expect(resBeforePaste.data).toMatchObject({ reason: "focus_lost" });
    expect(dispatches).toEqual([]);
    expect(clipboard).toBe("ORIG");

    // 2. Focus matches (case-insensitively) before paste, then moves before autoEnter Return
    activeAddress = "0xAbC";
    activeClass = "t3-code";
    dispatches.length = 0;
    const engine2 = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep: async (ms) => {
        if (ms === 30 && dispatches.length === 1) {
          activeAddress = "0x999";
          activeClass = "slack";
        }
      },
      clipboardSettleMs: 30,
      autoEnterDelayMs: 30,
      restoreDelayMs: 0,
      lockFilePath: null,
    });

    const resBeforeEnter = await engine2.paste("thread-query", {
      autoEnter: true,
      expectedWindowAddress: "0xabc",
    });
    expect(resBeforeEnter.ok).toBe(false);
    expect(resBeforeEnter.data).toMatchObject({ reason: "focus_lost" });
    expect(dispatches).toEqual(["CTRL, v, "]);
    expect(clipboard).toBe("ORIG");
  });

  test("F8: reads active window after clipboardSettleMs (matching switched terminal) and skips Return if window switches during autoEnterDelayMs", async () => {
    // 1. With addresses present
    {
      let activeAddress = "0x10";
      let activeClass = "brave-browser";
      let clipboard = "ORIG";
      const dispatches: Array<{ shortcut: string; actualWindow: string }> = [];

      const runCommand: RunCommand = async (cmd, opts) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              address: activeAddress,
              class: activeClass,
            }),
            stderr: "",
          };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
          return { exitCode: 0, stdout: clipboard, stderr: "" };
        }
        if (cmd[0] === "wl-copy") {
          clipboard = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (
          cmd[0] === "hyprctl" &&
          cmd[1] === "dispatch" &&
          cmd[2] === "sendshortcut"
        ) {
          dispatches.push({ shortcut: cmd[3]!, actualWindow: activeClass });
          return { exitCode: 0, stdout: "ok", stderr: "" };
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
        sleep: async (ms) => {
          if (ms === 30 && dispatches.length === 0) {
            activeAddress = "0x20";
            activeClass = "kitty";
          } else if (ms === 30 && dispatches.length === 1) {
            activeAddress = "0x30";
            activeClass = "slack";
          }
        },
        clipboardSettleMs: 30,
        autoEnterDelayMs: 30,
        restoreDelayMs: 0,
        lockFilePath: null,
      });

      const res = await engine.paste("rm -rf build", { autoEnter: true });
      expect(res.ok).toBe(false);
      expect(res.data).toMatchObject({ reason: "focus_lost" });
      expect(dispatches).toEqual([
        { shortcut: "CTRL SHIFT, v, ", actualWindow: "kitty" },
      ]);
      expect(clipboard).toBe("ORIG");
    }

    // 2. Even when activewindow JSON omits `address`, class change before Return still skips Return
    {
      let activeClass = "brave-browser";
      let clipboard = "ORIG";
      const dispatches: Array<{ shortcut: string; actualWindow: string }> = [];

      const runCommand: RunCommand = async (cmd, opts) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ class: activeClass }),
            stderr: "",
          };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
          return { exitCode: 0, stdout: clipboard, stderr: "" };
        }
        if (cmd[0] === "wl-copy") {
          clipboard = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (
          cmd[0] === "hyprctl" &&
          cmd[1] === "dispatch" &&
          cmd[2] === "sendshortcut"
        ) {
          dispatches.push({ shortcut: cmd[3]!, actualWindow: activeClass });
          return { exitCode: 0, stdout: "ok", stderr: "" };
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
        sleep: async (ms) => {
          if (ms === 30 && dispatches.length === 0) {
            activeClass = "kitty";
          } else if (ms === 30 && dispatches.length === 1) {
            activeClass = "slack";
          }
        },
        clipboardSettleMs: 30,
        autoEnterDelayMs: 30,
        restoreDelayMs: 0,
        lockFilePath: null,
      });

      const res = await engine.paste("rm -rf build", { autoEnter: true });
      expect(res.ok).toBe(false);
      expect(res.data).toMatchObject({ reason: "focus_lost" });
      expect(dispatches).toEqual([
        { shortcut: "CTRL SHIFT, v, ", actualWindow: "kitty" },
      ]);
      expect(clipboard).toBe("ORIG");
    }
  });

  test("F5: cross-process advisory lockfile serializes independent PasteEngine instances and breaks stale locks (> 10s)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omaslate-pe-f5-"));
    const lockFilePath = join(dir, "paste.lock");
    try {
      let clipboard = "ORIG";
      const pastedPayloads: Array<{ actor: string; text: string }> = [];

      const makeRunner =
        (actor: "bridge" | "cli"): RunCommand =>
        async (cmd, opts) => {
          if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ address: "0x1", class: "brave-browser" }),
              stderr: "",
            };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
            return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
            return { exitCode: 0, stdout: clipboard, stderr: "" };
          }
          if (cmd[0] === "wl-copy") {
            clipboard = opts?.stdin ?? "";
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (
            cmd[0] === "hyprctl" &&
            cmd[1] === "dispatch" &&
            cmd[2] === "sendshortcut"
          ) {
            pastedPayloads.push({ actor, text: clipboard });
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        };

      const realShortSleep = (ms: number) =>
        new Promise<void>((r) => setTimeout(r, ms));

      const bridgeRunner = makeRunner("bridge");
      const bridgeEngine = new PasteEngine({
        runCommand: bridgeRunner,
        actionExecutor: new ActionExecutor({
          runCommand: bridgeRunner,
          isLocked: async () => false,
        }),
        sleep: realShortSleep,
        clipboardSettleMs: 15,
        restoreDelayMs: 15,
        lockFilePath,
        lockRetryMs: 5,
      });

      const cliRunner = makeRunner("cli");
      const cliEngine = new PasteEngine({
        runCommand: cliRunner,
        actionExecutor: new ActionExecutor({
          runCommand: cliRunner,
          isLocked: async () => false,
        }),
        sleep: realShortSleep,
        clipboardSettleMs: 15,
        restoreDelayMs: 15,
        lockFilePath,
        lockRetryMs: 5,
      });

      const [r1, r2] = await Promise.all([
        bridgeEngine.paste("BRIDGE_CMD"),
        cliEngine.paste("CLI_CMD"),
      ]);

      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      // Each actor pasted its OWN snippet with zero cross-contamination
      expect(pastedPayloads).toContainEqual({
        actor: "bridge",
        text: "BRIDGE_CMD",
      });
      expect(pastedPayloads).toContainEqual({ actor: "cli", text: "CLI_CMD" });
      expect(clipboard).toBe("ORIG");
      expect(existsSync(lockFilePath)).toBe(false);

      // Stale lockfile (> 10s old) is safely broken and released in finally
      writeFileSync(lockFilePath, "999999:0:dead-process", "utf8");
      const oldTime = new Date(Date.now() - 15_000);
      utimesSync(lockFilePath, oldTime, oldTime);

      const staleRes = await bridgeEngine.paste("AFTER_STALE");
      expect(staleRes.ok).toBe(true);
      expect(clipboard).toBe("ORIG");
      expect(existsSync(lockFilePath)).toBe(false);

      // Lockfile is always released in finally even when wl-copy fails or throws
      const failRunner: RunCommand = async (cmd) => {
        if (cmd[0] === "wl-copy") {
          throw new Error("boom wl-copy");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const failEngine = new PasteEngine({
        runCommand: failRunner,
        actionExecutor: new ActionExecutor({
          runCommand: failRunner,
          isLocked: async () => false,
        }),
        sleep: async () => {},
        lockFilePath,
      });
      const failRes = await failEngine.paste("FAIL_CMD");
      expect(failRes.ok).toBe(false);
      expect(existsSync(lockFilePath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("F6: does not clobber user's new text/image clipboard during restoreDelayMs, and never restores on wl-copy failure", async () => {
    // 1. User copies new text during restoreDelayMs -> keep user's new copy
    {
      let clipboard = "ORIG";
      const runCommand: RunCommand = async (cmd, opts) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ address: "0x1", class: "brave-browser" }),
            stderr: "",
          };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
          return { exitCode: 0, stdout: clipboard, stderr: "" };
        }
        if (cmd[0] === "wl-copy") {
          clipboard = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const engine = new PasteEngine({
        runCommand,
        actionExecutor: new ActionExecutor({
          runCommand,
          isLocked: async () => false,
        }),
        sleep: async (ms) => {
          if (ms === 250) {
            clipboard = "USER_NEW_CLIPBOARD";
          }
        },
        clipboardSettleMs: 30,
        restoreDelayMs: 250,
        lockFilePath: null,
      });

      const res = await engine.paste("SNIPPET");
      expect(res.ok).toBe(true);
      expect(clipboard).toBe("USER_NEW_CLIPBOARD");
      expect(res.data).toMatchObject({ restoredClipboard: false });
    }

    // 2. User copies an image (image/png) during restoreDelayMs -> skip restore without reading binary
    {
      let clipboard = "ORIG";
      let mimeTypes = "text/plain\n";
      const wlCopyInputs: string[] = [];

      const runCommand: RunCommand = async (cmd, opts) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ address: "0x1", class: "brave-browser" }),
            stderr: "",
          };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: mimeTypes, stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
          return { exitCode: 0, stdout: clipboard, stderr: "" };
        }
        if (cmd[0] === "wl-copy") {
          wlCopyInputs.push(opts?.stdin ?? "");
          clipboard = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const engine = new PasteEngine({
        runCommand,
        actionExecutor: new ActionExecutor({
          runCommand,
          isLocked: async () => false,
        }),
        sleep: async (ms) => {
          if (ms === 250) {
            mimeTypes = "image/png\n";
            clipboard = "<PNG_BYTES>";
          }
        },
        clipboardSettleMs: 30,
        restoreDelayMs: 250,
        lockFilePath: null,
      });

      const res = await engine.paste("SNIPPET");
      expect(res.ok).toBe(true);
      expect(wlCopyInputs).toEqual(["SNIPPET"]);
      expect(clipboard).toBe("<PNG_BYTES>");
      expect(res.data).toMatchObject({ restoredClipboard: false });
    }

    // 3. wl-copy fails -> NEVER restore clipboard (do not clobber user copy)
    {
      let clipboard = "ORIG";
      const wlCopyCalls: string[] = [];

      const runCommand: RunCommand = async (cmd, opts) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ address: "0x1", class: "brave-browser" }),
            stderr: "",
          };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
          return { exitCode: 0, stdout: clipboard, stderr: "" };
        }
        if (cmd[0] === "wl-copy") {
          wlCopyCalls.push(opts?.stdin ?? "");
          if (wlCopyCalls.length === 1) {
            // User copied something right as wl-copy failed
            clipboard = "USER_RECENT_COPY";
            return { exitCode: 1, stdout: "", stderr: "wl-copy failed" };
          }
          clipboard = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const engine = new PasteEngine({
        runCommand,
        actionExecutor: new ActionExecutor({
          runCommand,
          isLocked: async () => false,
        }),
        sleep: async () => {},
        lockFilePath: null,
      });

      const res = await engine.paste("SNIPPET");
      expect(res.ok).toBe(false);
      expect(res.code).toBe("error");
      expect(wlCopyCalls).toEqual(["SNIPPET"]);
      expect(clipboard).toBe("USER_RECENT_COPY");
    }
  });

  test("lockfile acquisition handles dangling symlinks with bounded timeout instead of spinning infinitely", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omaslate-pe-symlink-"));
    try {
      const lockPath = join(dir, "paste.lock");
      // Dangling symlink: openSync("wx") -> EEXIST, statSync -> ENOENT, lstatSync -> symlink
      symlinkSync(join(dir, "does-not-exist"), lockPath);

      const runCommand: RunCommand = async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
      const engine = new PasteEngine({
        runCommand,
        actionExecutor: new ActionExecutor({
          runCommand,
          isLocked: async () => false,
        }),
        sleep: async () => {},
        lockFilePath: lockPath,
        lockTimeoutMs: 40,
        lockRetryMs: 10,
      });

      const startedAt = Date.now();
      const res = await engine.paste("hello");
      const elapsedMs = Date.now() - startedAt;

      expect(res.ok).toBe(false);
      expect(res.code).toBe("error");
      expect(res.message).toContain("Timed out waiting for cross-process paste lock");
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
