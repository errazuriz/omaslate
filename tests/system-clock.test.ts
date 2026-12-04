import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch } from "../src/board/use-board-state.ts";
import { queryHyprlandSocket1 } from "../src/bridge/hyprland-state.ts";
import { createSystemClockProvider } from "../src/bridge/widgets/system-clock.ts";
import {
  DEFAULT_DARK_THEME,
  DEFAULT_HYPRLAND_STATE,
  type BoardState,
  type SystemClockState,
} from "../src/shared/types.ts";

describe("SystemClockProvider", () => {
  test("setActive(false) pauses timer emissions and setActive(true) emits immediately and resumes", () => {
    let nowMs = Date.parse("2026-12-03T18:00:00.000Z");
    const intervals = new Map<number, () => void>();
    let nextId = 1;
    let clearCount = 0;

    const provider = createSystemClockProvider({
      now: () => nowMs,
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
    const emitted: SystemClockState[] = [];

    const tick = () => {
      for (const fn of [...intervals.values()]) {
        fn();
      }
    };

    provider.start((state) => emitted.push(state), {
      id: "system-clock",
      options: { intervalMs: 500 },
    });
    expect(intervals.size).toBe(1);

    // Pause clears the interval so no timer ticks remain scheduled
    provider.setActive(false);
    expect(clearCount).toBe(1);
    expect(intervals.size).toBe(0);
    nowMs += 2000;
    tick();
    expect(emitted).toHaveLength(0);

    // Waking emits immediately and re-registers the interval
    provider.setActive(true);
    expect(intervals.size).toBe(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.timestamp).toBe("2026-12-03T18:00:02Z");

    // Subsequent tick while active emits updated timestamp
    nowMs += 1000;
    tick();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.timestamp).toBe("2026-12-03T18:00:03Z");

    // Pause again and verify no more scheduled emissions occur
    provider.setActive(false);
    expect(intervals.size).toBe(0);
    nowMs += 5000;
    tick();
    expect(emitted).toHaveLength(2);

    provider.stop();
  });
});

describe("Hyprland socket1 IPC helper", () => {
  test("reads JSON response directly over a Unix domain socket and returns null on missing socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omaslate-hypr-sock-"));
    const sockPath = join(dir, ".socket.sock");

    const receivedCommands: string[] = [];
    const listener = Bun.listen({
      unix: sockPath,
      socket: {
        data(socket, data) {
          const cmd = Buffer.from(data).toString("utf8");
          receivedCommands.push(cmd);
          if (cmd === "j/workspaces") {
            socket.write(JSON.stringify([{ id: 1, name: "1", windows: 2 }]));
          } else {
            socket.write("{}");
          }
          socket.end();
        },
      },
    });

    try {
      const response = await queryHyprlandSocket1(sockPath, "j/workspaces", 2000);
      expect(receivedCommands).toEqual(["j/workspaces"]);
      expect(response).toBe(JSON.stringify([{ id: 1, name: "1", windows: 2 }]));

      const missing = await queryHyprlandSocket1(
        join(dir, "missing.sock"),
        "j/workspaces",
        500,
      );
      expect(missing).toBeNull();
    } finally {
      listener.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("use-board-state applyPatch", () => {
  test("preserves exact prev.widgets reference when patch has no widget updates or removals", () => {
    const prev: BoardState = {
      config: { face: "airport", grid: { columns: 2 }, widgets: [] },
      configError: null,
      locked: false,
      theme: DEFAULT_DARK_THEME,
      hyprland: DEFAULT_HYPRLAND_STATE,
      widgets: { "system-clock": { timestamp: "2026-12-03T18:00:00Z" } },
      serverTime: "2026-12-03T18:00:00Z",
    };

    const afterLock = applyPatch(prev, { locked: true });
    expect(afterLock.locked).toBe(true);
    expect(afterLock.widgets).toBe(prev.widgets);

    const afterEmptyWidgets = applyPatch(prev, {
      widgets: {},
      removedWidgets: [],
    });
    expect(afterEmptyWidgets.widgets).toBe(prev.widgets);

    const afterWidgetUpdate = applyPatch(prev, {
      widgets: { "media-audio": { available: true } },
    });
    expect(afterWidgetUpdate.widgets).not.toBe(prev.widgets);
    expect(afterWidgetUpdate.widgets["system-clock"]).toBe(
      prev.widgets["system-clock"],
    );
    expect(afterWidgetUpdate.widgets["media-audio"]).toEqual({
      available: true,
    });
  });
});
