import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ActionResult,
  DeckConfig,
  MacropadButtonConfig,
  MacropadButtonView,
  MacropadState,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import {
  createBunCommandRunner,
  type ActionExecutor,
  type RunCommand,
} from "../action-executor.ts";
import type { DeckConfigModule } from "../deck-config.ts";

const DEFAULT_PROBE_INTERVAL_MS = 5_000;
const PROBE_COMMAND_TIMEOUT_MS = 3_000;

export interface MacropadProviderOptions {
  runCommand?: RunCommand;
  homeDir?: string;
  setIntervalFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

function expandHomePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return join(homeDir, rawPath.slice(2));
  return rawPath;
}

function resolveButtonView(
  btn: MacropadButtonConfig,
  observedState: string | undefined,
): MacropadButtonView {
  const override =
    observedState !== undefined && btn.states
      ? btn.states[observedState]
      : undefined;

  const label = override?.label ?? btn.label;
  const badge = override?.badge ?? btn.badge;
  const icon = override?.icon ?? btn.icon;
  const color = override?.color ?? btn.color;
  const active = override?.active;

  return {
    id: btn.id,
    label,
    ...(badge !== undefined ? { badge } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(active !== undefined ? { active } : {}),
    ...(btn.colSpan !== undefined ? { colSpan: btn.colSpan } : {}),
    ...(btn.rowSpan !== undefined ? { rowSpan: btn.rowSpan } : {}),
  };
}

function sanitizeMacropadState(
  config: DeckConfig,
  observedStates: ReadonlyMap<string, string>,
): MacropadState {
  const macropad = config.macropad;
  const columns = macropad?.columns ?? 3;
  const buttons: MacropadButtonView[] = (macropad?.buttons ?? []).map((btn) =>
    resolveButtonView(btn, observedStates.get(btn.id)),
  );

  return { columns, buttons };
}

export class MacropadProvider implements WidgetProvider<MacropadState> {
  public readonly id = "macropad";

  private readonly deckConfig: DeckConfigModule;
  private readonly actionExecutor: ActionExecutor;
  private readonly runCommand: RunCommand;
  private readonly homeDir: string;
  private readonly setIntervalFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;

  private state: MacropadState;
  private lastSerialized: string;
  private emitFn: ((state: MacropadState) => void) | null = null;
  private unsubscribeConfig: (() => void) | null = null;

  private started = false;
  private active = true;
  private generation = 0;

  private readonly observedStates = new Map<string, string>();
  private readonly probeTimers = new Map<
    string,
    ReturnType<typeof setInterval>
  >();
  private readonly probeSeqs = new Map<string, number>();
  private readonly inFlightPresses = new Map<string, number>();

  constructor(
    deckConfig: DeckConfigModule,
    actionExecutor: ActionExecutor,
    options: MacropadProviderOptions = {},
  ) {
    this.deckConfig = deckConfig;
    this.actionExecutor = actionExecutor;
    this.runCommand =
      options.runCommand ??
      createBunCommandRunner({ timeoutMs: PROBE_COMMAND_TIMEOUT_MS });
    this.homeDir = options.homeDir ?? homedir();
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;

    this.state = sanitizeMacropadState(
      this.deckConfig.snapshot().config,
      this.observedStates,
    );
    this.lastSerialized = JSON.stringify(this.state);
  }

  public start(
    emit: (state: MacropadState) => void,
    _config: WidgetConfig,
  ): void {
    this.stop();
    this.started = true;
    this.active = true;
    this.generation += 1;
    this.emitFn = emit;

    const currentConfig = this.deckConfig.snapshot().config;
    this.applyConfig(currentConfig, false);
    this.setupProbes(currentConfig, true);

    this.unsubscribeConfig = this.deckConfig.subscribe((snap) => {
      this.applyConfig(snap.config, true);
      if (this.started && this.active) {
        this.setupProbes(snap.config, true);
      }
    });
  }

  public stop(): void {
    this.started = false;
    this.active = false;
    this.generation += 1;
    this.clearProbeTimers();
    if (this.unsubscribeConfig) {
      this.unsubscribeConfig();
      this.unsubscribeConfig = null;
    }
    this.emitFn = null;
  }

  public setActive(active: boolean): void {
    if (!this.started || this.active === active) return;
    this.active = active;

    if (!active) {
      this.generation += 1;
      this.clearProbeTimers();
      return;
    }

    this.setupProbes(this.deckConfig.snapshot().config, true);
  }

  public snapshot(): MacropadState {
    return structuredClone(this.state);
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    if (action !== "press") {
      return {
        ok: false,
        code: "invalid_action",
        message: `macropad does not support action "${action}"`,
      };
    }

    const buttonId =
      typeof payload === "object" && payload !== null
        ? typeof (payload as { buttonId?: unknown }).buttonId === "string"
          ? (payload as { buttonId: string }).buttonId
          : typeof (payload as { id?: unknown }).id === "string"
            ? (payload as { id: string }).id
            : null
        : typeof payload === "string"
          ? payload
          : null;

    if (!buttonId || buttonId.trim().length === 0) {
      return {
        ok: false,
        code: "invalid_action",
        message: 'macropad "press" requires a non-empty buttonId',
      };
    }

    const buttons = this.deckConfig.snapshot().config.macropad?.buttons ?? [];
    const button = buttons.find((b) => b.id === buttonId);
    if (!button) {
      return {
        ok: false,
        code: "not_found",
        message: `Macropad button "${buttonId}" not found`,
      };
    }

    const prevCount = this.inFlightPresses.get(button.id) ?? 0;
    this.inFlightPresses.set(button.id, prevCount + 1);
    try {
      return await this.actionExecutor.execute(button.action);
    } finally {
      const nextCount = (this.inFlightPresses.get(button.id) ?? 1) - 1;
      if (nextCount <= 0) {
        this.inFlightPresses.delete(button.id);
      } else {
        this.inFlightPresses.set(button.id, nextCount);
      }
      if (button.probe && this.started && this.active) {
        void this.probeButton(button.id, this.generation, true);
      }
    }
  }

  public async refreshProbesNow(): Promise<void> {
    const buttons = this.deckConfig.snapshot().config.macropad?.buttons ?? [];
    const gen = this.generation;
    await Promise.all(
      buttons
        .filter((b) => b.probe !== undefined)
        .map((b) => this.probeButton(b.id, gen, true)),
    );
  }

  private clearProbeTimers(): void {
    for (const timer of this.probeTimers.values()) {
      this.clearIntervalFn(timer);
    }
    this.probeTimers.clear();
  }

  private setupProbes(config: DeckConfig, runImmediately: boolean): void {
    this.clearProbeTimers();
    if (!this.started || !this.active) return;

    const buttons = config.macropad?.buttons ?? [];
    const validProbeIds = new Set<string>();
    const gen = this.generation;

    for (const btn of buttons) {
      if (!btn.probe) continue;
      validProbeIds.add(btn.id);

      const intervalMs = btn.probe.intervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
      const timer = this.setIntervalFn(() => {
        if (!this.started || !this.active || gen !== this.generation) return;
        void this.probeButton(btn.id, gen, false);
      }, intervalMs);
      this.probeTimers.set(btn.id, timer);

      if (runImmediately) {
        void this.probeButton(btn.id, gen, false);
      }
    }

    // Prune observed state entries for buttons that were removed or lost their probe.
    let pruned = false;
    for (const id of Array.from(this.observedStates.keys())) {
      if (!validProbeIds.has(id)) {
        this.observedStates.delete(id);
        this.probeSeqs.delete(id);
        pruned = true;
      }
    }
    if (pruned) {
      this.applyConfig(config, true);
    }
  }

  private async probeButton(
    buttonId: string,
    startGen: number,
    force: boolean,
  ): Promise<void> {
    if (!this.started || !this.active || startGen !== this.generation) return;
    if (!force && (this.inFlightPresses.get(buttonId) ?? 0) > 0) {
      return;
    }

    const config = this.deckConfig.snapshot().config;
    const button = config.macropad?.buttons.find((b) => b.id === buttonId);
    if (!button?.probe) return;

    const seq = (this.probeSeqs.get(buttonId) ?? 0) + 1;
    this.probeSeqs.set(buttonId, seq);

    let nextKey: string | undefined;
    if (button.probe.kind === "file") {
      try {
        const targetPath = expandHomePath(button.probe.path, this.homeDir);
        nextKey = existsSync(targetPath) ? "on" : "off";
      } catch {
        nextKey = "unknown";
      }
    } else {
      try {
        const res = await this.runCommand(["sh", "-lc", button.probe.command]);
        if (res.exitCode === 0) {
          const firstLine = res.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0);
          nextKey = firstLine ?? "unknown";
        } else {
          nextKey = "unknown";
        }
      } catch {
        nextKey = "unknown";
      }
    }

    if (
      !this.started ||
      !this.active ||
      startGen !== this.generation ||
      this.probeSeqs.get(buttonId) !== seq
    ) {
      return;
    }

    if (this.observedStates.get(buttonId) === nextKey) {
      return;
    }

    if (nextKey === undefined) {
      this.observedStates.delete(buttonId);
    } else {
      this.observedStates.set(buttonId, nextKey);
    }

    this.applyConfig(this.deckConfig.snapshot().config, true);
  }

  private applyConfig(config: DeckConfig, emitIfChanged: boolean): void {
    const next = sanitizeMacropadState(config, this.observedStates);
    const serialized = JSON.stringify(next);
    if (serialized === this.lastSerialized) {
      return;
    }
    this.state = next;
    this.lastSerialized = serialized;
    if (emitIfChanged && this.started && this.active && this.emitFn) {
      this.emitFn(this.snapshot());
    }
  }
}

export function createMacropadProvider(
  deckConfig: DeckConfigModule,
  actionExecutor: ActionExecutor,
  options?: MacropadProviderOptions,
): MacropadProvider {
  return new MacropadProvider(deckConfig, actionExecutor, options);
}
