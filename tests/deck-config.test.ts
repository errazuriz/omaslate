import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DeckConfigModule,
  validateDeckConfig,
  validateSystemClockOptions,
  type DeckConfigSnapshot,
} from "../src/bridge/deck-config.ts";
import { redactHomePath } from "../src/bridge/path-redact.ts";

const REPO_SEED_PATH = resolve(import.meta.dir, "../config.example.yaml");

describe("DeckConfigModule", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-config-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("auto-seeds from bundled preset when config file is missing", () => {
    const configPath = join(tempDir, "nested", "omaslate", "config.yaml");
    expect(existsSync(configPath)).toBe(false);

    const mod = new DeckConfigModule({
      configPath,
      seedPath: REPO_SEED_PATH,
    });

    const snap = mod.snapshot();

    expect(existsSync(configPath)).toBe(true);
    expect(readFileSync(configPath, "utf8")).toBe(readFileSync(REPO_SEED_PATH, "utf8"));
    expect(snap.error).toBeNull();
    expect(snap.config.face).toBe("airport");
    expect(snap.config.grid.columns).toBe(12);
    expect(snap.config.widgets.map((w) => w.id)).toEqual([
      "t3-live",
      "system-clock",
      "media-audio",
      "macropad",
    ]);
    expect(snap.config.macropad?.buttons.length).toBeGreaterThan(0);
  });

  test("loads a valid custom Deck Config YAML", () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: omarchy
grid:
  columns: 4
  rows: 2
  gap: 8
widgets:
  - id: system-clock
    title: Clock
    enabled: true
    placement:
      col: 1
      row: 1
      colSpan: 2
      rowSpan: 1
    options:
      intervalMs: 1000
macropad:
  columns: 2
  buttons:
    - id: term
      label: Term
      action:
        kind: key
        keys: ["super", "return"]
`,
      "utf8",
    );

    const mod = new DeckConfigModule({ configPath, seedPath: REPO_SEED_PATH });
    const snap = mod.snapshot();

    expect(snap.error).toBeNull();
    expect(snap.config.face).toBe("omarchy");
    expect(snap.config.grid).toEqual({ columns: 4, rows: 2, gap: 8 });
    expect(snap.config.widgets).toHaveLength(1);
    expect(snap.config.widgets[0]?.id).toBe("system-clock");
    expect(snap.config.widgets[0]?.placement).toEqual({
      col: 1,
      row: 1,
      colSpan: 2,
      rowSpan: 1,
    });
    expect(snap.config.macropad?.buttons[0]?.action).toEqual({
      kind: "key",
      keys: ["super", "return"],
    });
  });

  test("retains last valid config and populates structured error on invalid YAML or schema reload, then clears error on valid reload", () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
  gap: 12
widgets:
  - id: system-clock
    title: Initial Clock
`,
      "utf8",
    );

    const mod = new DeckConfigModule({ configPath, seedPath: REPO_SEED_PATH });
    const events: DeckConfigSnapshot[] = [];
    mod.start((snap) => events.push(snap));

    try {
      expect(mod.snapshot().error).toBeNull();
      expect(mod.snapshot().config.widgets[0]?.title).toBe("Initial Clock");

      // 1. Corrupt YAML syntax
      writeFileSync(configPath, "face: [unterminated\nwidgets: :", "utf8");
      const syntaxSnap = mod.reload();

      expect(syntaxSnap.config.face).toBe("airport");
      expect(syntaxSnap.config.widgets[0]?.title).toBe("Initial Clock");
      expect(syntaxSnap.error).not.toBeNull();
      expect(syntaxSnap.error?.path).toBe(configPath);
      expect(syntaxSnap.error?.message.toLowerCase()).toContain("yaml");

      // 2. Valid YAML but invalid schema (unknown face + duplicate widget + unknown top-level key)
      writeFileSync(
        configPath,
        `
face: neon-invalid
bogusKey: true
grid:
  columns: 2
widgets:
  - id: system-clock
  - id: system-clock
`,
        "utf8",
      );
      const schemaSnap = mod.reload();

      expect(schemaSnap.config.face).toBe("airport");
      expect(schemaSnap.config.widgets[0]?.title).toBe("Initial Clock");
      expect(schemaSnap.error).not.toBeNull();
      expect(schemaSnap.error?.details?.length).toBeGreaterThanOrEqual(2);

      // 3. Recover with valid edit
      writeFileSync(
        configPath,
        `
face: omarchy
grid:
  columns: 3
  gap: 16
widgets:
  - id: system-clock
    title: Recovered Clock
`,
        "utf8",
      );
      const recoveredSnap = mod.reload();

      expect(recoveredSnap.error).toBeNull();
      expect(recoveredSnap.config.face).toBe("omarchy");
      expect(recoveredSnap.config.grid.columns).toBe(3);
      expect(recoveredSnap.config.widgets[0]?.title).toBe("Recovered Clock");
      expect(events.length).toBeGreaterThanOrEqual(3);
      expect(events[events.length - 1]?.error).toBeNull();
    } finally {
      mod.stop();
    }
  });

  test("enforces macro step count (<= 32) and delay (<= 30_000) caps", () => {
    const validSteps = Array.from({ length: 32 }, (_, i) => ({
      kind: "workspace.focus",
      workspace: (i % 5) + 1,
      delay: 30_000,
    }));
    const validResult = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [],
      macropad: {
        buttons: [
          {
            id: "max-ok",
            label: "Max OK",
            action: { kind: "macro", steps: validSteps },
          },
        ],
      },
    });
    expect(validResult.ok).toBe(true);

    const tooManySteps = Array.from({ length: 33 }, () => ({
      kind: "workspace.focus",
      workspace: 1,
    }));
    const overSteps = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [],
      macropad: {
        buttons: [
          {
            id: "too-many",
            label: "Too Many",
            action: { kind: "macro", steps: tooManySteps },
          },
        ],
      },
    });
    expect(overSteps.ok).toBe(false);

    const overDelay = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [],
      macropad: {
        buttons: [
          {
            id: "too-slow",
            label: "Too Slow",
            action: {
              kind: "macro",
              steps: [{ kind: "workspace.focus", workspace: 1, delay: 30_001 }],
            },
          },
        ],
      },
    });
    expect(overDelay.ok).toBe(false);
  });

  test("rejects cyclic YAML widget options and overly deep nesting while retaining last valid config", () => {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: system-clock
    title: Safe Clock
`,
      "utf8",
    );

    const mod = new DeckConfigModule({ configPath, seedPath: REPO_SEED_PATH });
    expect(mod.snapshot().error).toBeNull();

    // Reload with recursive YAML anchor/alias inside widget options
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: system-clock
    options: &loop
      self: *loop
`,
      "utf8",
    );

    const cyclicSnap = mod.reload();
    expect(cyclicSnap.error).not.toBeNull();
    expect(cyclicSnap.config.widgets[0]?.title).toBe("Safe Clock");
    expect(
      cyclicSnap.error?.details?.some((d) =>
        d.toLowerCase().includes("circular"),
      ),
    ).toBe(true);
    // Snapshot must remain cleanly JSON-serializable
    expect(() => JSON.stringify(cyclicSnap)).not.toThrow();

    // Overly deep nesting (> 16) is also rejected
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 18; i++) {
      deep = { nested: deep };
    }
    const deepRes = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [{ id: "system-clock", options: deep }],
    });
    expect(deepRes.ok).toBe(false);
    if (!deepRes.ok) {
      expect(deepRes.details.some((d) => d.includes("depth"))).toBe(true);
    }

    // Non-cyclic shared YAML anchor (DAG) remains valid
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: system-clock
    title: DAG Clock
    options:
      a: &shared
        flag: true
      b: *shared
`,
      "utf8",
    );
    const dagSnap = mod.reload();
    expect(dagSnap.error).toBeNull();
    expect(dagSnap.config.widgets[0]?.title).toBe("DAG Clock");
  });

  test("validates system-clock options.timeZone and options.locale", () => {
    const valid = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        {
          id: "system-clock",
          options: { timeZone: "UTC", locale: "en-US" },
        },
      ],
    });
    expect(valid.ok).toBe(true);

    const invalidTz = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        {
          id: "system-clock",
          options: { timeZone: "Mars/Olympus_Mons" },
        },
      ],
    });
    expect(invalidTz.ok).toBe(false);
    if (!invalidTz.ok) {
      expect(invalidTz.details.some((d) => d.includes("timeZone"))).toBe(true);
    }

    const invalidLocale = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        {
          id: "system-clock",
          options: { locale: "not_a_valid_locale_!!!" },
        },
      ],
    });
    expect(invalidLocale.ok).toBe(false);
    if (!invalidLocale.ok) {
      expect(invalidLocale.details.some((d) => d.includes("locale"))).toBe(
        true,
      );
    }
  });

  test("redacts homedir prefix to ~ in client-visible DeckConfig errors without touching real HOME", () => {
    const fakeHome = join(tempDir, "fake-home");
    const configPath = join(fakeHome, ".config", "omaslate", "config.yaml");
    const mod = new DeckConfigModule({
      configPath,
      seedPath: REPO_SEED_PATH,
      homeDir: fakeHome,
    });
    writeFileSync(configPath, "face: [broken\nwidgets: :", "utf8");
    const snap = mod.reload();
    expect(snap.error).not.toBeNull();
    expect(snap.error?.path).toBe("~/.config/omaslate/config.yaml");
    expect(snap.error?.path).not.toContain(fakeHome);
    expect(snap.error?.message).not.toContain(fakeHome);

    // Direct redactHomePath edge cases: exact match, embedded quotes, and non-matching sibling prefix
    expect(redactHomePath("/home/alice", "/home/alice")).toBe("~");
    expect(
      redactHomePath(
        "open '/home/alice/.config/omaslate/config.yaml' failed",
        "/home/alice",
      ),
    ).toBe("open '~/.config/omaslate/config.yaml' failed");
    expect(redactHomePath("/home/alice2/secret.yaml", "/home/alice")).toBe(
      "/home/alice2/secret.yaml",
    );
  });

  test("validates optional widget.type, grid.rowWeights, and grid.colWeights", () => {
    const valid = validateDeckConfig({
      face: "airport",
      grid: {
        columns: 2,
        rows: 3,
        gap: 12,
        rowWeights: [0.75, 1.5, 1],
        colWeights: [1.2, 0.8],
      },
      widgets: [
        {
          id: "clock-local",
          type: "system-clock",
          title: "Local",
          options: { timeZone: "UTC", locale: "en-US" },
        },
        {
          id: "clock-tokyo",
          type: "system-clock",
          title: "Tokyo",
          options: { timeZone: "Asia/Tokyo", locale: "en-GB" },
        },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.config.grid.rowWeights).toEqual([0.75, 1.5, 1]);
      expect(valid.config.grid.colWeights).toEqual([1.2, 0.8]);
      expect(valid.config.widgets[0]?.type).toBe("system-clock");
      expect(valid.config.widgets[1]?.type).toBe("system-clock");
    }

    // Invalid widget.type
    for (const badType of ["", "Bad_Type", "UPPER", "-leading-dash", 123]) {
      const res = validateDeckConfig({
        face: "airport",
        grid: { columns: 2 },
        widgets: [{ id: "clock-a", type: badType }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.details.some((d) => d.includes("widgets[0].type"))).toBe(true);
      }
    }

    // Invalid rowWeights / colWeights: empty, negative, zero, below min, above max, NaN, Infinity, > 24 items, non-array
    const invalidWeightCases: unknown[] = [
      [],
      [0],
      [-1],
      [0.05],
      [20.1],
      [Number.NaN],
      [Number.POSITIVE_INFINITY],
      ["1"],
      "1fr 2fr",
      Array.from({ length: 25 }, () => 1),
    ];
    for (const badWeights of invalidWeightCases) {
      const badRow = validateDeckConfig({
        face: "airport",
        grid: { columns: 2, rowWeights: badWeights },
        widgets: [],
      });
      expect(badRow.ok).toBe(false);
      if (!badRow.ok) {
        expect(badRow.details.some((d) => d.includes("grid.rowWeights"))).toBe(true);
      }

      const badCol = validateDeckConfig({
        face: "airport",
        grid: { columns: 2, colWeights: badWeights },
        widgets: [],
      });
      expect(badCol.ok).toBe(false);
      if (!badCol.ok) {
        expect(badCol.details.some((d) => d.includes("grid.colWeights"))).toBe(true);
      }
    }

    // Boundary values (0.1, 20, length 24) are valid
    const boundaryValid = validateDeckConfig({
      face: "airport",
      grid: {
        columns: 2,
        rowWeights: [0.1, 20],
        colWeights: Array.from({ length: 24 }, () => 1),
      },
      widgets: [],
    });
    expect(boundaryValid.ok).toBe(true);
  });

  test("invokes pluggable widgetOptionValidators keyed by resolveWidgetType(widget)", () => {
    // Built-in default validates multi-instance system-clock by widget.type
    const invalidMultiClock = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        {
          id: "clock-utc",
          type: "system-clock",
          options: { timeZone: "Invalid/Zone" },
        },
      ],
    });
    expect(invalidMultiClock.ok).toBe(false);
    if (!invalidMultiClock.ok) {
      expect(
        invalidMultiClock.details.some((d) =>
          d.includes("widgets[0].options.timeZone"),
        ),
      ).toBe(true);
    }

    // Exported validateSystemClockOptions works directly
    expect(
      validateSystemClockOptions({ timeZone: "UTC", locale: "en-US" }, "w.options"),
    ).toEqual([]);
    expect(
      validateSystemClockOptions({ timeZone: "Bad/Zone" }, "w.options").length,
    ).toBe(1);

    // Custom validator passed to validateDeckConfig & DeckConfigModule
    const customValidators = {
      "metric-tile": (options: Record<string, unknown>, path: string) => {
        if (typeof options.intervalSec !== "number" || options.intervalSec < 1) {
          return [`${path}.intervalSec must be >= 1`];
        }
        return [];
      },
    };

    const customBad = validateDeckConfig(
      {
        face: "airport",
        grid: { columns: 2 },
        widgets: [
          {
            id: "cpu-tile",
            type: "metric-tile",
            options: { intervalSec: 0 },
          },
        ],
      },
      customValidators,
    );
    expect(customBad.ok).toBe(false);
    if (!customBad.ok) {
      expect(customBad.details).toContain(
        "widgets[0].options.intervalSec must be >= 1",
      );
    }

    const configPath = join(tempDir, "custom-validator.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: cpu-tile
    type: metric-tile
    options:
      intervalSec: 0
`,
      "utf8",
    );
    const mod = new DeckConfigModule({
      configPath,
      seedPath: REPO_SEED_PATH,
      widgetOptionValidators: customValidators,
    });
    expect(mod.snapshot().error).not.toBeNull();
    expect(mod.snapshot().error?.details).toContain(
      "widgets[0].options.intervalSec must be >= 1",
    );
  });

  test("validates optional widget.surface ('grid' | 'drawer') and preserves omission backward-compatibility", () => {
    const valid = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        { id: "system-clock" },
        { id: "media-audio", surface: "drawer" },
        { id: "superwhisper", surface: "grid" },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.config.widgets[0]?.surface).toBeUndefined();
      expect(valid.config.widgets[1]?.surface).toBe("drawer");
      expect(valid.config.widgets[2]?.surface).toBe("grid");
    }

    for (const badSurface of ["", "modal", "sidebar", "GRID", 123, true, null]) {
      const res = validateDeckConfig({
        face: "airport",
        grid: { columns: 2 },
        widgets: [{ id: "media-audio", surface: badSurface }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.details.some((d) => d.includes("widgets[0].surface"))).toBe(
          true,
        );
      }
    }
  });

  test("validates optional macropad button badge and default config.example.yaml screenshot button", () => {
    const valid = validateDeckConfig({
      face: "airport",
      grid: { columns: 2 },
      widgets: [{ id: "macropad" }],
      macropad: {
        columns: 3,
        buttons: [
          {
            id: "screenshot",
            label: "Area Shot",
            badge: "  CLIP ",
            icon: "screenshot-region",
            color: "#38bdf8",
            action: {
              kind: "hyprctl",
              args: ["dispatch", "exec", "omarchy-capture-screenshot region copy"],
            },
          },
        ],
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.config.macropad?.buttons[0]?.badge).toBe("CLIP");
      expect(valid.config.macropad?.buttons[0]?.icon).toBe("screenshot-region");
    }

    for (const badBadge of ["", "   ", "TOO_LONG_BADGE_TEXT", 42, true, null]) {
      const res = validateDeckConfig({
        face: "airport",
        grid: { columns: 2 },
        widgets: [{ id: "macropad" }],
        macropad: {
          columns: 3,
          buttons: [
            {
              id: "screenshot",
              label: "Area Shot",
              badge: badBadge,
              action: { kind: "hyprctl", args: ["dispatch", "exec", "true"] },
            },
          ],
        },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.details.some((d) => d.includes("badge"))).toBe(true);
      }
    }

    // Seed config.example.yaml parses cleanly and configures region-to-clipboard screenshot
    const seedPath = join(tempDir, "seeded-screenshot.yaml");
    const mod = new DeckConfigModule({
      configPath: seedPath,
      seedPath: REPO_SEED_PATH,
    });
    const snap = mod.snapshot();
    expect(snap.error).toBeNull();
    const shotBtn = snap.config.macropad?.buttons.find((b) => b.id === "screenshot");
    expect(shotBtn).toBeDefined();
    expect(shotBtn?.icon).toBe("screenshot-region");
    expect(shotBtn?.badge).toBe("CLIP");
    expect(shotBtn?.action).toEqual({
      kind: "hyprctl",
      args: ["dispatch", "exec", "omarchy-capture-screenshot region copy"],
    });
  });
});
