import type { ActionTiming } from "../shared/types.ts";

export interface LatencySample {
  target: string;
  action: string;
  rttMs: number;
  netMs: number | null;
  bridgeMs: number | null;
  lockMs: number | null;
  execMs: number | null;
  ok: boolean;
  at: number;
}

export interface LatencyPercentileSummary {
  p50: number | null;
  p95: number | null;
}

export interface LatencySnapshot {
  sampleCount: number;
  lastPingMs: number | null;
  lastPingAt: number | null;
  ping: LatencyPercentileSummary;
  rtt: LatencyPercentileSummary;
  net: LatencyPercentileSummary;
  bridge: LatencyPercentileSummary;
  lock: LatencyPercentileSummary;
  exec: LatencyPercentileSummary;
  recent: LatencySample[];
}

export interface RecordActionInput {
  target: string;
  action: string;
  rttMs: number;
  timing?: ActionTiming;
  ok: boolean;
  at?: number;
}

const DEFAULT_MAX_SAMPLES = 30;
const RECENT_LIMIT = 5;

export function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 100) / 100;
}

export function computePercentile(
  values: readonly number[],
  percentile: number,
): number | null {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length === 0) return null;

  finite.sort((a, b) => a - b);
  const clampedP = Math.max(0, Math.min(100, percentile));
  const idx =
    clampedP <= 0
      ? 0
      : Math.min(
          finite.length - 1,
          Math.max(0, Math.ceil((clampedP / 100) * finite.length) - 1),
        );
  return roundMs(finite[idx]!);
}

export function formatLatencyMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return "—";
  }
  const safe = Math.max(0, ms);
  if (safe >= 100) {
    return `${Math.round(safe)} ms`;
  }
  return `${safe.toFixed(1)} ms`;
}

function summarize(values: readonly number[]): LatencyPercentileSummary {
  return {
    p50: computePercentile(values, 50),
    p95: computePercentile(values, 95),
  };
}

export class LatencyTracker {
  private readonly maxSamples: number;
  private readonly samples: LatencySample[] = [];
  private readonly pingSamples: number[] = [];
  private lastPingMs: number | null = null;
  private lastPingAt: number | null = null;

  constructor(maxSamples = DEFAULT_MAX_SAMPLES) {
    this.maxSamples =
      Number.isFinite(maxSamples) && maxSamples >= 1
        ? Math.floor(maxSamples)
        : DEFAULT_MAX_SAMPLES;
  }

  public recordAction(input: RecordActionInput): LatencySample {
    const rttMs = roundMs(input.rttMs);
    const bridgeMs =
      input.timing && Number.isFinite(input.timing.bridgeMs)
        ? roundMs(input.timing.bridgeMs)
        : null;
    const lockMs =
      input.timing?.lockMs !== undefined && Number.isFinite(input.timing.lockMs)
        ? roundMs(input.timing.lockMs)
        : null;
    const execMs =
      input.timing?.execMs !== undefined && Number.isFinite(input.timing.execMs)
        ? roundMs(input.timing.execMs)
        : null;
    const netMs =
      bridgeMs !== null ? Math.max(0, roundMs(rttMs - bridgeMs)) : null;

    const sample: LatencySample = {
      target: input.target,
      action: input.action,
      rttMs,
      netMs,
      bridgeMs,
      lockMs,
      execMs,
      ok: input.ok,
      at: input.at ?? Date.now(),
    };

    if (this.samples.length >= this.maxSamples) {
      this.samples.shift();
    }
    this.samples.push(sample);
    return sample;
  }

  public recordPing(rttMs: number, at?: number): number {
    const rounded = roundMs(rttMs);
    this.lastPingMs = rounded;
    this.lastPingAt = at ?? Date.now();
    if (this.pingSamples.length >= this.maxSamples) {
      this.pingSamples.shift();
    }
    this.pingSamples.push(rounded);
    return rounded;
  }

  public snapshot(): LatencySnapshot {
    const rttValues: number[] = [];
    const netValues: number[] = [];
    const bridgeValues: number[] = [];
    const lockValues: number[] = [];
    const execValues: number[] = [];

    for (const sample of this.samples) {
      rttValues.push(sample.rttMs);
      if (sample.netMs !== null) netValues.push(sample.netMs);
      if (sample.bridgeMs !== null) bridgeValues.push(sample.bridgeMs);
      if (sample.lockMs !== null) lockValues.push(sample.lockMs);
      if (sample.execMs !== null) execValues.push(sample.execMs);
    }

    return {
      sampleCount: this.samples.length,
      lastPingMs: this.lastPingMs,
      lastPingAt: this.lastPingAt,
      ping: summarize(this.pingSamples),
      rtt: summarize(rttValues),
      net: summarize(netValues),
      bridge: summarize(bridgeValues),
      lock: summarize(lockValues),
      exec: summarize(execValues),
      recent: this.samples.slice(-RECENT_LIMIT).reverse(),
    };
  }
}
