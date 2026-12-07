import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boardGridStyle } from "../src/board/app.tsx";
import {
  isSelfHeaderedWidget,
  PlaceholderWidget,
  resolveDrawerWidgets,
  resolveGridWidgets,
  resolveWidgetDefinition,
  resolveWidgetView,
  WIDGET_DEFINITIONS,
  WIDGET_REGISTRY,
} from "../src/board/widget-registry.tsx";
import { SystemClockWidget } from "../src/board/widgets/system-clock.tsx";
import { T3LiveWidget } from "../src/board/widgets/t3-live.tsx";
import { ActionExecutor, type RunCommand } from "../src/bridge/action-executor.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import { PasteEngine } from "../src/bridge/paste-engine.ts";
import { BridgeServer, sanitizeConfigForBoard } from "../src/bridge/server.ts";
import { SnippetsConfigModule } from "../src/bridge/snippets-config.ts";
import {
  collectWidgetOptionValidators,
  createBuiltInWidgetFactories,
} from "../src/bridge/widget-factories.ts";
import { createSystemClockProvider } from "../src/bridge/widgets/system-clock.ts";
import {
  resolveWidgetType,
  type DeckConfig,
  type WidgetProviderFactory,
} from "../src/shared/types.ts";

describe("Widget Modularity 01 — Shared helpers, factories, Board view & grid weights", () => {
  let tempDir: string;
  let server: BridgeServer | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-modularity-test-"));
  });

  afterEach(() => {
    server?.stop();
    server = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("resolveWidgetType falls back to id when type is omitted and prefers explicit type", () => {
    expect(resolveWidgetType({ id: "system-clock" })).toBe("system-clock");
    expect(
      resolveWidgetType({ id: "clock-utc", type: "system-clock" }),
    ).toBe("system-clock");
  });

  test("SystemClockProvider supports custom instance id and multiple independent instances", () => {
    const clockLocal = createSystemClockProvider({
      id: "clock-local",
      now: () => Date.UTC(2026, 0, 1, 12, 0, 0),
    });
    const clockUtc = createSystemClockProvider({
      id: "clock-utc",
      now: () => Date.UTC(2026, 0, 1, 12, 0, 5),
    });
    const clockDefault = createSystemClockProvider();

    expect(clockLocal.id).toBe("clock-local");
    expect(clockUtc.id).toBe("clock-utc");
    expect(clockDefault.id).toBe("system-clock");
    expect(clockLocal.snapshot().timestamp).toBe("2026-01-01T12:00:00Z");
    expect(clockUtc.snapshot().timestamp).toBe("2026-01-01T12:00:05Z");
  });

  test("createBuiltInWidgetFactories registers all 7 built-in types and collects option validators", () => {
    const configPath = join(tempDir, "config.yaml");
    const snippetsPath = join(tempDir, "snippets.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: clock-local
    type: system-clock
  - id: clock-utc
    type: system-clock
    options:
      timeZone: UTC
`,
      "utf8",
    );

    const runCommand: RunCommand = async () => ({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    });
    const deckConfig = new DeckConfigModule({ configPath });
    const snippetsConfig = new SnippetsConfigModule({ configPath: snippetsPath });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const pasteEngine = new PasteEngine({ runCommand, actionExecutor });

    const factories = createBuiltInWidgetFactories({
      deckConfig,
      snippetsConfig,
      runCommand,
      actionExecutor,
      pasteEngine,
    });

    expect(factories.map((f) => f.type)).toEqual([
      "system-clock",
      "media-audio",
      "macropad",
      "t3-live",
      "numpad",
      "snippets",
      "superwhisper",
    ]);

    const onDemandTypes = factories.filter((f) => f.onDemand).map((f) => f.type);
    expect(onDemandTypes).toEqual(["numpad", "snippets", "superwhisper"]);

    const validators = collectWidgetOptionValidators(factories);
    expect(typeof validators["system-clock"]).toBe("function");
    expect(
      validators["system-clock"]!({ timeZone: "Invalid/Zone" }, "widgets[0].options")
        .length,
    ).toBeGreaterThan(0);

    // System clock factory creates independent instances with distinct IDs
    const clockFactory = factories.find((f) => f.type === "system-clock")!;
    const a = clockFactory.create("clock-local");
    const b = clockFactory.create("clock-utc");
    expect(a.id).toBe("clock-local");
    expect(b.id).toBe("clock-utc");
    expect(a).not.toBe(b);
  });

  test("onDemand factory starts default instance when omitted and skips when disabled by id or type", () => {
    const configPath = join(tempDir, "ondemand.yaml");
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

    const created: string[] = [];
    const onDemandFactory: WidgetProviderFactory<{ ok: boolean }> = {
      type: "quick-drawer",
      onDemand: true,
      create(instanceId) {
        created.push(instanceId);
        return {
          id: instanceId,
          onDemand: true,
          start() {},
          stop() {},
          snapshot: () => ({ ok: true }),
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
      factories: [onDemandFactory],
    });
    server.start();

    expect(created).toEqual(["quick-drawer"]);
    expect(server.getState().widgets["quick-drawer"]).toEqual({ ok: true });

    // Disable by type on custom instance id -> default onDemand instance must stop and not respawn
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets:
  - id: my-drawer
    type: quick-drawer
    enabled: false
`,
      "utf8",
    );
    deckConfig.reload();
    expect(server.getState().widgets["quick-drawer"]).toBeUndefined();
    expect(server.getState().widgets["my-drawer"]).toBeUndefined();
    expect(created).toEqual(["quick-drawer"]);
  });

  test("sanitizeConfigForBoard strips macropad and runs factory.sanitizeOptions per widget type", () => {
    const factories: WidgetProviderFactory[] = [
      {
        type: "api-monitor",
        sanitizeOptions(options) {
          if (!options) return undefined;
          const { token: _token, ...rest } = options;
          return Object.keys(rest).length > 0 ? rest : undefined;
        },
        create: (id) => ({
          id,
          start() {},
          stop() {},
          snapshot: () => ({}),
          execute: async () => ({ ok: true, code: "ok" }),
        }),
      },
    ];

    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        {
          id: "monitor-prod",
          type: "api-monitor",
          options: { label: "Prod", token: "secret-123" },
        },
        {
          id: "monitor-only-secret",
          type: "api-monitor",
          options: { token: "secret-456" },
        },
      ],
      macropad: {
        buttons: [
          {
            id: "b1",
            label: "Run",
            action: { kind: "shell", command: "echo hi" },
          },
        ],
      },
    };

    const sanitized = sanitizeConfigForBoard(config, factories);
    expect(sanitized.macropad).toBeUndefined();
    expect(sanitized.widgets[0]?.options).toEqual({ label: "Prod" });
    expect(sanitized.widgets[1]?.options).toBeUndefined();
    // Original config is not mutated
    expect(config.widgets[0]?.options).toEqual({
      label: "Prod",
      token: "secret-123",
    });
  });

  test("resolveWidgetView resolves by WidgetConfig.type and keeps string WidgetId compatibility", () => {
    expect(
      resolveWidgetView({ id: "clock-utc", type: "system-clock" }),
    ).toBe(SystemClockWidget);
    expect(
      resolveWidgetView({ id: "agents-main", type: "t3-live" }),
    ).toBe(T3LiveWidget);
    expect(resolveWidgetView({ id: "system-clock" })).toBe(SystemClockWidget);
    expect(resolveWidgetView("system-clock")).toBe(SystemClockWidget);
    expect(
      resolveWidgetView({ id: "clock-utc", type: "unknown-type" }),
    ).toBe(PlaceholderWidget);
  });

  test("boardGridStyle applies rowWeights/colWeights and preserves balanced 3-row default using resolveWidgetType", () => {
    // Explicit rowWeights & colWeights
    const customWeighted: DeckConfig = {
      face: "airport",
      grid: {
        columns: 2,
        gap: 10,
        rowWeights: [0.5, 2, 1.5],
        colWeights: [1.2, 0.8],
      },
      widgets: [],
    };
    expect(boardGridStyle(customWeighted)).toEqual({
      gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 0.8fr)",
      gridTemplateRows: "minmax(0, 0.5fr) minmax(0, 2fr) minmax(0, 1.5fr)",
      gap: "10px",
    });

    // Omitted rowWeights/colWeights preserves balanced 3-row default even when IDs are custom multi-instance IDs
    const defaultBalancedMultiInstance: DeckConfig = {
      face: "airport",
      grid: { columns: 12, gap: 12 },
      widgets: [
        {
          id: "agents",
          type: "t3-live",
          placement: { col: 1, row: 1, colSpan: 7, rowSpan: 3 },
        },
        {
          id: "clock-local",
          type: "system-clock",
          placement: { col: 8, row: 1, colSpan: 5, rowSpan: 1 },
        },
        {
          id: "audio-main",
          type: "media-audio",
          placement: { col: 8, row: 2, colSpan: 5, rowSpan: 1 },
        },
        {
          id: "pad-main",
          type: "macropad",
          placement: { col: 8, row: 3, colSpan: 5, rowSpan: 1 },
        },
      ],
    };
    expect(boardGridStyle(defaultBalancedMultiInstance)).toEqual({
      gridTemplateColumns: "repeat(12, minmax(0, 1fr))",
      gridTemplateRows: "auto minmax(0, 1.22fr) minmax(0, 0.98fr)",
      gap: "12px",
    });

    // Custom rowWeights overrides the balanced 3-row default
    const overridden3Row: DeckConfig = {
      ...defaultBalancedMultiInstance,
      grid: {
        ...defaultBalancedMultiInstance.grid,
        rowWeights: [1, 1, 1],
      },
    };
    expect(boardGridStyle(overridden3Row)).toEqual({
      gridTemplateColumns: "repeat(12, minmax(0, 1fr))",
      gridTemplateRows: "minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)",
      gap: "12px",
    });
  });

  test("BridgeServer runs two simultaneous built-in system-clock instances and setWidgetOptionValidators enforces factory validators", () => {
    const configPath = join(tempDir, "multi-clock.yaml");
    const snippetsPath = join(tempDir, "snippets.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
  rowWeights: [1, 1]
widgets:
  - id: clock-local
    type: system-clock
    title: Local Clock
    options:
      intervalMs: 5000
      timeZone: UTC
  - id: clock-tokyo
    type: system-clock
    title: Tokyo Clock
    options:
      intervalMs: 5000
      timeZone: Asia/Tokyo
  - id: numpad
    enabled: false
  - id: snippets
    enabled: false
  - id: superwhisper
    enabled: false
`,
      "utf8",
    );

    const runCommand: RunCommand = async () => ({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    });
    const deckConfig = new DeckConfigModule({ configPath });
    const snippetsConfig = new SnippetsConfigModule({ configPath: snippetsPath });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const pasteEngine = new PasteEngine({ runCommand, actionExecutor });

    const factories = createBuiltInWidgetFactories({
      deckConfig,
      snippetsConfig,
      runCommand,
      actionExecutor,
      pasteEngine,
    });
    deckConfig.setWidgetOptionValidators(collectWidgetOptionValidators(factories));
    expect(deckConfig.snapshot().error).toBeNull();

    server = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      factories,
    });
    server.start();

    const state = server.getState();
    expect(state.widgets["clock-local"]).toBeDefined();
    expect(state.widgets["clock-tokyo"]).toBeDefined();
    expect(state.widgets["numpad"]).toBeUndefined();
    expect(state.widgets["snippets"]).toBeUndefined();
    expect(state.widgets["superwhisper"]).toBeUndefined();
  });
});

describe("Widget Modularity 02 — Declarative manifests & dynamic on-touch drawers", () => {
  test("WIDGET_DEFINITIONS registers all 8 built-in widget types and derives WIDGET_REGISTRY", () => {
    const types = Object.keys(WIDGET_DEFINITIONS);
    expect(types).toEqual([
      "system-clock",
      "media-audio",
      "macropad",
      "t3-live",
      "numpad",
      "snippets",
      "canvas",
      "superwhisper",
    ]);

    for (const type of types) {
      expect(WIDGET_DEFINITIONS[type]?.type).toBe(type);
      expect(WIDGET_REGISTRY[type]).toBe(WIDGET_DEFINITIONS[type]?.View);
    }

    expect(resolveWidgetDefinition("t3-live")?.selfHeadered).toBe(true);
    expect(resolveWidgetDefinition({ id: "t3-secondary", type: "t3-live" })?.type).toBe(
      "t3-live",
    );
    expect(resolveWidgetDefinition("unknown-widget")).toBeUndefined();
  });

  test("isSelfHeaderedWidget resolves self-headered widget types including custom instance IDs", () => {
    expect(isSelfHeaderedWidget("t3-live")).toBe(true);
    expect(isSelfHeaderedWidget({ id: "t3-live" })).toBe(true);
    expect(isSelfHeaderedWidget({ id: "t3-secondary", type: "t3-live" })).toBe(true);
    expect(isSelfHeaderedWidget({ id: "clock-utc", type: "system-clock" })).toBe(true);
    expect(isSelfHeaderedWidget({ id: "media-secondary", type: "media-audio" })).toBe(true);
    expect(isSelfHeaderedWidget({ id: "macropad" })).toBe(false);
    expect(isSelfHeaderedWidget({ id: "pad-aux", type: "macropad" })).toBe(false);
    expect(isSelfHeaderedWidget("nonexistent")).toBe(false);
  });

  test("default config resolves built-in numpad (123), snippets (TXT), and superwhisper (SW) drawers in order 10, 20, 30", () => {
    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 12, gap: 12 },
      widgets: [
        { id: "t3-live", enabled: true },
        { id: "system-clock", enabled: true },
        { id: "media-audio", enabled: true },
        { id: "macropad", enabled: true },
      ],
    };

    expect(resolveGridWidgets(config).map((w) => w.id)).toEqual([
      "t3-live",
      "system-clock",
      "media-audio",
      "macropad",
    ]);

    const drawers = resolveDrawerWidgets(config);
    expect(drawers.map((d) => d.id)).toEqual([
      "numpad",
      "snippets",
      "superwhisper",
    ]);
    expect(drawers.map((d) => d.drawer.pillLabel)).toEqual([
      "123",
      "TXT",
      "SW",
    ]);
    expect(drawers.map((d) => d.drawer.order)).toEqual([10, 20, 30]);
    expect(drawers.map((d) => d.drawer.size)).toEqual([
      "full-right",
      "full-right",
      "two-row-right",
    ]);
    expect(drawers.every((d) => typeof d.drawer.DrawerComponent === "function")).toBe(
      true,
    );

    // Canvas is a first-class view mode, NOT a built-in drawer
    expect(WIDGET_DEFINITIONS["canvas"]?.drawer).toBeUndefined();

    // Superwhisper pill exposes live classes, tooltip, and LED indicator
    const swDrawer = drawers[2]!.drawer;
    expect(swDrawer.pillBaseClassName).toBe("sw-toggle-btn");
    expect(
      swDrawer.getPillClassName?.(
        {
          available: true,
          phase: "recording",
          ready: true,
          recordingSeconds: 4,
          activeMicMuted: false,
          devices: [],
          cloudUsage: null,
        },
        false,
      ),
    ).toContain("sw-toggle-btn-recording");
    expect(
      swDrawer.getPillClassName?.(
        {
          available: true,
          phase: "idle",
          ready: true,
          recordingSeconds: null,
          activeMicMuted: true,
          devices: [],
          cloudUsage: null,
        },
        true,
      ),
    ).toContain("sw-toggle-btn-active");
    expect(
      swDrawer.getPillClassName?.(
        {
          available: true,
          phase: "idle",
          ready: true,
          recordingSeconds: null,
          activeMicMuted: true,
          devices: [],
          cloudUsage: null,
        },
        true,
      ),
    ).toContain("sw-toggle-btn-mic-muted");
    expect(
      swDrawer.getPillTooltip?.(
        {
          available: true,
          phase: "idle",
          ready: true,
          recordingSeconds: null,
          activeMicMuted: false,
          devices: [],
          cloudUsage: null,
        },
        false,
      ),
    ).toBe("Superwhisper: READY — Open drawer");
    expect(swDrawer.renderPillIndicator).toBeDefined();
  });

  test("disabling numpad, snippets, or superwhisper hides the drawer completely from TopBar", () => {
    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        { id: "system-clock", enabled: true },
        { id: "numpad", enabled: false },
        { id: "custom-snippets", type: "snippets", enabled: false },
      ],
    };

    expect(resolveGridWidgets(config).map((w) => w.id)).toEqual(["system-clock"]);
    expect(resolveDrawerWidgets(config).map((d) => d.id)).toEqual([
      "superwhisper",
    ]);
  });

  test("setting surface: 'drawer' on any grid widget removes it from grid and adds it to drawers", () => {
    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 12, gap: 12 },
      widgets: [
        {
          id: "t3-live",
          enabled: true,
          placement: { col: 1, row: 1, colSpan: 7, rowSpan: 3 },
        },
        {
          id: "system-clock",
          enabled: true,
          placement: { col: 8, row: 1, colSpan: 5, rowSpan: 1 },
        },
        {
          id: "media-audio",
          title: "Media & Audio",
          enabled: true,
          surface: "drawer",
          placement: { col: 8, row: 2, colSpan: 5, rowSpan: 1 },
        },
        {
          id: "clock-tokyo",
          type: "system-clock",
          title: "Tokyo",
          enabled: true,
          surface: "drawer",
        },
      ],
    };

    expect(resolveGridWidgets(config).map((w) => w.id)).toEqual([
      "t3-live",
      "system-clock",
    ]);

    const drawers = resolveDrawerWidgets(config);
    expect(drawers.map((d) => d.id)).toEqual([
      "numpad",
      "snippets",
      "superwhisper",
      "media-audio",
      "clock-tokyo",
    ]);

    const mediaDrawer = drawers.find((d) => d.id === "media-audio")!;
    expect(mediaDrawer.type).toBe("media-audio");
    expect(mediaDrawer.drawer.pillLabel.length).toBeGreaterThan(0);
    expect(mediaDrawer.drawer.title).toBe("Media & Audio");
    expect(mediaDrawer.drawer.DrawerComponent).toBeUndefined();

    const tokyoDrawer = drawers.find((d) => d.id === "clock-tokyo")!;
    expect(tokyoDrawer.type).toBe("system-clock");
    expect(tokyoDrawer.drawer.pillLabel).toBe("TOKYO");
    expect(tokyoDrawer.drawer.title).toBe("Tokyo");

    // boardGridStyle ignores drawer-surfaced widgets when detecting balanced 3-row default
    expect(boardGridStyle(config).gridTemplateRows).toBeUndefined();
  });

  test("mounting an on-demand drawer widget on the grid does not duplicate it in drawers", () => {
    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        { id: "system-clock", enabled: true },
        { id: "superwhisper", enabled: true },
      ],
    };

    expect(resolveGridWidgets(config).map((w) => w.id)).toEqual([
      "system-clock",
      "superwhisper",
    ]);
    expect(resolveDrawerWidgets(config).map((d) => d.id)).toEqual([
      "numpad",
      "snippets",
    ]);
  });

  test("configuring an on-demand drawer widget with surface: 'drawer' uses its custom id/title without duplicating", () => {
    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 2 },
      widgets: [
        {
          id: "work-snippets",
          type: "snippets",
          title: "Work Prompts",
          surface: "drawer",
          enabled: true,
        },
      ],
    };

    expect(resolveGridWidgets(config)).toEqual([]);
    const drawers = resolveDrawerWidgets(config);
    expect(drawers.map((d) => d.id)).toEqual([
      "numpad",
      "work-snippets",
      "superwhisper",
    ]);
    const workSnippets = drawers.find((d) => d.id === "work-snippets")!;
    expect(workSnippets.type).toBe("snippets");
    expect(workSnippets.drawer.pillLabel).toBe("TXT");
    expect(workSnippets.drawer.title).toBe("Work Prompts");
    expect(workSnippets.drawer.order).toBe(20);
    expect(typeof workSnippets.drawer.DrawerComponent).toBe("function");
  });
});
