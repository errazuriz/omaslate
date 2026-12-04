import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  type CommandResult,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import {
  DeckConfigModule,
  validateDeckConfig,
} from "../src/bridge/deck-config.ts";
import { createMacropadProvider } from "../src/bridge/widgets/macropad.ts";
import type { MacropadState } from "../src/shared/types.ts";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Stateful Macropad button probes & states", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-macropad-"));
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("DeckConfig validates shell/file probes and state style maps cleanly", () => {
    const valid = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [{ id: "macropad" }],
      macropad: {
        columns: 3,
        buttons: [
          {
            id: "mode",
            label: "Mode",
            icon: "monitor",
            action: { kind: "shell", command: "toggle-mode" },
            probe: { kind: "shell", command: "get-mode", intervalMs: 5000 },
            states: {
              local: {
                label: "4K Local",
                badge: "LOCAL",
                icon: "monitor",
                color: "#22c55e",
                active: false,
              },
              remote: {
                label: "Remote",
                badge: "REMOTE",
                icon: "globe",
                color: "#a78bfa",
                active: true,
              },
            },
          },
          {
            id: "dnd",
            label: "DND",
            icon: "bell",
            action: { kind: "shell", command: "toggle-dnd" },
            probe: { kind: "file", path: "~/.local/state/dnd.flag", intervalMs: 2000 },
            states: {
              on: { badge: "ON", icon: "bell-off", active: true },
              off: { badge: "OFF", icon: "bell", active: false },
            },
          },
        ],
      },
    });
    expect(valid.ok).toBe(true);

    // Invalid probe kind, intervalMs, and state badge length rejected
    const invalid = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [{ id: "macropad" }],
      macropad: {
        columns: 3,
        buttons: [
          {
            id: "bad",
            label: "Bad",
            action: { kind: "shell", command: "true" },
            probe: { kind: "http", command: "x", intervalMs: 100 },
            states: {
              on: { badge: "WAY_TOO_LONG_BADGE", active: "yes" },
            },
          },
        ],
      },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.details.some((d) => d.includes("probe.kind"))).toBe(true);
      expect(invalid.details.some((d) => d.includes("probe.intervalMs"))).toBe(
        true,
      );
      expect(invalid.details.some((d) => d.includes("states.on.badge"))).toBe(
        true,
      );
      expect(invalid.details.some((d) => d.includes("states.on.active"))).toBe(
        true,
      );
    }
  });

  test("MacropadProvider runs shell & file probes, pauses on setActive(false), skips polling while press is in-flight, and re-probes immediately after press", async () => {
    const flagPath = join(tempDir, "dnd.flag");
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: macropad
macropad:
  columns: 2
  buttons:
    - id: display
      label: Display
      icon: monitor
      action:
        kind: shell
        command: "toggle-display"
      probe:
        kind: shell
        command: "query-display"
        intervalMs: 5000
      states:
        local:
          label: "4K Local"
          badge: "LOCAL"
          icon: monitor
          color: "#22c55e"
          active: false
        remote:
          label: "Remote"
          badge: "REMOTE"
          icon: globe
          color: "#a78bfa"
          active: true
    - id: dnd
      label: DND
      icon: bell
      action:
        kind: shell
        command: "toggle-dnd"
      probe:
        kind: file
        path: "${flagPath}"
        intervalMs: 5000
      states:
        "on":
          badge: "ON"
          icon: bell-off
          active: true
        "off":
          badge: "OFF"
          icon: bell
          active: false
`,
      "utf8",
    );

    let mode = "local";
    let queryCalls = 0;
    let holdToggle: (() => void) | null = null;
    const intervals = new Map<number, () => void>();
    let nextTimerId = 1;

    const runCommand: RunCommand = async (cmd): Promise<CommandResult> => {
      if (cmd[2] === "query-display") {
        queryCalls += 1;
        return { exitCode: 0, stdout: `${mode}\n`, stderr: "" };
      }
      if (cmd[2] === "toggle-display") {
        await new Promise<void>((resolve) => {
          holdToggle = () => {
            mode = mode === "local" ? "remote" : "local";
            resolve();
          };
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[2] === "toggle-dnd") {
        writeFileSync(flagPath, "1", "utf8");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const deckConfig = new DeckConfigModule({ configPath });
    const executor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const emitted: MacropadState[] = [];
    const provider = createMacropadProvider(deckConfig, executor, {
      runCommand,
      setIntervalFn: (fn) => {
        const id = nextTimerId++;
        intervals.set(id, fn);
        return id as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: (id) => {
        intervals.delete(id as unknown as number);
      },
    });

    provider.start((s) => emitted.push(s), { id: "macropad" });
    await flushMicrotasks();

    // 1. Initial probes populate both shell ("local") and file ("off") button views
    expect(intervals.size).toBe(2);
    expect(provider.snapshot().buttons[0]).toEqual({
      id: "display",
      label: "4K Local",
      badge: "LOCAL",
      icon: "monitor",
      color: "#22c55e",
      active: false,
    });
    expect(provider.snapshot().buttons[1]).toEqual({
      id: "dnd",
      label: "DND",
      badge: "OFF",
      icon: "bell",
      active: false,
    });

    // 2. While toggle-display press is in-flight, periodic poll skips display button (no lock contention)
    const pressPromise = provider.execute("press", { buttonId: "display" });
    await flushMicrotasks();
    const callsDuringPressBeforeTick = queryCalls;
    for (const fn of intervals.values()) fn();
    await flushMicrotasks();
    expect(queryCalls).toBe(callsDuringPressBeforeTick);

    // 3. Completing toggle-display triggers immediate post-press re-probe and flips button to Remote
    (holdToggle as (() => void) | null)?.();
    const pressRes = await pressPromise;
    await flushMicrotasks();
    expect(pressRes.ok).toBe(true);
    expect(provider.snapshot().buttons[0]).toEqual({
      id: "display",
      label: "Remote",
      badge: "REMOTE",
      icon: "globe",
      color: "#a78bfa",
      active: true,
    });

    // 4. File probe updates immediately after press and after external removal on next poll
    await provider.execute("press", { buttonId: "dnd" });
    await flushMicrotasks();
    expect(provider.snapshot().buttons[1]?.badge).toBe("ON");
    expect(provider.snapshot().buttons[1]?.active).toBe(true);

    unlinkSync(flagPath);
    for (const fn of intervals.values()) fn();
    await flushMicrotasks();
    expect(provider.snapshot().buttons[1]?.badge).toBe("OFF");
    expect(provider.snapshot().buttons[1]?.active).toBe(false);

    // 5. setActive(false) clears all probe timers (0 idle CPU); setActive(true) re-arms and re-probes
    provider.setActive(false);
    expect(intervals.size).toBe(0);

    mode = "local";
    provider.setActive(true);
    await flushMicrotasks();
    expect(intervals.size).toBe(2);
    expect(provider.snapshot().buttons[0]?.label).toBe("4K Local");
    expect(provider.snapshot().buttons[0]?.badge).toBe("LOCAL");

    provider.stop();
    expect(intervals.size).toBe(0);
  });
});
