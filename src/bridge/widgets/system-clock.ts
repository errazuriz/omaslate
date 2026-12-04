import { readFileSync } from "node:fs";
import type {
  ActionResult,
  SystemClockState,
  WidgetConfig,
  WidgetId,
  WidgetProvider,
} from "../../shared/types.ts";

interface CpuSample {
  idle: number;
  total: number;
}

function readCpuSample(): CpuSample | null {
  try {
    const content = readFileSync("/proc/stat", "utf8");
    const firstLine = content.split("\n", 1)[0];
    if (!firstLine || !firstLine.startsWith("cpu ")) return null;
    const parts = firstLine
      .trim()
      .split(/\s+/)
      .slice(1, 9)
      .map((n) => Number.parseInt(n, 10));
    if (parts.length < 4 || parts.some((n) => Number.isNaN(n))) return null;
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
    const total = parts.reduce((acc, v) => acc + v, 0);
    return { idle, total };
  } catch {
    return null;
  }
}

function readMemoryStats(): {
  memPercent: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
} {
  try {
    const content = readFileSync("/proc/meminfo", "utf8");
    let totalKb: number | null = null;
    let availKb: number | null = null;
    let freeKb: number | null = null;

    for (const line of content.split("\n")) {
      if (line.startsWith("MemTotal:")) {
        totalKb = Number.parseInt(line.replace(/[^\d]/g, ""), 10);
      } else if (line.startsWith("MemAvailable:")) {
        availKb = Number.parseInt(line.replace(/[^\d]/g, ""), 10);
      } else if (line.startsWith("MemFree:")) {
        freeKb = Number.parseInt(line.replace(/[^\d]/g, ""), 10);
      }
      if (totalKb !== null && availKb !== null) break;
    }

    const effectiveAvail = availKb ?? freeKb;
    if (!totalKb || effectiveAvail === null || totalKb <= 0) {
      return { memPercent: null, memUsedMb: null, memTotalMb: null };
    }

    const usedKb = Math.max(0, totalKb - effectiveAvail);
    return {
      memPercent: Math.round((usedKb / totalKb) * 100),
      memUsedMb: Math.round(usedKb / 1024),
      memTotalMb: Math.round(totalKb / 1024),
    };
  } catch {
    return { memPercent: null, memUsedMb: null, memTotalMb: null };
  }
}

export interface SystemClockProviderOptions {
  id?: WidgetId;
  intervalMs?: number;
  now?: () => number;
  setIntervalFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

function nowSecondsIso(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sameState(a: SystemClockState, b: SystemClockState): boolean {
  return (
    a.timestamp === b.timestamp &&
    a.cpuPercent === b.cpuPercent &&
    a.memPercent === b.memPercent &&
    a.memUsedMb === b.memUsedMb &&
    a.memTotalMb === b.memTotalMb
  );
}

export class SystemClockProvider implements WidgetProvider<SystemClockState> {
  public readonly id: WidgetId;

  private readonly defaultIntervalMs: number;
  private readonly now: () => number;
  private readonly setIntervalFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (
    id: ReturnType<typeof setInterval>,
  ) => void;

  private timer: ReturnType<typeof setInterval> | null = null;
  private emitFn: ((state: SystemClockState) => void) | null = null;
  private prevCpu: CpuSample | null = null;
  private started = false;
  private active = true;
  private intervalMs: number;
  private state: SystemClockState;

  constructor(options: SystemClockProviderOptions = {}) {
    this.id = options.id ?? "system-clock";
    this.defaultIntervalMs =
      typeof options.intervalMs === "number" &&
      Number.isFinite(options.intervalMs) &&
      options.intervalMs > 0
        ? Math.round(options.intervalMs)
        : 2000;
    this.intervalMs = this.defaultIntervalMs;
    this.now = options.now ?? (() => Date.now());
    this.setIntervalFn =
      options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((id) => clearInterval(id));
    this.state = {
      timestamp: nowSecondsIso(this.now()),
      cpuPercent: null,
      memPercent: null,
      memUsedMb: null,
      memTotalMb: null,
    };
  }

  public start(
    emit: (state: SystemClockState) => void,
    config: WidgetConfig,
  ): void {
    this.stop();
    this.emitFn = emit;
    this.started = true;
    this.active = true;
    this.prevCpu = readCpuSample();

    const mem = readMemoryStats();
    this.state = {
      timestamp: nowSecondsIso(this.now()),
      cpuPercent: null,
      ...mem,
    };

    const rawInterval = config.options?.intervalMs;
    this.intervalMs =
      typeof rawInterval === "number" && Number.isFinite(rawInterval)
        ? Math.max(500, Math.min(60_000, Math.round(rawInterval)))
        : this.defaultIntervalMs;

    this.timer = this.setIntervalFn(() => {
      this.sampleAndEmit();
    }, this.intervalMs);
  }

  public stop(): void {
    this.started = false;
    this.active = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    this.emitFn = null;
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

    this.sampleAndEmit(true);
    this.timer = this.setIntervalFn(() => {
      this.sampleAndEmit();
    }, this.intervalMs);
  }

  public snapshot(): SystemClockState {
    return { ...this.state };
  }

  public async execute(action: string): Promise<ActionResult> {
    if (action === "refresh") {
      this.sampleAndEmit(true);
      return { ok: true, code: "ok", data: this.snapshot() };
    }
    return {
      ok: false,
      code: "invalid_action",
      message: `${this.id} does not support action "${action}"`,
    };
  }

  private sampleAndEmit(force = false): void {
    const nextCpu = readCpuSample();
    let cpuPercent = this.state.cpuPercent;

    if (nextCpu && this.prevCpu) {
      const totalDelta = nextCpu.total - this.prevCpu.total;
      const idleDelta = nextCpu.idle - this.prevCpu.idle;
      if (totalDelta > 0) {
        const busyRatio = Math.max(
          0,
          Math.min(1, (totalDelta - idleDelta) / totalDelta),
        );
        cpuPercent = Math.round(busyRatio * 100);
      }
    }
    if (nextCpu) {
      this.prevCpu = nextCpu;
    }

    const mem = readMemoryStats();
    const nextState: SystemClockState = {
      timestamp: nowSecondsIso(this.now()),
      cpuPercent,
      ...mem,
    };

    if (force || !sameState(this.state, nextState)) {
      this.state = nextState;
      this.emitFn?.(this.snapshot());
    }
  }
}

export function createSystemClockProvider(
  options: SystemClockProviderOptions = {},
): SystemClockProvider {
  return new SystemClockProvider(options);
}
