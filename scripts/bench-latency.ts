#!/usr/bin/env bun
/**
 * Read-only latency benchmark for OmaSlate Bridge hot paths.
 *
 * Strictly read-only: never sends keystrokes or mutating desktop commands.
 * Defaults to ws://127.0.0.1:8765/ws; pass `--url <ws-url>` to override.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  createBunCommandRunner,
  createFastHyprlockProbe,
  type RunCommand,
} from "../src/bridge/action-executor.ts";
import {
  createHyprlandIpcExecutor,
  resolveHyprlandSocketPaths,
} from "../src/bridge/hyprland-ipc.ts";
import { createT3LiveProvider } from "../src/bridge/widgets/t3-live.ts";
import type { ServerMessage } from "../src/shared/types.ts";

const SAMPLES = 20;
const DEFAULT_WS_URL = "ws://127.0.0.1:8765/ws";
const WS_CONNECT_TIMEOUT_MS = 1500;
const WS_PONG_TIMEOUT_MS = 1500;

interface BenchRow {
  metric: string;
  p50: string;
  p95: string;
  notes: string;
}

function parseWsUrl(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--url" && argv[i + 1]) {
      return argv[i + 1]!;
    }
    if (arg.startsWith("--url=")) {
      const value = arg.slice("--url=".length).trim();
      if (value.length > 0) return value;
    }
  }
  return DEFAULT_WS_URL;
}

function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx]!;
}

function formatMs(ms: number): string {
  if (ms < 0.1) return `${ms.toFixed(3)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function summarize(
  metric: string,
  samples: readonly number[],
  notes: string,
): BenchRow {
  return {
    metric,
    p50: formatMs(percentile(samples, 50)),
    p95: formatMs(percentile(samples, 95)),
    notes,
  };
}

function skipped(metric: string, reason: string): BenchRow {
  return {
    metric,
    p50: "skipped",
    p95: "skipped",
    notes: reason,
  };
}

async function benchWsPingPong(wsUrl: string): Promise<BenchRow> {
  const metric = "WS ping/pong RTT";
  let ws: WebSocket;
  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    return skipped(
      metric,
      `invalid URL (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("connect timeout"));
      }, WS_CONNECT_TIMEOUT_MS);

      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("bridge offline"));
        },
        { once: true },
      );
      ws.addEventListener(
        "close",
        () => {
          clearTimeout(timer);
          reject(new Error("connection closed"));
        },
        { once: true },
      );
    });
  } catch (err) {
    try {
      ws.close();
    } catch {
      // Ignore close error.
    }
    return skipped(
      metric,
      err instanceof Error ? err.message : "bridge offline",
    );
  }

  let pendingResolve: ((msg: ServerMessage) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;

  ws.addEventListener("message", (event) => {
    let parsed: ServerMessage;
    try {
      parsed = JSON.parse(String(event.data)) as ServerMessage;
    } catch {
      return;
    }
    if (parsed.type === "pong" || parsed.type === "error") {
      const cb = pendingResolve;
      pendingResolve = null;
      pendingReject = null;
      cb?.(parsed);
    }
  });

  ws.addEventListener("close", () => {
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    rej?.(new Error("socket closed"));
  });

  const samples: number[] = [];
  try {
    for (let i = 0; i < SAMPLES; i++) {
      const clientTime = performance.now();
      const response = await new Promise<ServerMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingResolve = null;
          pendingReject = null;
          reject(new Error("pong timeout"));
        }, WS_PONG_TIMEOUT_MS);

        pendingResolve = (msg) => {
          clearTimeout(timer);
          resolve(msg);
        };
        pendingReject = (err) => {
          clearTimeout(timer);
          reject(err);
        };

        ws.send(JSON.stringify({ type: "ping", clientTime }));
      });

      if (response.type !== "pong") {
        return skipped(metric, "bridge does not support ping/pong yet");
      }
      samples.push(performance.now() - clientTime);
    }
    return summarize(metric, samples, `n=${SAMPLES} (${wsUrl})`);
  } catch (err) {
    return skipped(
      metric,
      err instanceof Error ? err.message : "ping/pong failed",
    );
  } finally {
    try {
      ws.close();
    } catch {
      // Ignore close error.
    }
  }
}

async function benchLockProbe(): Promise<BenchRow[]> {
  const coldProbe = createFastHyprlockProbe({ cacheTtlMs: 0 });
  const coldSamples: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    await coldProbe();
    coldSamples.push(performance.now() - t0);
  }

  const warmProbe = createFastHyprlockProbe({ cacheTtlMs: 150 });
  await warmProbe();
  const warmSamples: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    await warmProbe();
    warmSamples.push(performance.now() - t0);
  }

  return [
    summarize("Lock probe (cold /proc)", coldSamples, `n=${SAMPLES}, uncached`),
    summarize(
      "Lock probe (warm cache)",
      warmSamples,
      `n=${SAMPLES}, 150ms TTL`,
    ),
  ];
}

async function benchHyprlandIpc(): Promise<BenchRow[]> {
  const ipcMetric = "Hyprland IPC (.socket.sock)";
  const cliMetric = "Hyprland CLI (hyprctl)";

  const { socket1 } = resolveHyprlandSocketPaths();
  if (!socket1 || !existsSync(socket1)) {
    return [
      skipped(ipcMetric, "Hyprland not running"),
      skipped(cliMetric, "Hyprland not running"),
    ];
  }

  const ipc = createHyprlandIpcExecutor({ socket1Path: socket1, timeoutMs: 2000 });
  const runCommand = createBunCommandRunner({
    timeoutMs: 2000,
    killOnTimeout: true,
  });

  const ipcSamples: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    const res = await ipc(["version"]);
    if (!res || res.exitCode !== 0) {
      return [
        skipped(ipcMetric, "socket1 version query failed"),
        skipped(cliMetric, "skipped with socket1"),
      ];
    }
    ipcSamples.push(performance.now() - t0);
  }

  const cliSamples: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const t0 = performance.now();
    const res = await runCommand(["hyprctl", "version"]);
    if (res.exitCode !== 0) {
      return [
        summarize(ipcMetric, ipcSamples, `n=${SAMPLES}, version`),
        skipped(cliMetric, `hyprctl failed (exit ${res.exitCode})`),
      ];
    }
    cliSamples.push(performance.now() - t0);
  }

  return [
    summarize(ipcMetric, ipcSamples, `n=${SAMPLES}, version`),
    summarize(cliMetric, cliSamples, `n=${SAMPLES}, version`),
  ];
}

async function benchT3LivePoll(): Promise<BenchRow[]> {
  const coldMetric = "T3Live poll (cold query)";
  const warmMetric = "T3Live poll (warm PRAGMA)";

  const t3Home = process.env.T3CODE_HOME?.trim() || join(homedir(), ".t3");
  const dataDir = join(t3Home, "userdata");
  const dbPath = join(dataDir, "statev2.sqlite");

  if (!existsSync(dbPath)) {
    return [
      skipped(coldMetric, "local T3 DB not found"),
      skipped(warmMetric, "local T3 DB not found"),
    ];
  }

  const noopRunCommand: RunCommand = async () => ({
    exitCode: 1,
    stdout: "",
    stderr: "read-only benchmark",
  });
  const actionExecutor = new ActionExecutor({
    runCommand: noopRunCommand,
    isLocked: async () => false,
  });

  const coldSamples: number[] = [];
  for (let i = 0; i < SAMPLES; i++) {
    const provider = createT3LiveProvider({
      dataDir,
      dbPath,
      runCommand: noopRunCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
    });
    try {
      const t0 = performance.now();
      provider.start(() => {}, { id: "t3-live", options: { pollIntervalMs: 60_000 } });
      coldSamples.push(performance.now() - t0);
    } finally {
      provider.stop();
    }
  }

  const warmSamples: number[] = [];
  const warmProvider = createT3LiveProvider({
    dataDir,
    dbPath,
    runCommand: noopRunCommand,
    actionExecutor,
    pollIntervalMs: 60_000,
  });
  try {
    warmProvider.start(() => {}, {
      id: "t3-live",
      options: { pollIntervalMs: 60_000 },
    });
    for (let i = 0; i < SAMPLES; i++) {
      const t0 = performance.now();
      warmProvider.poll();
      warmSamples.push(performance.now() - t0);
    }
  } finally {
    warmProvider.stop();
  }

  return [
    summarize(coldMetric, coldSamples, `n=${SAMPLES}, read-only SQLite`),
    summarize(warmMetric, warmSamples, `n=${SAMPLES}, PRAGMA data_version`),
  ];
}

function printTable(rows: readonly BenchRow[]): void {
  const headers = {
    metric: "Benchmark",
    p50: "p50",
    p95: "p95",
    notes: "Notes",
  };
  const metricWidth = Math.max(
    headers.metric.length,
    ...rows.map((r) => r.metric.length),
  );
  const p50Width = Math.max(
    headers.p50.length,
    ...rows.map((r) => r.p50.length),
  );
  const p95Width = Math.max(
    headers.p95.length,
    ...rows.map((r) => r.p95.length),
  );

  const line = (r: BenchRow) =>
    `${r.metric.padEnd(metricWidth)}  ${r.p50.padStart(p50Width)}  ${r.p95.padStart(p95Width)}  ${r.notes}`;

  console.log("");
  console.log(line(headers));
  console.log(
    `${"-".repeat(metricWidth)}  ${"-".repeat(p50Width)}  ${"-".repeat(p95Width)}  ${"-".repeat(24)}`,
  );
  for (const row of rows) {
    console.log(line(row));
  }
  console.log("");
}

async function main(): Promise<void> {
  const wsUrl = parseWsUrl(process.argv.slice(2));
  const rows: BenchRow[] = [];

  rows.push(await benchWsPingPong(wsUrl));
  rows.push(...(await benchLockProbe()));
  rows.push(...(await benchHyprlandIpc()));
  rows.push(...(await benchT3LivePoll()));

  printTable(rows);
}

await main();
