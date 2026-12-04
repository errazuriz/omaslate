import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  SessionLockMonitor,
  createFastHyprlockProbe,
  createHyprlockProbe,
  type CommandResult,
  type RunCommand,
  type RunCommandOptions,
} from "../src/bridge/action-executor.ts";

function createFakeRunner(
  responder?: (
    cmd: string[],
    index: number,
    options?: RunCommandOptions,
  ) => CommandResult | Promise<CommandResult>,
) {
  const calls: string[][] = [];
  const optionsByCall: (RunCommandOptions | undefined)[] = [];
  const runCommand: RunCommand = async (cmd, options) => {
    const idx = calls.length;
    calls.push([...cmd]);
    optionsByCall.push(options ? { ...options } : undefined);
    if (responder) {
      return await responder(cmd, idx, options);
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, optionsByCall, runCommand };
}

describe("ActionExecutor", () => {
  test("dispatches hyprctl actions with exact args and detects dispatcher stdout errors", async () => {
    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[2] === "sendshortcut" && cmd[3] === ",bad,") {
        return { exitCode: 0, stdout: "sendshortcut: invalid args\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    });
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });

    const result = await executor.execute({
      kind: "hyprctl",
      args: ["dispatch", "exec", "alacritty"],
    });

    expect(result.ok).toBe(true);
    expect(result.code).toBe("ok");

    const badDispatch = await executor.execute({
      kind: "hyprctl",
      args: ["dispatch", "sendshortcut", ",bad,"],
    });
    expect(badDispatch.ok).toBe(false);
    expect(badDispatch.code).toBe("error");
    expect(badDispatch.message).toContain("sendshortcut: invalid args");

    expect(calls).toEqual([
      ["hyprctl", "dispatch", "exec", "alacritty"],
      ["hyprctl", "dispatch", "sendshortcut", ",bad,"],
    ]);
  });

  test("converts key combos and arrays into wtype modifier/key arguments", async () => {
    const { calls, runCommand } = createFakeRunner();
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });

    const r1 = await executor.execute({
      kind: "key",
      keys: "ctrl+shift+t",
    });
    expect(r1.ok).toBe(true);

    const r2 = await executor.execute({
      kind: "key",
      keys: "super+f",
    });
    expect(r2.ok).toBe(true);

    const r3 = await executor.execute({
      kind: "key",
      keys: "Return",
    });
    expect(r3.ok).toBe(true);

    const r4 = await executor.execute({
      kind: "key",
      keys: ["ctrl+c", "alt+enter"],
    });
    expect(r4.ok).toBe(true);

    expect(calls).toEqual([
      ["wtype", "-M", "ctrl", "-M", "shift", "-k", "t", "-m", "shift", "-m", "ctrl"],
      ["wtype", "-M", "logo", "-k", "f", "-m", "logo"],
      ["wtype", "-k", "Return"],
      ["wtype", "-M", "ctrl", "-k", "c", "-m", "ctrl", "-M", "alt", "-k", "Return", "-m", "alt"],
    ]);
  });

  test("dispatches shell actions via sh -lc and reports command failure cleanly", async () => {
    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[2]?.includes("bad-cmd")) {
        return { exitCode: 127, stdout: "", stderr: "sh: 1: bad-cmd: not found\n" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    });
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });

    const okRes = await executor.execute({
      kind: "shell",
      command: "omarchy-cmd-screenshot",
    });
    expect(okRes.ok).toBe(true);
    expect(calls[0]).toEqual(["sh", "-lc", "omarchy-cmd-screenshot"]);

    const failRes = await executor.execute({
      kind: "shell",
      command: "bad-cmd",
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.code).toBe("error");
    expect(failRes.message).toContain("bad-cmd: not found");
  });

  test("dispatches workspace.focus and workspace.moveActive via hyprctl", async () => {
    const { calls, runCommand } = createFakeRunner();
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });

    const focusRes = await executor.execute({
      kind: "workspace.focus",
      workspace: 3,
    });
    const moveRes = await executor.execute({
      kind: "workspace.moveActive",
      workspace: 5,
    });

    expect(focusRes.ok).toBe(true);
    expect(moveRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "dispatch", "workspace", "3"],
      ["hyprctl", "dispatch", "movetoworkspace", "5"],
    ]);
  });

  test("executes macro steps in order with delays via injected sleep", async () => {
    const timeline: string[] = [];
    const { runCommand } = createFakeRunner((cmd) => {
      timeline.push(`cmd:${cmd.join(" ")}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const sleep = async (ms: number) => {
      timeline.push(`sleep:${ms}`);
    };

    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
      sleep,
    });

    const res = await executor.execute({
      kind: "macro",
      steps: [
        { kind: "workspace.focus", workspace: 2, delay: 100 },
        { kind: "hyprctl", args: ["dispatch", "focuswindow", "class:Alacritty"], delay: 0 },
        { kind: "key", keys: "Return" },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.code).toBe("ok");
    expect(timeline).toEqual([
      "cmd:hyprctl dispatch workspace 2",
      "sleep:100",
      "cmd:hyprctl dispatch focuswindow class:Alacritty",
      "cmd:wtype -k Return",
    ]);
  });

  test("stops macro on first error by default and continues when continueOnError is true", async () => {
    const timeline: string[] = [];
    const { runCommand } = createFakeRunner((cmd) => {
      timeline.push(`cmd:${cmd.join(" ")}`);
      if (cmd.includes("fail-step")) {
        return { exitCode: 1, stdout: "", stderr: "boom" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const sleep = async (ms: number) => {
      timeline.push(`sleep:${ms}`);
    };

    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
      sleep,
    });

    // Default (continueOnError: false): stops at failing step and does not run later steps or delay
    const stoppedRes = await executor.execute({
      kind: "macro",
      continueOnError: false,
      steps: [
        { kind: "shell", command: "step-1" },
        { kind: "shell", command: "fail-step", delay: 50 },
        { kind: "shell", command: "step-3" },
      ],
    });

    expect(stoppedRes.ok).toBe(false);
    expect(stoppedRes.code).toBe("error");
    expect(stoppedRes.message).toContain("step 2/3");
    expect(timeline).toEqual([
      "cmd:sh -lc step-1",
      "cmd:sh -lc fail-step",
    ]);

    timeline.length = 0;

    // continueOnError: true: runs all steps including after failure
    const continuedRes = await executor.execute({
      kind: "macro",
      continueOnError: true,
      steps: [
        { kind: "shell", command: "step-1" },
        { kind: "shell", command: "fail-step", delay: 50 },
        { kind: "shell", command: "step-3" },
      ],
    });

    expect(continuedRes.ok).toBe(false);
    expect(continuedRes.code).toBe("error");
    expect(continuedRes.message).toContain("1");
    expect(timeline).toEqual([
      "cmd:sh -lc step-1",
      "cmd:sh -lc fail-step",
      "sleep:50",
      "cmd:sh -lc step-3",
    ]);
  });

  test("refuses all desktop actions and returns locked result when hyprlock is active", async () => {
    const { calls, runCommand } = createFakeRunner();
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => true,
    });

    const guard = await executor.guardLocked();
    expect(guard).toEqual({
      ok: false,
      code: "locked",
      message: "Host session is locked (hyprlock active)",
    });

    const res = await executor.execute({
      kind: "workspace.focus",
      workspace: 1,
    });
    expect(res).toMatchObject({
      ok: false,
      code: "locked",
      message: "Host session is locked (hyprlock active)",
    });
    expect(res.timing?.lockMs).toBeGreaterThanOrEqual(0);

    const macroRes = await executor.execute({
      kind: "macro",
      steps: [{ kind: "shell", command: "echo hi" }],
    });
    expect(macroRes.ok).toBe(false);
    expect(macroRes.code).toBe("locked");
    expect(calls).toEqual([]);
  });

  test("createHyprlockProbe checks pgrep -x hyprlock and SessionLockMonitor notifies only on transitions", async () => {
    let hyprlockRunning = false;
    const { calls, runCommand } = createFakeRunner(() => ({
      exitCode: hyprlockRunning ? 0 : 1,
      stdout: hyprlockRunning ? "1234\n" : "",
      stderr: "",
    }));

    const probe = createHyprlockProbe(runCommand);
    expect(await probe()).toBe(false);
    expect(calls[0]).toEqual(["pgrep", "-x", "hyprlock"]);

    const transitions: boolean[] = [];
    const monitor = new SessionLockMonitor({ isLocked: probe, intervalMs: 60_000 });
    monitor.start((locked) => transitions.push(locked));

    // Initial check: false (no transition from initial false)
    await monitor.checkNow();
    expect(transitions).toEqual([]);

    // Lock activates
    hyprlockRunning = true;
    await monitor.checkNow();
    await monitor.checkNow(); // duplicate poll should not emit again
    expect(transitions).toEqual([true]);

    // Lock clears
    hyprlockRunning = false;
    await monitor.checkNow();
    expect(transitions).toEqual([true, false]);

    monitor.stop();
  });

  test("restricts executeCoreAction strictly to workspace.focus and workspace.moveActive", async () => {
    const { calls, runCommand } = createFakeRunner();
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });

    const okFocus = await executor.executeCoreAction("workspace.focus", {
      workspace: 2,
    });
    expect(okFocus.ok).toBe(true);

    const okMove = await executor.executeCoreAction("workspace.moveActive", {
      workspace: 3,
    });
    expect(okMove.ok).toBe(true);

    const rejectedCases: Array<[string, unknown]> = [
      ["shell", { command: "echo pwned" }],
      ["hyprctl", { args: ["dispatch", "exec", "alacritty"] }],
      ["key", { keys: "ctrl+c" }],
      ["macro", { steps: [{ kind: "shell", command: "echo hi" }] }],
      ["desktop", { kind: "shell", command: "echo hi" }],
      ["execute", { kind: "hyprctl", args: ["dispatch", "workspace", "1"] }],
    ];

    for (const [action, payload] of rejectedCases) {
      const res = await executor.executeCoreAction(action, payload);
      expect(res.ok).toBe(false);
      expect(res.code).toBe("invalid_action");
    }

    expect(calls).toEqual([
      ["hyprctl", "dispatch", "workspace", "2"],
      ["hyprctl", "dispatch", "movetoworkspace", "3"],
    ]);
  });

  test("re-checks hyprlock before each macro step and aborts mid-macro with code: locked", async () => {
    let locked = false;
    const { calls, runCommand } = createFakeRunner();
    const sleep = async () => {
      // Simulate host locking during inter-step delay
      locked = true;
    };

    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
      sleep,
    });

    // Even with continueOnError: true, locking mid-macro must immediately abort
    const res = await executor.execute({
      kind: "macro",
      continueOnError: true,
      steps: [
        { kind: "workspace.focus", workspace: 2, delay: 50 },
        { kind: "shell", command: "should-not-run" },
        { kind: "key", keys: "Return" },
      ],
    });

    expect(res).toMatchObject({
      ok: false,
      code: "locked",
      message: "Host session is locked (hyprlock active)",
    });
    expect(res.timing?.lockMs).toBeGreaterThanOrEqual(0);
    expect(calls).toEqual([["hyprctl", "dispatch", "workspace", "2"]]);
  });

  test("createFastHyprlockProbe scans numeric PID dirs in /proc and tolerates missing comm/procDir", async () => {
    const fakeProc = mkdtempSync(join(tmpdir(), "omaslate-proc-"));
    try {
      // Non-numeric entries and other processes
      writeFileSync(join(fakeProc, "cpuinfo"), "processor: 0\n", "utf8");
      mkdirSync(join(fakeProc, "self"));
      mkdirSync(join(fakeProc, "101"));
      writeFileSync(join(fakeProc, "101", "comm"), "systemd\n", "utf8");
      mkdirSync(join(fakeProc, "202"));
      writeFileSync(join(fakeProc, "202", "comm"), "hyprlock-helper\n", "utf8");
      // Numeric dir without comm (simulating exited PID ENOENT race)
      mkdirSync(join(fakeProc, "303"));

      const probe = createFastHyprlockProbe(fakeProc);
      expect(await probe()).toBe(false);

      // Exact hyprlock comm matches
      mkdirSync(join(fakeProc, "404"));
      writeFileSync(join(fakeProc, "404", "comm"), "hyprlock\n", "utf8");
      expect(await probe()).toBe(true);

      // Removing hyprlock returns false again
      rmSync(join(fakeProc, "404"), { recursive: true, force: true });
      expect(await probe()).toBe(false);

      // Non-existent procDir degrades cleanly to false
      const missingProbe = createFastHyprlockProbe(join(fakeProc, "does-not-exist"));
      expect(await missingProbe()).toBe(false);
    } finally {
      rmSync(fakeProc, { recursive: true, force: true });
    }
  });

  test("createHyprlockProbe passes ignoreOutput: true and SessionLockMonitor.setActive pauses & immediately re-probes on wake", async () => {
    const { calls, optionsByCall, runCommand } = createFakeRunner(() => ({
      exitCode: 1,
      stdout: "",
      stderr: "",
    }));
    const cmdProbe = createHyprlockProbe(runCommand);
    expect(await cmdProbe()).toBe(false);
    expect(calls[0]).toEqual(["pgrep", "-x", "hyprlock"]);
    expect(optionsByCall[0]).toEqual({ ignoreOutput: true });

    let probeCalls = 0;
    let locked = false;
    const transitions: boolean[] = [];
    const intervals = new Map<number, () => void>();
    let nextId = 1;
    let clearCount = 0;

    const flush = async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    };

    const tick = async () => {
      for (const fn of [...intervals.values()]) {
        fn();
      }
      await flush();
    };

    const monitor = new SessionLockMonitor({
      isLocked: async () => {
        probeCalls += 1;
        return locked;
      },
      intervalMs: 25,
      setIntervalFn: (fn) => {
        const id = nextId++;
        intervals.set(id, fn);
        return id as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: (id) => {
        clearCount += 1;
        intervals.delete(id as unknown as number);
      },
    });

    monitor.start((next) => transitions.push(next));
    await flush();
    expect(probeCalls).toBe(1);
    expect(intervals.size).toBe(1);

    await tick();
    expect(probeCalls).toBe(2);

    monitor.setActive(false);
    expect(clearCount).toBe(1);
    expect(intervals.size).toBe(0);
    const pausedCount = probeCalls;
    await tick();
    expect(probeCalls).toBe(pausedCount);

    // Lock activates while suspended; waking immediately re-probes and notifies
    locked = true;
    monitor.setActive(true);
    await flush();
    expect(intervals.size).toBe(1);
    expect(probeCalls).toBe(pausedCount + 1);
    expect(transitions).toEqual([true]);

    monitor.stop();
    expect(intervals.size).toBe(0);
  });

  test("guardLocked({ fresh: true }), execute({ freshLockCheck: true }), and macro steps > 0 bypass FastLockProbe TTL cache", async () => {
    const fakeProc = mkdtempSync(join(tmpdir(), "omaslate-proc-fresh-"));
    try {
      let nowMs = 1_000;
      const probe = createFastHyprlockProbe({
        procDir: fakeProc,
        cacheTtlMs: 150,
        now: () => nowMs,
      });
      const { calls, runCommand } = createFakeRunner(() => ({
        exitCode: 0,
        stdout: "ok",
        stderr: "",
      }));
      const executor = new ActionExecutor({
        runCommand,
        hyprlandIpc: null,
        isLocked: probe,
        sleep: async () => {
          // Simulate hyprlock starting during a 30ms delay inside the 150ms TTL window
          nowMs += 30;
          mkdirSync(join(fakeProc, "777"), { recursive: true });
          writeFileSync(join(fakeProc, "777", "comm"), "hyprlock\n", "utf8");
        },
      });

      // Prime the 150ms cache as unlocked
      expect(await executor.guardLocked()).toBeNull();

      // hyprlock appears 30ms later (well within 150ms TTL)
      nowMs += 30;
      mkdirSync(join(fakeProc, "555"), { recursive: true });
      writeFileSync(join(fakeProc, "555", "comm"), "hyprlock\n", "utf8");

      // Cached check still sees false, whereas fresh check invalidates and detects lock
      expect(await executor.guardLocked()).toBeNull();
      const freshGuard = await executor.guardLocked({ fresh: true });
      expect(freshGuard?.code).toBe("locked");

      // Clear lock, re-prime cache, then lock again and verify execute({ freshLockCheck: true })
      rmSync(join(fakeProc, "555"), { recursive: true, force: true });
      nowMs += 200;
      expect(await executor.guardLocked()).toBeNull();

      nowMs += 20;
      mkdirSync(join(fakeProc, "666"), { recursive: true });
      writeFileSync(join(fakeProc, "666", "comm"), "hyprlock\n", "utf8");
      const freshExec = await executor.execute(
        { kind: "hyprctl", args: ["dispatch", "sendshortcut", ", Return, "] },
        { freshLockCheck: true },
      );
      expect(freshExec.ok).toBe(false);
      expect(freshExec.code).toBe("locked");
      expect(calls).toHaveLength(0);

      // Clear lock and verify macro step 2 detects lock engaged during step 1's delayMs
      rmSync(join(fakeProc, "666"), { recursive: true, force: true });
      nowMs += 200;
      const macroRes = await executor.execute({
        kind: "macro",
        steps: [
          { kind: "hyprctl", args: ["dispatch", "workspace", "1"], delay: 30 },
          { kind: "hyprctl", args: ["dispatch", "workspace", "2"] },
        ],
      });
      expect(macroRes.ok).toBe(false);
      expect(macroRes.code).toBe("locked");
      expect(calls).toEqual([["hyprctl", "dispatch", "workspace", "1"]]);
    } finally {
      rmSync(fakeProc, { recursive: true, force: true });
    }
  });

  test("executeCoreAction enforces strict Hyprland workspace allowlist and rejects flag/control injection", async () => {
    const { calls, runCommand } = createFakeRunner(() => ({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
    }));
    const executor = new ActionExecutor({
      runCommand,
      hyprlandIpc: null,
      isLocked: async () => false,
    });

    // Valid targets succeed
    for (const valid of [1, "2", "special:term", "name:dev_1", "e+1", "previous", "empty"]) {
      const res = await executor.executeCoreAction("workspace.focus", { workspace: valid });
      expect(res.ok).toBe(true);
    }

    calls.length = 0;
    // Unsafe flags, whitespace, semicolons, newlines, and out-of-range values are rejected
    for (const bad of [
      "--batch",
      "-i",
      "1; dispatch exec evil",
      "1\n2",
      "special:bad space",
      "special:",
      "0",
      -1,
      100_000,
    ]) {
      const res = await executor.executeCoreAction("workspace.focus", { workspace: bad });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("invalid_action");
    }
    expect(calls).toHaveLength(0);
  });
});
