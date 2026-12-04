import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ActionResult,
  AtomicAction,
  DesktopAction,
  MacroStep,
} from "../shared/types.ts";
import {
  createHyprlandIpcExecutor,
  type HyprlandIpcExecutor,
} from "./hyprland-ipc.ts";
import { redactHomePath } from "./path-redact.ts";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunCommandOptions {
  stdin?: string;
  ignoreOutput?: boolean;
}

export type RunCommand = (
  cmd: string[],
  options?: RunCommandOptions,
) => Promise<CommandResult>;
export type LockProbe = (() => Promise<boolean>) & {
  invalidate?: () => void;
};
export type FastLockProbe = LockProbe & {
  invalidate(): void;
};
export type SleepFn = (ms: number) => Promise<void>;

export interface FastHyprlockProbeOptions {
  procDir?: string;
  cacheTtlMs?: number;
  now?: () => number;
}

export interface BunCommandRunnerOptions {
  timeoutMs?: number;
  killOnTimeout?: boolean;
}

export interface ActionExecutorOptions {
  runCommand?: RunCommand;
  hyprlandIpc?: HyprlandIpcExecutor | null;
  isLocked?: LockProbe;
  sleep?: SleepFn;
}

export function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 100) / 100;
}

export interface SessionLockMonitorOptions {
  isLocked: LockProbe;
  intervalMs?: number;
  setIntervalFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

const LOCKED_RESULT: ActionResult = {
  ok: false,
  code: "locked",
  message: "Host session is locked (hyprlock active)",
};

const WTYPE_MODIFIERS: Record<string, string> = {
  ctrl: "ctrl",
  control: "ctrl",
  shift: "shift",
  alt: "alt",
  mod1: "alt",
  altgr: "altgr",
  super: "logo",
  meta: "logo",
  logo: "logo",
  win: "logo",
  mod4: "logo",
  cmd: "logo",
  command: "logo",
  capslock: "capslock",
  caps: "capslock",
};

const WTYPE_KEY_ALIASES: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  space: "space",
  tab: "Tab",
  backspace: "BackSpace",
  bs: "BackSpace",
  delete: "Delete",
  del: "Delete",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pgup: "Page_Up",
  pagedown: "Page_Down",
  pgdn: "Page_Down",
  ".": "period",
  period: "period",
  ",": "comma",
  comma: "comma",
  "+": "plus",
  plus: "plus",
  "-": "minus",
  minus: "minus",
  "*": "asterisk",
  asterisk: "asterisk",
  "/": "slash",
  slash: "slash",
};

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function readStreamText(
  stream: ReadableStream<Uint8Array> | null | undefined,
): Promise<string> {
  if (!stream) return "";
  try {
    return await new Response(stream).text();
  } catch {
    return "";
  }
}

export function createBunCommandRunner(
  options: BunCommandRunnerOptions = {},
): RunCommand {
  const timeoutMs = options.timeoutMs ?? 10_000;

  return async (
    cmd: string[],
    callOptions?: RunCommandOptions,
  ): Promise<CommandResult> => {
    if (cmd.length === 0) {
      return { exitCode: 1, stdout: "", stderr: "Empty command" };
    }

    const ignoreOutput = callOptions?.ignoreOutput === true;
    const stdinData =
      callOptions?.stdin !== undefined
        ? new TextEncoder().encode(callOptions.stdin)
        : undefined;

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(cmd, {
        ...(stdinData !== undefined ? { stdin: stdinData } : {}),
        stdout: ignoreOutput ? "ignore" : "pipe",
        stderr: ignoreOutput ? "ignore" : "pipe",
      });
    } catch (err) {
      return {
        exitCode: 127,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }

    const stdoutStream =
      !ignoreOutput && typeof proc.stdout === "object" ? proc.stdout : undefined;
    const stderrStream =
      !ignoreOutput && typeof proc.stderr === "object" ? proc.stderr : undefined;

    const completionPromise = ignoreOutput
      ? proc.exited.then((exitCode) => ({
          timedOut: false as const,
          result: { exitCode, stdout: "", stderr: "" },
        }))
      : Promise.all([
          proc.exited,
          readStreamText(stdoutStream),
          readStreamText(stderrStream),
        ]).then(([exitCode, stdout, stderr]) => ({
          timedOut: false as const,
          result: { exitCode, stdout, stderr },
        }));

    if (timeoutMs <= 0) {
      const done = await completionPromise;
      return done.result;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<{
      timedOut: true;
      result: CommandResult;
    }>((resolve) => {
      timer = setTimeout(() => {
        // For `sh -lc` commands (e.g. `hyprlock`, GUI scripts), avoid killing
        // long-running desktop processes on timeout unless explicitly requested.
        const shouldKill = options.killOnTimeout ?? cmd[0] !== "sh";
        if (shouldKill) {
          try {
            proc.kill();
          } catch {
            // Process may have already exited.
          }
        } else {
          proc.unref();
        }
        void stdoutStream?.cancel().catch(() => {});
        void stderrStream?.cancel().catch(() => {});

        resolve({
          timedOut: true,
          result: shouldKill
            ? {
                exitCode: 124,
                stdout: "",
                stderr: `Command timed out after ${timeoutMs}ms`,
              }
            : {
                exitCode: 0,
                stdout: "",
                stderr: "",
              },
        });
      }, timeoutMs);
    });

    try {
      const outcome = await Promise.race([completionPromise, timeoutPromise]);
      return outcome.result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

const NUMERIC_PID_RE = /^\d+$/;
const DEFAULT_LOCK_PROBE_CACHE_TTL_MS = 150;

export function createFastHyprlockProbe(
  procDirOrOptions?: string | FastHyprlockProbeOptions,
): FastLockProbe {
  let procDir = "/proc";
  let cacheTtlMs = DEFAULT_LOCK_PROBE_CACHE_TTL_MS;
  let now: () => number = () => Date.now();

  if (typeof procDirOrOptions === "string") {
    procDir = procDirOrOptions;
    cacheTtlMs = 0;
  } else if (procDirOrOptions) {
    procDir = procDirOrOptions.procDir ?? "/proc";
    if (
      typeof procDirOrOptions.cacheTtlMs === "number" &&
      Number.isFinite(procDirOrOptions.cacheTtlMs)
    ) {
      cacheTtlMs = Math.max(0, procDirOrOptions.cacheTtlMs);
    } else {
      cacheTtlMs =
        procDirOrOptions.procDir === undefined
          ? DEFAULT_LOCK_PROBE_CACHE_TTL_MS
          : 0;
    }
    if (procDirOrOptions.now) {
      now = procDirOrOptions.now;
    }
  }

  let lastLockedPid: string | null = null;
  let cachedResult: boolean | null = null;
  let cachedAtMs = 0;

  const probe = (async (): Promise<boolean> => {
    if (cacheTtlMs > 0 && cachedResult !== null) {
      const current = now();
      if (current >= cachedAtMs && current - cachedAtMs < cacheTtlMs) {
        return cachedResult;
      }
    }

    if (lastLockedPid !== null) {
      try {
        const comm = readFileSync(join(procDir, lastLockedPid, "comm"), "utf8");
        if (comm.trim() === "hyprlock") {
          if (cacheTtlMs > 0) {
            cachedResult = true;
            cachedAtMs = now();
          }
          return true;
        }
      } catch {
        // Previously locked PID exited or is unreadable; fall back to full scan.
      }
      lastLockedPid = null;
    }

    let entries: string[];
    try {
      entries = readdirSync(procDir);
    } catch {
      if (cacheTtlMs > 0) {
        cachedResult = false;
        cachedAtMs = now();
      }
      return false;
    }

    let found = false;
    for (const entry of entries) {
      if (!NUMERIC_PID_RE.test(entry)) continue;
      try {
        const comm = readFileSync(join(procDir, entry, "comm"), "utf8");
        if (comm.trim() === "hyprlock") {
          lastLockedPid = entry;
          found = true;
          break;
        }
      } catch {
        // Ignore ENOENT/EACCES races for exited or restricted processes.
      }
    }

    if (cacheTtlMs > 0) {
      cachedResult = found;
      cachedAtMs = now();
    }
    return found;
  }) as FastLockProbe;

  probe.invalidate = () => {
    cachedResult = null;
    cachedAtMs = 0;
  };

  return probe;
}

export function createHyprlockProbe(
  runCommand: RunCommand = createBunCommandRunner({
    timeoutMs: 3000,
    killOnTimeout: true,
  }),
): LockProbe {
  return async (): Promise<boolean> => {
    try {
      const res = await runCommand(["pgrep", "-x", "hyprlock"], {
        ignoreOutput: true,
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  };
}

function splitKeyCombo(combo: string): string[] {
  const trimmed = combo.trim();
  if (trimmed === "+") return ["plus"];
  const tokens: string[] = [];
  let buf = "";

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "+") {
      if (buf.length > 0) {
        tokens.push(buf.trim());
        buf = "";
      } else if (i === trimmed.length - 1 || trimmed[i + 1] === "+") {
        tokens.push("plus");
      }
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) {
    tokens.push(buf.trim());
  }
  return tokens.filter((t) => t.length > 0);
}

export function buildWtypeArgs(keys: string | string[]): string[] {
  const combos = Array.isArray(keys) ? keys : [keys];
  const args: string[] = [];

  for (const combo of combos) {
    const parts = splitKeyCombo(combo);
    if (parts.length === 0) continue;

    const modifiers: string[] = [];
    const regularKeys: string[] = [];

    for (let i = 0; i < parts.length; i++) {
      const token = parts[i]!;
      const lower = token.toLowerCase();
      const mappedMod = WTYPE_MODIFIERS[lower];
      if (mappedMod) {
        if (!modifiers.includes(mappedMod)) {
          modifiers.push(mappedMod);
        }
      } else {
        const mappedKey = WTYPE_KEY_ALIASES[lower] ?? token;
        regularKeys.push(mappedKey);
      }
    }

    for (const mod of modifiers) {
      args.push("-M", mod);
    }
    for (const key of regularKeys) {
      args.push("-k", key);
    }
    for (let i = modifiers.length - 1; i >= 0; i--) {
      args.push("-m", modifiers[i]!);
    }
  }

  return args;
}

function formatCommandError(cmd: string[], res: CommandResult): string {
  const detail = res.stderr.trim() || res.stdout.trim();
  if (detail.length > 0) {
    return redactHomePath(
      `${cmd[0] ?? "command"} failed (exit ${res.exitCode}): ${detail}`,
    );
  }
  return `${cmd[0] ?? "command"} failed with exit code ${res.exitCode}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SAFE_WORKSPACE_STRING_RE =
  /^(?:[1-9]\d{0,4}|(?:special|name):[A-Za-z0-9._-]{1,64}|[mer]?[+-][1-9]\d{0,3}|previous|previous_per_monitor|empty|first_empty|special)$/;

function parseWorkspaceValue(value: unknown): number | string | null {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 99_999
  ) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (SAFE_WORKSPACE_STRING_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export class ActionExecutor {
  private readonly runCommand: RunCommand;
  private readonly hyprlandIpc: HyprlandIpcExecutor | null;
  private readonly isLocked: LockProbe;
  private readonly sleep: SleepFn;

  constructor(options: ActionExecutorOptions = {}) {
    this.runCommand = options.runCommand ?? createBunCommandRunner();
    this.hyprlandIpc =
      options.hyprlandIpc !== undefined
        ? options.hyprlandIpc
        : options.runCommand === undefined
          ? createHyprlandIpcExecutor()
          : null;
    this.isLocked = options.isLocked ?? createHyprlockProbe(this.runCommand);
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Checks whether the Host session is currently locked (hyprlock active).
   * Reusable by widget providers (e.g., media-audio, t3-live) before running
   * desktop commands. Pass `{ fresh: true }` on mid-sequence security re-checks
   * to bypass any short-lived FastLockProbe TTL cache.
   */
  public async guardLocked(options?: {
    fresh?: boolean;
  }): Promise<ActionResult | null> {
    if (options?.fresh) {
      this.isLocked.invalidate?.();
    }
    if (await this.isLocked()) {
      return { ...LOCKED_RESULT };
    }
    return null;
  }

  public async execute(
    action: DesktopAction,
    options?: { freshLockCheck?: boolean },
  ): Promise<ActionResult> {
    if (action.kind === "macro") {
      return this.executeMacro(action.steps, action.continueOnError ?? false);
    }

    const lockStart = performance.now();
    const locked = await this.guardLocked(
      options?.freshLockCheck ? { fresh: true } : undefined,
    );
    const lockMs = roundMs(performance.now() - lockStart);
    if (locked) {
      return {
        ...locked,
        timing: { bridgeMs: 0, lockMs, execMs: 0 },
      };
    }

    const execStart = performance.now();
    const result = await this.executeAtomic(action);
    const execMs = roundMs(performance.now() - execStart);
    return {
      ...result,
      timing: { bridgeMs: 0, lockMs, execMs },
    };
  }

  /**
   * Adapter for BridgeServer's `target === "core"` actionHandler.
   * Strictly limited to workspace switching/moving; arbitrary shell/hyprctl/key/macro
   * execution is only allowed via local YAML-defined internal callers (e.g. macropad).
   */
  public async executeCoreAction(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    if (action === "workspace.focus" || action === "workspace.moveActive") {
      const ws = isPlainObject(payload)
        ? parseWorkspaceValue(payload.workspace)
        : parseWorkspaceValue(payload);
      if (ws === null) {
        return {
          ok: false,
          code: "invalid_action",
          message: `${action} requires a valid workspace number or name`,
        };
      }
      return this.execute({ kind: action, workspace: ws });
    }

    return {
      ok: false,
      code: "invalid_action",
      message: `Unsupported core action "${action}"`,
    };
  }

  private async executeAtomic(action: AtomicAction): Promise<ActionResult> {
    let cmd: string[];
    let hyprctlArgs: string[] | null = null;

    switch (action.kind) {
      case "hyprctl":
        hyprctlArgs = action.args;
        cmd = ["hyprctl", ...action.args];
        break;
      case "key": {
        const wtypeArgs = buildWtypeArgs(action.keys);
        if (wtypeArgs.length === 0) {
          return {
            ok: false,
            code: "invalid_action",
            message: "Key action has no valid keys to send",
          };
        }
        cmd = ["wtype", ...wtypeArgs];
        break;
      }
      case "shell":
        cmd = ["sh", "-lc", action.command];
        break;
      case "workspace.focus":
        hyprctlArgs = ["dispatch", "workspace", String(action.workspace)];
        cmd = ["hyprctl", ...hyprctlArgs];
        break;
      case "workspace.moveActive":
        hyprctlArgs = [
          "dispatch",
          "movetoworkspace",
          String(action.workspace),
        ];
        cmd = ["hyprctl", ...hyprctlArgs];
        break;
    }

    let result: CommandResult | null = null;
    try {
      if (hyprctlArgs && this.hyprlandIpc) {
        result = await this.hyprlandIpc(hyprctlArgs);
      }
      if (result === null) {
        result = await this.runCommand(cmd);
      }
    } catch (err) {
      return {
        ok: false,
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (action.kind === "shell" && /hyprlock/i.test(action.command)) {
        this.isLocked.invalidate?.();
      }
    }

    if (result.exitCode !== 0) {
      return {
        ok: false,
        code: "error",
        message: formatCommandError(cmd, result),
        data: { exitCode: result.exitCode },
      };
    }

    // `hyprctl dispatch ...` exits 0 even when Hyprland rejects the dispatcher
    // call (printing the error message on stdout instead of "ok").
    if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
      const dispatchOut = result.stdout.trim();
      if (dispatchOut.length > 0 && dispatchOut !== "ok") {
        return {
          ok: false,
          code: "error",
          message: `hyprctl dispatch failed: ${dispatchOut}`,
          data: { exitCode: result.exitCode, stdout: dispatchOut },
        };
      }
    }

    return {
      ok: true,
      code: "ok",
      ...(action.kind === "workspace.moveActive"
        ? { message: `Moved active window to workspace ${action.workspace}` }
        : {}),
      ...(result.stdout.trim().length > 0
        ? { data: { stdout: result.stdout.trim() } }
        : {}),
    };
  }

  private async executeMacro(
    steps: MacroStep[],
    continueOnError: boolean,
  ): Promise<ActionResult> {
    let totalLockMs = 0;
    let totalExecMs = 0;

    if (steps.length === 0) {
      const tLock = performance.now();
      const locked = await this.guardLocked();
      totalLockMs += performance.now() - tLock;
      if (locked) {
        return {
          ...locked,
          timing: { bridgeMs: 0, lockMs: roundMs(totalLockMs), execMs: 0 },
        };
      }
    }

    const stepResults: Array<{
      index: number;
      kind: AtomicAction["kind"];
      ok: boolean;
      message?: string;
    }> = [];
    let failedCount = 0;

    for (let i = 0; i < steps.length; i++) {
      const tLock = performance.now();
      const locked = await this.guardLocked(i > 0 ? { fresh: true } : undefined);
      totalLockMs += performance.now() - tLock;
      if (locked) {
        return {
          ...locked,
          timing: {
            bridgeMs: 0,
            lockMs: roundMs(totalLockMs),
            execMs: roundMs(totalExecMs),
          },
        };
      }

      const step = steps[i]!;
      const tExec = performance.now();
      const res = await this.executeAtomic(step);
      totalExecMs += performance.now() - tExec;
      stepResults.push({
        index: i,
        kind: step.kind,
        ok: res.ok,
        ...(res.message ? { message: res.message } : {}),
      });

      if (!res.ok) {
        failedCount += 1;
        if (!continueOnError) {
          return {
            ok: false,
            code: res.code ?? "error",
            message: `Macro stopped at step ${i + 1}/${steps.length} (${step.kind}): ${res.message ?? "failed"}`,
            data: {
              totalSteps: steps.length,
              completedSteps: i,
              failedStep: i,
              results: stepResults,
            },
            timing: {
              bridgeMs: 0,
              lockMs: roundMs(totalLockMs),
              execMs: roundMs(totalExecMs),
            },
          };
        }
      }

      if (step.delay !== undefined && step.delay > 0) {
        const tDelay = performance.now();
        await this.sleep(step.delay);
        totalExecMs += performance.now() - tDelay;
      }
    }

    const timing = {
      bridgeMs: 0,
      lockMs: roundMs(totalLockMs),
      execMs: roundMs(totalExecMs),
    };

    if (failedCount > 0) {
      return {
        ok: false,
        code: "error",
        message: `Macro completed with ${failedCount}/${steps.length} failed step${failedCount === 1 ? "" : "s"}`,
        data: {
          totalSteps: steps.length,
          completedSteps: steps.length,
          failedSteps: failedCount,
          results: stepResults,
        },
        timing,
      };
    }

    return {
      ok: true,
      code: "ok",
      data: {
        totalSteps: steps.length,
        completedSteps: steps.length,
        results: stepResults,
      },
      timing,
    };
  }
}

export class SessionLockMonitor {
  private readonly isLocked: LockProbe;
  private readonly intervalMs: number;
  private readonly setIntervalFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (
    id: ReturnType<typeof setInterval>,
  ) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private onChange: ((locked: boolean) => void) | null = null;
  private locked = false;
  private inflight: Promise<boolean> | null = null;
  private started = false;
  private active = true;

  constructor(options: SessionLockMonitorOptions) {
    this.isLocked = options.isLocked;
    this.intervalMs = options.intervalMs ?? 5000;
    this.setIntervalFn =
      options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((id) => clearInterval(id));
  }

  public snapshot(): boolean {
    return this.locked;
  }

  public start(onChange: (locked: boolean) => void): void {
    this.stop();
    this.onChange = onChange;
    this.started = true;
    this.active = true;
    void this.pollIfIdle();
    this.timer = this.setIntervalFn(() => {
      void this.pollIfIdle();
    }, this.intervalMs);
  }

  public stop(): void {
    this.started = false;
    this.active = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    this.onChange = null;
  }

  public setActive(active: boolean): void {
    if (!this.started || this.active === active) return;
    this.active = active;
    if (!active) {
      if (this.timer) {
        this.clearIntervalFn(this.timer);
        this.timer = null;
      }
      return;
    }

    void this.pollIfIdle();
    this.timer = this.setIntervalFn(() => {
      void this.pollIfIdle();
    }, this.intervalMs);
  }

  public async checkNow(): Promise<boolean> {
    if (this.inflight) {
      await this.inflight;
    }
    const task = this.runCheck();
    this.inflight = task;
    try {
      return await task;
    } finally {
      if (this.inflight === task) {
        this.inflight = null;
      }
    }
  }

  private pollIfIdle(): Promise<boolean> {
    if (this.inflight) return this.inflight;
    return this.checkNow();
  }

  private async runCheck(): Promise<boolean> {
    try {
      this.isLocked.invalidate?.();
      const next = await this.isLocked();
      if (next !== this.locked) {
        this.locked = next;
        this.onChange?.(next);
      }
      return this.locked;
    } catch {
      return this.locked;
    }
  }
}
