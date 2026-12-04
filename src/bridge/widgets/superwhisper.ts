import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ActionResult,
  SuperwhisperAudioDevice,
  SuperwhisperCloudUsage,
  SuperwhisperPhase,
  SuperwhisperState,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import {
  ActionExecutor,
  createBunCommandRunner,
  type CommandResult,
  type RunCommand,
  type SleepFn,
} from "../action-executor.ts";
import { redactHomePath } from "../path-redact.ts";

export interface SuperwhisperFollowHandle {
  stop(): void;
}

export type SuperwhisperFollowStarter = (
  onLine: (line: string) => void,
  onExit?: () => void,
) => SuperwhisperFollowHandle | null;

export interface SuperwhisperProviderOptions {
  runCommand?: RunCommand;
  actionExecutor?: Pick<ActionExecutor, "guardLocked" | "execute">;
  pollIntervalMs?: number;
  audioPollIntervalMs?: number;
  statusReconcileIntervalMs?: number;
  enableFollow?: boolean;
  startFollow?: SuperwhisperFollowStarter;
  sleep?: SleepFn;
  autoEnterSettleMs?: number;
  autoEnterTimeoutMs?: number;
  now?: () => number;
  cloudUsagePath?: string;
  homeDir?: string;
}

export interface ParsedSuperwhisperStatus {
  phase: SuperwhisperPhase;
  ready: boolean;
  recordingSeconds: number | null;
  backend?: string;
}

export interface ParsedSuperwhisperBarStatus {
  phase?: SuperwhisperPhase;
  model?: string;
  device?: string;
  backend?: string;
}

export interface ParsedSuperwhisperAudioShow {
  devices: SuperwhisperAudioDevice[];
  effectiveDevice?: string;
  systemDefault?: string;
  activeDeviceName?: string;
  activeDeviceLabel?: string;
  activeMicMuted: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 2500;
const MIN_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 60_000;
const DEFAULT_AUDIO_POLL_INTERVAL_MS = 15_000;
const DEFAULT_STATUS_RECONCILE_INTERVAL_MS = 30_000;
const DEFAULT_AUTO_ENTER_SETTLE_MS = 150;
const DEFAULT_AUTO_ENTER_TIMEOUT_MS = 15_000;
const UNAVAILABLE_BACKOFF_INITIAL_MS = 5_000;
const UNAVAILABLE_BACKOFF_MAX_MS = 60_000;
const MAX_FOLLOW_BUFFER_BYTES = 256 * 1024;

const SUPERWHISPER_STATUS_CMD = ["superwhisper", "status"];
const SUPERWHISPER_BAR_CMD = ["superwhisper", "status", "--bar", "--extended"];
const SUPERWHISPER_FOLLOW_CMD = [
  "superwhisper",
  "status",
  "--bar",
  "--follow",
  "--extended",
];
const SUPERWHISPER_AUDIO_SHOW_CMD = ["superwhisper", "audio", "show"];
const WPCTL_UNMUTE_MIC_CMD = [
  "wpctl",
  "set-mute",
  "@DEFAULT_AUDIO_SOURCE@",
  "0",
];
const HYPRLAND_RETURN_ACTION = {
  kind: "hyprctl" as const,
  args: ["dispatch", "sendshortcut", ", Return, "],
};
const MIC_MUTED_RESULT: ActionResult = {
  ok: false,
  code: "mic_muted",
  message: "Active microphone is muted — unmute before dictating",
};

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function clampNonNegativeMs(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return fallback;
}

function resolveDefaultCloudUsagePath(): string {
  const xdgConfigHome = process.env.XDG_CONFIG_HOME?.trim();
  const baseDir =
    xdgConfigHome && xdgConfigHome.length > 0
      ? xdgConfigHome
      : join(homedir(), ".config");
  return join(baseDir, "superwhisper", "cloud-usage.json");
}

function createInitialState(): SuperwhisperState {
  return {
    available: false,
    phase: "unavailable",
    ready: false,
    recordingSeconds: null,
    activeMicMuted: false,
    devices: [],
    cloudUsage: null,
    error: null,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePhase(raw: unknown): SuperwhisperPhase | undefined {
  if (typeof raw === "string") {
    switch (raw.trim().toLowerCase()) {
      case "idle":
        return "idle";
      case "recording":
        return "recording";
      case "working":
        return "working";
      case "complete":
        return "complete";
      case "init":
        return "init";
      case "unavailable":
        return "unavailable";
      default:
        return undefined;
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const normalized = normalizePhase(item);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

function formatCommandError(cmd: string[], res: CommandResult): string {
  const detail = res.stderr.trim() || res.stdout.trim();
  if (detail.length > 0) {
    return `${cmd[0] ?? "command"} failed (exit ${res.exitCode}): ${detail}`;
  }
  return `${cmd[0] ?? "command"} failed with exit code ${res.exitCode}`;
}

function clampPollInterval(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.min(MAX_POLL_INTERVAL_MS, Math.round(value)),
    );
  }
  return fallback;
}

/**
 * Parses `superwhisper status` JSON output:
 * `{ phase, ready, recording_seconds, workers: { asr: { backend } } }`.
 */
export function parseSuperwhisperStatus(
  stdout: string,
): ParsedSuperwhisperStatus | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;

  const phase = normalizePhase(parsed.phase);
  if (!phase) return null;

  const ready = typeof parsed.ready === "boolean" ? parsed.ready : false;

  const rawSeconds = parsed.recording_seconds;
  const recordingSeconds =
    typeof rawSeconds === "number" &&
    Number.isFinite(rawSeconds) &&
    rawSeconds >= 0
      ? rawSeconds
      : null;

  let backend: string | undefined;
  if (isPlainObject(parsed.workers) && isPlainObject(parsed.workers.asr)) {
    backend = nonEmptyString(parsed.workers.asr.backend);
  }
  if (!backend) {
    backend = nonEmptyString(parsed.backend);
  }

  return {
    phase,
    ready,
    recordingSeconds,
    ...(backend ? { backend } : {}),
  };
}

/**
 * Parses an NDJSON line from `superwhisper status --bar --extended`
 * (or the latest non-empty line when multiple lines are provided).
 */
export function parseSuperwhisperBarStatus(
  stdout: string,
): ParsedSuperwhisperBarStatus | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  const latest = lines[lines.length - 1]!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(latest);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed)) return null;

  const phase =
    normalizePhase(parsed.alt) ??
    normalizePhase(parsed.phase) ??
    normalizePhase(parsed.class);
  const model = nonEmptyString(parsed.model);
  const device = nonEmptyString(parsed.device);
  const backend = nonEmptyString(parsed.backend);

  if (!phase && !model && !device && !backend) {
    return null;
  }

  return {
    ...(phase ? { phase } : {}),
    ...(model ? { model } : {}),
    ...(device ? { device } : {}),
    ...(backend ? { backend } : {}),
  };
}

/**
 * Parses `superwhisper audio show` JSON output into non-ignored devices and
 * resolves the active microphone name, label, and mute flag from
 * `effectiveDevice` or `selected: true`.
 */
export function parseSuperwhisperAudioShow(
  stdout: string,
): ParsedSuperwhisperAudioShow | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.devices)) {
    return null;
  }

  const devices: SuperwhisperAudioDevice[] = [];
  for (const item of parsed.devices) {
    if (!isPlainObject(item)) continue;
    if (item.ignored === true) continue;

    const name = nonEmptyString(item.name);
    if (!name || name.startsWith("-")) continue;

    const label =
      nonEmptyString(item.label) ??
      nonEmptyString(item.description) ??
      name;

    let volume: string | undefined;
    if (typeof item.volume === "string") {
      volume = nonEmptyString(item.volume);
    } else if (typeof item.volume === "number" && Number.isFinite(item.volume)) {
      volume = String(item.volume);
    }

    devices.push({
      name,
      label,
      selected: item.selected === true,
      mute: item.mute === true,
      ...(volume ? { volume } : {}),
    });
  }

  const effectiveDevice = nonEmptyString(parsed.effectiveDevice);
  const systemDefault = nonEmptyString(parsed.systemDefault);

  const activeDevice =
    (effectiveDevice
      ? devices.find((d) => d.name === effectiveDevice)
      : undefined) ??
    devices.find((d) => d.selected) ??
    (systemDefault
      ? devices.find((d) => d.name === systemDefault)
      : undefined);

  const activeDeviceName = activeDevice?.name ?? effectiveDevice;
  const activeDeviceLabel = activeDevice?.label ?? effectiveDevice;
  const activeMicMuted = activeDevice ? activeDevice.mute : false;

  return {
    devices,
    ...(effectiveDevice ? { effectiveDevice } : {}),
    ...(systemDefault ? { systemDefault } : {}),
    ...(activeDeviceName ? { activeDeviceName } : {}),
    ...(activeDeviceLabel ? { activeDeviceLabel } : {}),
    activeMicMuted,
  };
}

/**
 * Parses Superwhisper's local `cloud-usage.json` snapshot without exposing
 * the `device` UUID or `nudged` fields.
 */
export function parseSuperwhisperCloudUsage(
  raw: string,
): SuperwhisperCloudUsage | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isPlainObject(parsed) || !isPlainObject(parsed.snapshot)) {
    return null;
  }

  const snapshot = parsed.snapshot;
  const rawUsed = snapshot.usedWords;
  const rawLimit = snapshot.wordLimit;
  if (
    typeof rawUsed !== "number" ||
    !Number.isFinite(rawUsed) ||
    rawUsed < 0 ||
    typeof rawLimit !== "number" ||
    !Number.isFinite(rawLimit) ||
    rawLimit <= 0
  ) {
    return null;
  }

  const usedWords = Math.floor(rawUsed);
  const wordLimit = Math.floor(rawLimit);
  if (wordLimit <= 0) {
    return null;
  }

  let resetsAt: string | null = null;
  const rawResetsAt = snapshot.resetsAt;
  if (
    typeof rawResetsAt === "number" &&
    Number.isFinite(rawResetsAt) &&
    rawResetsAt > 0
  ) {
    const ms = rawResetsAt < 1e12 ? rawResetsAt * 1000 : rawResetsAt;
    const date = new Date(ms);
    if (!Number.isNaN(date.getTime())) {
      resetsAt = date.toISOString();
    }
  }

  return {
    usedWords,
    wordLimit,
    resetsAt,
  };
}

function createBunSuperwhisperFollowStarter(): SuperwhisperFollowStarter {
  return (onLine, onExit) => {
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(SUPERWHISPER_FOLLOW_CMD, {
        stdout: "pipe",
        stderr: "ignore",
      });
    } catch {
      return null;
    }

    let stopped = false;
    const stdout =
      typeof proc.stdout === "object" && proc.stdout !== null
        ? proc.stdout
        : null;
    const reader = stdout ? stdout.getReader() : null;

    if (reader) {
      void (async () => {
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            buffer += decoder.decode(value, { stream: true });
            let newlineIdx = buffer.indexOf("\n");
            while (newlineIdx !== -1) {
              const line =
                newlineIdx <= MAX_FOLLOW_BUFFER_BYTES
                  ? buffer.slice(0, newlineIdx).trim()
                  : "";
              buffer = buffer.slice(newlineIdx + 1);
              if (line.length > 0 && !stopped) {
                onLine(line);
              }
              newlineIdx = buffer.indexOf("\n");
            }
            if (buffer.length > MAX_FOLLOW_BUFFER_BYTES) {
              buffer = "";
            }
          }
          buffer += decoder.decode();
          const tail = buffer.trim();
          if (tail.length > 0 && !stopped) {
            onLine(tail);
          }
        } catch {
          // Stream closed/cancelled during stop or daemon exit.
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Ignore lock release errors.
          }
        }
      })();
    }

    void proc.exited.finally(() => {
      if (!stopped) {
        onExit?.();
      }
    });

    return {
      stop() {
        if (stopped) return;
        stopped = true;
        try {
          void reader?.cancel().catch(() => {});
        } catch {
          // Ignore cancel errors.
        }
        try {
          proc.kill();
        } catch {
          // Process may have already exited.
        }
      },
    };
  };
}

export class SuperwhisperProvider implements WidgetProvider<SuperwhisperState> {
  public readonly id = "superwhisper";
  public readonly onDemand = true;

  private readonly runCommand: RunCommand;
  private readonly actionExecutor: Pick<ActionExecutor, "guardLocked" | "execute">;
  private readonly defaultPollIntervalMs: number;
  private readonly audioPollIntervalMs: number;
  private readonly statusReconcileIntervalMs: number;
  private readonly enableFollow: boolean;
  private readonly startFollow: SuperwhisperFollowStarter;
  private readonly sleep: SleepFn;
  private readonly autoEnterSettleMs: number;
  private readonly autoEnterTimeoutMs: number;
  private readonly now: () => number;
  private readonly cloudUsagePath: string;
  private readonly homeDir: string | undefined;

  private state: SuperwhisperState = createInitialState();
  private lastSerialized: string = JSON.stringify(this.state);
  private emitFn: ((state: SuperwhisperState) => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activePollIntervalMs: number;
  private consecutiveUnavailable = 0;
  private followHandle: SuperwhisperFollowHandle | null = null;
  private inflight: Promise<void> | null = null;
  private postActionRefreshRunning = false;
  private postActionRefreshQueued = false;
  private generation = 0;
  private pollSeq = 0;
  private followPhaseSeq = 0;
  private started = false;
  private active = true;
  private lastStatusPollMs: number | null = null;
  private lastAudioPollMs: number | null = null;
  private pendingAutoEnter = false;
  private autoEnterSawWorking = false;
  private autoEnterGen = 0;
  private autoEnterTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SuperwhisperProviderOptions = {}) {
    this.runCommand =
      options.runCommand ??
      createBunCommandRunner({
        timeoutMs: 3000,
        killOnTimeout: true,
      });
    this.actionExecutor =
      options.actionExecutor ??
      new ActionExecutor({ runCommand: this.runCommand });
    this.defaultPollIntervalMs = clampPollInterval(
      options.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
    );
    this.activePollIntervalMs = this.defaultPollIntervalMs;
    this.audioPollIntervalMs = clampNonNegativeMs(
      options.audioPollIntervalMs,
      DEFAULT_AUDIO_POLL_INTERVAL_MS,
    );
    this.statusReconcileIntervalMs = clampNonNegativeMs(
      options.statusReconcileIntervalMs,
      DEFAULT_STATUS_RECONCILE_INTERVAL_MS,
    );
    this.enableFollow = options.enableFollow !== false;
    this.startFollow =
      options.startFollow ?? createBunSuperwhisperFollowStarter();
    this.sleep = options.sleep ?? defaultSleep;
    this.autoEnterSettleMs = clampNonNegativeMs(
      options.autoEnterSettleMs,
      DEFAULT_AUTO_ENTER_SETTLE_MS,
    );
    this.autoEnterTimeoutMs = clampNonNegativeMs(
      options.autoEnterTimeoutMs,
      DEFAULT_AUTO_ENTER_TIMEOUT_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.cloudUsagePath =
      options.cloudUsagePath ?? resolveDefaultCloudUsagePath();
    this.homeDir = options.homeDir;
  }

  public getNextPollDelayMs(): number {
    if (this.consecutiveUnavailable <= 0) {
      return this.activePollIntervalMs;
    }
    const backoffMs = Math.min(
      UNAVAILABLE_BACKOFF_MAX_MS,
      UNAVAILABLE_BACKOFF_INITIAL_MS * 2 ** (this.consecutiveUnavailable - 1),
    );
    return Math.max(this.activePollIntervalMs, backoffMs);
  }

  public start(
    emit: (state: SuperwhisperState) => void,
    config: WidgetConfig,
  ): void {
    this.stop();
    this.started = true;
    this.emitFn = emit;
    this.consecutiveUnavailable = 0;
    this.lastStatusPollMs = null;
    this.lastAudioPollMs = null;

    const configuredInterval =
      config.options?.pollIntervalMs ?? config.options?.intervalMs;
    this.activePollIntervalMs = clampPollInterval(
      configuredInterval,
      this.defaultPollIntervalMs,
    );

    if (!this.active) {
      return;
    }

    const startGen = this.generation;
    if (this.enableFollow) {
      this.attachFollow(startGen);
    }

    void this.pollIfIdle(true).finally(() => {
      this.scheduleNextPoll(startGen);
    });
  }

  public stop(): void {
    this.started = false;
    this.generation += 1;
    this.postActionRefreshRunning = false;
    this.postActionRefreshQueued = false;
    this.consecutiveUnavailable = 0;
    this.lastStatusPollMs = null;
    this.lastAudioPollMs = null;
    this.disarmPendingAutoEnter();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.detachFollow();
    this.emitFn = null;
  }

  public setActive(active: boolean): void {
    if (this.active === active) {
      return;
    }
    this.active = active;

    if (!active) {
      this.pollSeq += 1;
      this.postActionRefreshRunning = false;
      this.postActionRefreshQueued = false;
      this.disarmPendingAutoEnter();
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.detachFollow();
      return;
    }

    if (!this.started) {
      return;
    }

    this.consecutiveUnavailable = 0;
    this.lastStatusPollMs = null;
    this.lastAudioPollMs = null;

    const startGen = this.generation;
    if (this.enableFollow) {
      this.attachFollow(startGen);
    }

    void this.runPoll(true).finally(() => {
      this.scheduleNextPoll(startGen);
    });
  }

  public snapshot(): SuperwhisperState {
    return structuredClone(this.state);
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    const startAutoEnterGen = this.autoEnterGen;
    const locked = await this.actionExecutor.guardLocked();
    if (locked) return locked;

    if (action === "sendEnter") {
      this.disarmPendingAutoEnter();
      return this.actionExecutor.execute(HYPRLAND_RETURN_ACTION);
    }

    const wasRecording = this.state.phase === "recording";
    const isStartingRecording =
      action === "start" || (action === "toggle" && !wasRecording);
    if (isStartingRecording && this.state.activeMicMuted === true) {
      return { ...MIC_MUTED_RESULT };
    }

    const resolved = this.buildActionCommand(action, payload, wasRecording);
    if ("error" in resolved) {
      return resolved.error;
    }

    const autoEnterRequested =
      isPlainObject(payload) && payload.autoEnter === true;
    const isStoppingAction =
      action === "stop" || (action === "toggle" && wasRecording);

    if (
      action === "cancel" ||
      isStartingRecording ||
      (isStoppingAction && !autoEnterRequested)
    ) {
      this.disarmPendingAutoEnter();
    }

    let armedGen: number | null = null;
    if (
      isStoppingAction &&
      autoEnterRequested &&
      this.autoEnterGen === startAutoEnterGen
    ) {
      this.armPendingAutoEnter();
      armedGen = this.autoEnterGen;
    }

    let res: CommandResult;
    try {
      res = await this.runCommand(resolved.cmd);
    } catch (err) {
      if (armedGen !== null && this.autoEnterGen === armedGen) {
        this.disarmPendingAutoEnter();
      }
      return {
        ok: false,
        code: "error",
        message: redactHomePath(
          err instanceof Error ? err.message : String(err),
          this.homeDir,
        ),
      };
    }

    if (res.exitCode !== 0) {
      if (armedGen !== null && this.autoEnterGen === armedGen) {
        this.disarmPendingAutoEnter();
      }
      return {
        ok: false,
        code: "error",
        message: redactHomePath(
          formatCommandError(resolved.cmd, res),
          this.homeDir,
        ),
        data: { exitCode: res.exitCode },
      };
    }

    this.applyOptimisticActionUpdate(action, payload);
    this.schedulePostActionRefresh();
    return {
      ok: true,
      code: "ok",
      data: this.snapshot(),
    };
  }

  private applyOptimisticActionUpdate(action: string, payload?: unknown): void {
    if (action === "unmuteMic") {
      const activeName = this.state.activeDeviceName;
      const devices = this.state.devices.map((device) => {
        if (
          (activeName && device.name === activeName) ||
          (!activeName && device.selected)
        ) {
          return { ...device, mute: false };
        }
        return device;
      });
      this.commitState({
        ...this.state,
        activeMicMuted: false,
        devices,
      });
      return;
    }

    if (
      action === "selectDevice" &&
      isPlainObject(payload) &&
      typeof payload.name === "string"
    ) {
      const matched = this.state.devices.find((d) => d.name === payload.name);
      if (!matched) return;
      const devices = this.state.devices.map((device) => ({
        ...device,
        selected: device.name === matched.name,
      }));
      this.commitState({
        ...this.state,
        activeDeviceName: matched.name,
        activeDeviceLabel: matched.label,
        activeMicMuted: matched.mute,
        devices,
      });
    }
  }

  private schedulePostActionRefresh(): void {
    if (!this.active) {
      return;
    }
    if (this.postActionRefreshRunning) {
      this.postActionRefreshQueued = true;
      this.pollSeq += 1;
      return;
    }
    this.postActionRefreshRunning = true;
    const gen = this.generation;
    void this.refreshNow()
      .catch(() => {})
      .finally(() => {
        if (gen !== this.generation) {
          return;
        }
        this.postActionRefreshRunning = false;
        if (this.postActionRefreshQueued && this.active) {
          this.postActionRefreshQueued = false;
          this.schedulePostActionRefresh();
        }
      });
  }

  public async refreshNow(): Promise<void> {
    return this.runPoll(true);
  }

  public async poll(force = false): Promise<void> {
    return this.runPoll(force);
  }

  private async runPoll(force: boolean): Promise<void> {
    const startGen = this.generation;
    const seq = ++this.pollSeq;
    const task = this.pollOnce(startGen, seq, force);
    this.inflight = task;
    try {
      await task;
    } finally {
      if (this.inflight === task) {
        this.inflight = null;
      }
    }
  }

  private armPendingAutoEnter(): void {
    this.disarmPendingAutoEnter();
    this.pendingAutoEnter = true;
    this.autoEnterSawWorking = this.state.phase === "working";
    const gen = this.autoEnterGen;
    if (this.autoEnterTimeoutMs > 0) {
      this.autoEnterTimer = setTimeout(() => {
        if (this.autoEnterGen === gen) {
          this.disarmPendingAutoEnter();
        }
      }, this.autoEnterTimeoutMs);
    }
  }

  private disarmPendingAutoEnter(): void {
    this.pendingAutoEnter = false;
    this.autoEnterSawWorking = false;
    this.autoEnterGen += 1;
    if (this.autoEnterTimer) {
      clearTimeout(this.autoEnterTimer);
      this.autoEnterTimer = null;
    }
  }

  private maybeTriggerAutoEnter(phase: SuperwhisperPhase): void {
    if (!this.pendingAutoEnter) return;
    if (
      phase === "unavailable" ||
      phase === "init" ||
      (this.autoEnterSawWorking && phase === "recording")
    ) {
      this.disarmPendingAutoEnter();
      return;
    }
    if (phase === "working") {
      this.autoEnterSawWorking = true;
      return;
    }
    const shouldFire =
      phase === "complete" || (this.autoEnterSawWorking && phase === "idle");
    if (!shouldFire) return;

    // One-shot disarm immediately and advance generation so concurrent stop()
    // calls or subsequent phase updates cannot re-arm or double-fire.
    this.pendingAutoEnter = false;
    this.autoEnterSawWorking = false;
    this.autoEnterGen += 1;
    if (this.autoEnterTimer) {
      clearTimeout(this.autoEnterTimer);
      this.autoEnterTimer = null;
    }

    const gen = this.autoEnterGen;
    const armedWhileStarted = this.started;

    void (async () => {
      if (this.autoEnterSettleMs > 0) {
        await this.sleep(this.autoEnterSettleMs);
      }
      if (gen !== this.autoEnterGen) return;
      if (armedWhileStarted && !this.started) return;

      const locked = await this.actionExecutor.guardLocked({ fresh: true });
      if (locked) return;
      if (gen !== this.autoEnterGen) return;
      if (armedWhileStarted && !this.started) return;

      await this.actionExecutor.execute(HYPRLAND_RETURN_ACTION, {
        freshLockCheck: true,
      });
    })().catch(() => {
      // Best-effort background Enter dispatch; never crash Bridge.
    });
  }

  private buildActionCommand(
    action: string,
    payload: unknown,
    wasRecording: boolean,
  ): { cmd: string[] } | { error: ActionResult } {
    switch (action) {
      case "toggle":
        return {
          cmd: ["superwhisper", wasRecording ? "stop" : "start"],
        };
      case "start":
      case "stop":
      case "cancel":
        return { cmd: ["superwhisper", action] };
      case "selectDevice": {
        const rawName = isPlainObject(payload) ? payload.name : undefined;
        if (typeof rawName !== "string" || rawName.length === 0) {
          return {
            error: {
              ok: false,
              code: "invalid_action",
              message:
                'superwhisper "selectDevice" requires payload.name matching an available device',
            },
          };
        }
        const matched = this.state.devices.find((d) => d.name === rawName);
        if (!matched) {
          return {
            error: {
              ok: false,
              code: "invalid_action",
              message: `superwhisper device "${rawName}" is not in the current audio device allowlist`,
            },
          };
        }
        return { cmd: ["superwhisper", "audio", "select", matched.name] };
      }
      case "unmuteMic":
        return { cmd: WPCTL_UNMUTE_MIC_CMD };
      default:
        return {
          error: {
            ok: false,
            code: "invalid_action",
            message: `superwhisper does not support action "${action}"`,
          },
        };
    }
  }

  private attachFollow(startGen: number): void {
    if (this.followHandle || startGen !== this.generation || !this.active) {
      return;
    }
    try {
      const handle = this.startFollow(
        (line) => this.handleFollowLine(line, startGen),
        () => {
          if (startGen === this.generation) {
            this.followHandle = null;
          }
        },
      );
      if (startGen !== this.generation || !this.active) {
        handle?.stop();
        return;
      }
      this.followHandle = handle;
    } catch {
      this.followHandle = null;
    }
  }

  private detachFollow(): void {
    if (!this.followHandle) return;
    try {
      this.followHandle.stop();
    } catch {
      // Ignore teardown errors from follow child process.
    }
    this.followHandle = null;
  }

  private handleFollowLine(line: string, startGen: number): void {
    if (startGen !== this.generation || !this.active) return;
    const parsed = parseSuperwhisperBarStatus(line);
    if (!parsed) return;

    if (parsed.phase !== undefined) {
      this.followPhaseSeq += 1;
    }

    const nextPhase = parsed.phase ?? this.state.phase;
    const available = nextPhase !== "unavailable";
    const ready =
      nextPhase === "unavailable" || nextPhase === "init"
        ? false
        : parsed.phase !== undefined
          ? true
          : this.state.ready;
    const recordingSeconds =
      nextPhase === "recording"
        ? this.state.phase === "recording"
          ? this.state.recordingSeconds
          : 0
        : null;

    const model = parsed.model ?? this.state.model;
    const backend = parsed.backend ?? this.state.backend;
    const transitionedToFinished =
      (nextPhase === "complete" || nextPhase === "idle") &&
      nextPhase !== this.state.phase;
    const cloudUsage = transitionedToFinished
      ? this.readCloudUsage()
      : this.state.cloudUsage;

    const nextState: SuperwhisperState = {
      available,
      phase: nextPhase,
      ready,
      recordingSeconds,
      ...(model ? { model } : {}),
      ...(backend ? { backend } : {}),
      ...(this.state.activeDeviceName
        ? { activeDeviceName: this.state.activeDeviceName }
        : {}),
      ...(this.state.activeDeviceLabel
        ? { activeDeviceLabel: this.state.activeDeviceLabel }
        : {}),
      activeMicMuted: this.state.activeMicMuted,
      devices: this.state.devices,
      cloudUsage,
      error: available ? null : this.state.error ?? null,
    };

    if (available && this.consecutiveUnavailable > 0) {
      this.consecutiveUnavailable = 0;
      this.scheduleNextPoll(startGen);
    }

    this.commitState(nextState);
  }

  private scheduleNextPoll(startGen: number): void {
    if (startGen !== this.generation || !this.emitFn || !this.active) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const delayMs = this.getNextPollDelayMs();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (startGen !== this.generation || !this.emitFn || !this.active) return;
      void this.pollIfIdle(false).finally(() => {
        this.scheduleNextPoll(startGen);
      });
    }, delayMs);
  }

  private pollIfIdle(force: boolean): Promise<void> {
    if (this.inflight) return this.inflight;
    return this.runPoll(force);
  }

  private readCloudUsage(): SuperwhisperCloudUsage | null {
    try {
      return parseSuperwhisperCloudUsage(
        readFileSync(this.cloudUsagePath, "utf8"),
      );
    } catch {
      return null;
    }
  }

  private async safeRun(cmd: string[]): Promise<CommandResult | null> {
    try {
      return await this.runCommand(cmd);
    } catch {
      return null;
    }
  }

  private async pollOnce(
    startGen: number,
    seq: number,
    force: boolean,
  ): Promise<void> {
    if (startGen !== this.generation || seq !== this.pollSeq || !this.active) {
      return;
    }

    const currentNow = this.now();
    const followActive =
      this.followHandle !== null && this.state.available === true;

    const shouldPollStatus =
      !followActive ||
      force ||
      this.lastStatusPollMs === null ||
      currentNow - this.lastStatusPollMs >= this.statusReconcileIntervalMs;
    const shouldPollBar = !followActive;
    const shouldPollAudio =
      !followActive ||
      force ||
      this.lastAudioPollMs === null ||
      currentNow - this.lastAudioPollMs >= this.audioPollIntervalMs;

    if (!shouldPollStatus && !shouldPollBar && !shouldPollAudio) {
      return;
    }

    const startFollowPhaseSeq = this.followPhaseSeq;
    let statusRes: CommandResult | null = null;
    let barRes: CommandResult | null = null;
    let audioRes: CommandResult | null = null;

    if (!followActive) {
      statusRes = await this.safeRun(SUPERWHISPER_STATUS_CMD);

      if (startGen !== this.generation || seq !== this.pollSeq || !this.active) {
        return;
      }
      this.lastStatusPollMs = currentNow;

      // Fast-fail when the superwhisper binary is missing so we avoid spawning
      // extra failing child processes on hosts without Superwhisper installed.
      if (statusRes?.exitCode !== 127) {
        [barRes, audioRes] = await Promise.all([
          this.safeRun(SUPERWHISPER_BAR_CMD),
          this.safeRun(SUPERWHISPER_AUDIO_SHOW_CMD),
        ]);
        if (
          startGen !== this.generation ||
          seq !== this.pollSeq ||
          !this.active
        ) {
          return;
        }
        this.lastAudioPollMs = currentNow;
      }
    } else {
      [statusRes, audioRes] = await Promise.all([
        shouldPollStatus
          ? this.safeRun(SUPERWHISPER_STATUS_CMD)
          : Promise.resolve(null),
        shouldPollAudio
          ? this.safeRun(SUPERWHISPER_AUDIO_SHOW_CMD)
          : Promise.resolve(null),
      ]);

      if (startGen !== this.generation || seq !== this.pollSeq || !this.active) {
        return;
      }
      if (shouldPollStatus) {
        this.lastStatusPollMs = currentNow;
      }
      if (shouldPollAudio) {
        this.lastAudioPollMs = currentNow;
      }
    }

    const parsedStatus =
      statusRes && statusRes.exitCode === 0
        ? parseSuperwhisperStatus(statusRes.stdout)
        : null;
    const parsedBar =
      barRes && barRes.exitCode === 0
        ? parseSuperwhisperBarStatus(barRes.stdout)
        : null;
    const parsedAudio =
      audioRes && audioRes.exitCode === 0
        ? parseSuperwhisperAudioShow(audioRes.stdout)
        : null;

    if (!shouldPollStatus) {
      if (!parsedAudio) {
        return;
      }
      const nextState: SuperwhisperState = {
        available: this.state.available,
        phase: this.state.phase,
        ready: this.state.ready,
        recordingSeconds: this.state.recordingSeconds,
        ...(this.state.model ? { model: this.state.model } : {}),
        ...(this.state.backend ? { backend: this.state.backend } : {}),
        ...(parsedAudio.activeDeviceName
          ? { activeDeviceName: parsedAudio.activeDeviceName }
          : {}),
        ...(parsedAudio.activeDeviceLabel
          ? { activeDeviceLabel: parsedAudio.activeDeviceLabel }
          : {}),
        activeMicMuted: parsedAudio.activeMicMuted,
        devices: parsedAudio.devices,
        cloudUsage: this.state.cloudUsage,
        error: this.state.error ?? null,
      };
      this.commitState(nextState);
      return;
    }

    const fallbackPhase =
      parsedBar?.phase && parsedBar.phase !== "unavailable"
        ? parsedBar.phase
        : undefined;
    const followPhaseAdvanced = this.followPhaseSeq !== startFollowPhaseSeq;

    let nextState: SuperwhisperState;
    if (parsedStatus || fallbackPhase) {
      const phase = followPhaseAdvanced
        ? this.state.phase
        : (parsedStatus?.phase ?? fallbackPhase ?? "unavailable");
      const available = followPhaseAdvanced
        ? this.state.available
        : phase !== "unavailable";
      const ready = followPhaseAdvanced
        ? this.state.ready
        : parsedStatus
          ? parsedStatus.ready
          : available && phase !== "init";
      const recordingSeconds = followPhaseAdvanced
        ? this.state.recordingSeconds
        : parsedStatus
          ? parsedStatus.recordingSeconds
          : null;
      const model = followPhaseAdvanced
        ? (this.state.model ?? parsedBar?.model)
        : (parsedBar?.model ?? this.state.model);
      const backend = followPhaseAdvanced
        ? (this.state.backend ?? parsedStatus?.backend ?? parsedBar?.backend)
        : (parsedStatus?.backend ?? parsedBar?.backend ?? this.state.backend);
      const devices = parsedAudio ? parsedAudio.devices : this.state.devices;
      const activeDeviceName = parsedAudio
        ? (parsedAudio.activeDeviceName ?? parsedBar?.device)
        : (this.state.activeDeviceName ?? parsedBar?.device);
      const activeDeviceLabel = parsedAudio
        ? (parsedAudio.activeDeviceLabel ?? parsedBar?.device)
        : (this.state.activeDeviceLabel ?? parsedBar?.device);
      const activeMicMuted = parsedAudio
        ? parsedAudio.activeMicMuted
        : this.state.activeMicMuted;

      nextState = {
        available,
        phase,
        ready,
        recordingSeconds,
        ...(model ? { model } : {}),
        ...(backend ? { backend } : {}),
        ...(activeDeviceName ? { activeDeviceName } : {}),
        ...(activeDeviceLabel ? { activeDeviceLabel } : {}),
        activeMicMuted,
        devices,
        cloudUsage: this.readCloudUsage(),
        error: available ? null : (this.state.error ?? null),
      };

      if (available) {
        this.consecutiveUnavailable = 0;
        if (
          this.enableFollow &&
          this.emitFn &&
          this.active &&
          !this.followHandle
        ) {
          this.attachFollow(startGen);
        }
      } else {
        this.consecutiveUnavailable += 1;
      }
    } else if (followPhaseAdvanced) {
      const devices = parsedAudio ? parsedAudio.devices : this.state.devices;
      const activeDeviceName = parsedAudio
        ? parsedAudio.activeDeviceName
        : this.state.activeDeviceName;
      const activeDeviceLabel = parsedAudio
        ? parsedAudio.activeDeviceLabel
        : this.state.activeDeviceLabel;
      const activeMicMuted = parsedAudio
        ? parsedAudio.activeMicMuted
        : this.state.activeMicMuted;

      nextState = {
        ...this.state,
        ...(activeDeviceName ? { activeDeviceName } : {}),
        ...(activeDeviceLabel ? { activeDeviceLabel } : {}),
        activeMicMuted,
        devices,
      };
    } else {
      this.consecutiveUnavailable += 1;
      const rawErrorDetail =
        statusRes?.stderr.trim() ||
        statusRes?.stdout.trim() ||
        barRes?.stderr.trim() ||
        null;
      const errorDetail = rawErrorDetail
        ? redactHomePath(rawErrorDetail, this.homeDir)
        : null;
      const devices = parsedAudio ? parsedAudio.devices : this.state.devices;
      const activeDeviceName = parsedAudio
        ? parsedAudio.activeDeviceName
        : this.state.activeDeviceName;
      const activeDeviceLabel = parsedAudio
        ? parsedAudio.activeDeviceLabel
        : this.state.activeDeviceLabel;
      const activeMicMuted = parsedAudio
        ? parsedAudio.activeMicMuted
        : this.state.activeMicMuted;

      nextState = {
        available: false,
        phase: "unavailable",
        ready: false,
        recordingSeconds: null,
        ...(activeDeviceName ? { activeDeviceName } : {}),
        ...(activeDeviceLabel ? { activeDeviceLabel } : {}),
        activeMicMuted,
        devices,
        cloudUsage: null,
        error: errorDetail,
      };
    }

    this.commitState(nextState);
  }

  private commitState(nextState: SuperwhisperState): void {
    const serialized = JSON.stringify(nextState);
    if (serialized !== this.lastSerialized) {
      this.lastSerialized = serialized;
      this.state = nextState;
      this.emitFn?.(this.snapshot());
    }
    this.maybeTriggerAutoEnter(nextState.phase);
  }
}

export function createSuperwhisperProvider(
  options: SuperwhisperProviderOptions = {},
): SuperwhisperProvider {
  return new SuperwhisperProvider(options);
}
