import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionExecutor,
  createFastHyprlockProbe,
  type CommandResult,
  type RunCommand,
  type RunCommandOptions,
  type SleepFn,
} from "../src/bridge/action-executor.ts";
import { PasteEngine } from "../src/bridge/paste-engine.ts";
import { createT3LiveProvider } from "../src/bridge/widgets/t3-live.ts";
import type { T3LiveState, WidgetConfig } from "../src/shared/types.ts";

function createT3FixtureDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL DEFAULT '/tmp',
      scripts_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      deleted_at TEXT,
      project_icon_json TEXT
    );

    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL DEFAULT 'codex',
      runtime_mode TEXT NOT NULL DEFAULT 'auto',
      interaction_mode TEXT NOT NULL DEFAULT 'default',
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL DEFAULT 'codex',
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      provider_turn_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE orchestration_v2_projection_nodes (
      node_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT,
      root_node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      runtime_request_id TEXT,
      checkpoint_scope_id TEXT,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      owner_node_id TEXT,
      provider TEXT NOT NULL DEFAULT 'codex',
      provider_session_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      updated_at TEXT NOT NULL DEFAULT '2026-12-01T00:00:00.000Z',
      payload_json TEXT NOT NULL DEFAULT '{}'
    );
  `);
  return db;
}

function isoOffset(baseMs: number, deltaMs: number): string {
  return new Date(baseMs + deltaMs).toISOString();
}

const DEFAULT_WIDGET_CONFIG: WidgetConfig = {
  id: "t3-live",
  title: "T3 Code Live",
  enabled: true,
  options: {
    webBaseUrl: "http://host.tailnet.ts.net:3773",
  },
};

function createFakeRunner(
  handler?: (
    cmd: string[],
    options?: RunCommandOptions,
  ) => CommandResult | Promise<CommandResult>,
): {
  calls: string[][];
  stdinByCall: (string | undefined)[];
  optionsByCall: (RunCommandOptions | undefined)[];
  runCommand: RunCommand;
} {
  const calls: string[][] = [];
  const stdinByCall: (string | undefined)[] = [];
  const optionsByCall: (RunCommandOptions | undefined)[] = [];
  const runCommand: RunCommand = async (cmd, options) => {
    calls.push([...cmd]);
    stdinByCall.push(options?.stdin);
    optionsByCall.push(options ? { ...options } : undefined);
    if (handler) return handler(cmd, options);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { calls, stdinByCall, optionsByCall, runCommand };
}

describe("T3LiveProvider", () => {
  test("derives all 8 phases with accurate summaries, metadata, canResume flags, and urgency ordering", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();

    db.query(
      `INSERT INTO projection_projects (project_id, title, project_icon_json) VALUES (?, ?, ?)`,
    ).run("proj-1", "OmaSlate", JSON.stringify({ color: "emerald" }));
    db.query(
      `INSERT INTO projection_projects (project_id, title, project_icon_json) VALUES (?, ?, ?)`,
    ).run("proj-2", "Infra", JSON.stringify({ color: "amber" }));

    const insertThread = db.query(
      `INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, updated_at, archived_at, deleted_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertRun = db.query(
      `INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertItem = db.query(
      `INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertReq = db.query(
      `INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertNode = db.query(
      `INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // 1. done (completed 30s ago)
    insertThread.run("11111111-1111-1111-1111-111111111111", "proj-1", "Done thread", isoOffset(baseMs, -30_000), null, null, "{}");
    insertRun.run("run-done", "11111111-1111-1111-1111-111111111111", 1, "completed", isoOffset(baseMs, -90_000), isoOffset(baseMs, -30_000), JSON.stringify({ startedAt: isoOffset(baseMs, -85_000) }));

    // 2. waiting (completed turn watching PR #42)
    insertThread.run(
      "22222222-2222-2222-2222-222222222222",
      "proj-1",
      "Waiting on PR",
      isoOffset(baseMs, -60_000),
      null,
      null,
      JSON.stringify({
        pullRequests: [
          {
            number: 42,
            linkedAt: isoOffset(baseMs, -120_000),
            watch: { checksPending: true, until: "checks" },
            snapshot: { state: "open", checksState: "pending" },
          },
        ],
      }),
    );
    insertRun.run("run-wait", "22222222-2222-2222-2222-222222222222", 1, "completed", isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000), "{}");

    // 3. starting (queued run)
    insertThread.run("33333333-3333-3333-3333-333333333333", "proj-2", "Starting thread", isoOffset(baseMs, -5_000), null, null, "{}");
    insertRun.run("run-start", "33333333-3333-3333-3333-333333333333", 1, "preparing", isoOffset(baseMs, -5_000), null, "{}");

    // 4. working (running with file_change item + PR + issue)
    insertThread.run(
      "44444444-4444-4444-4444-444444444444",
      "proj-1",
      "Working thread",
      isoOffset(baseMs, -20_000),
      null,
      null,
      JSON.stringify({
        issues: [{ displayKey: "#108" }],
        pullRequests: [
          {
            number: 77,
            linkedAt: isoOffset(baseMs, -50_000),
            snapshot: { state: "open", checksState: "success" },
          },
        ],
      }),
    );
    insertRun.run("run-work", "44444444-4444-4444-4444-444444444444", 1, "running", isoOffset(baseMs, -40_000), null, JSON.stringify({ startedAt: isoOffset(baseMs, -38_000) }));
    insertItem.run(
      "item-work-1",
      "44444444-4444-4444-4444-444444444444",
      "run-work",
      null,
      1,
      "file_change",
      "running",
      isoOffset(baseMs, -10_000),
      JSON.stringify({ fileName: "src/bridge/widgets/t3-live.ts" }),
    );

    // 5. limited (usage_limit error, resetAt in future -> canResume: false)
    const futureReset = isoOffset(baseMs, 30 * 60_000);
    insertThread.run("55555555-5555-5555-5555-555555555555", "proj-2", "Limited thread", isoOffset(baseMs, -10 * 60_000), null, null, "{}");
    insertRun.run("run-lim", "55555555-5555-5555-5555-555555555555", 1, "failed", isoOffset(baseMs, -15 * 60_000), isoOffset(baseMs, -10 * 60_000), "{}");
    insertItem.run(
      "item-lim-err",
      "55555555-5555-5555-5555-555555555555",
      "run-lim",
      null,
      2,
      "error",
      "failed",
      isoOffset(baseMs, -10 * 60_000),
      JSON.stringify({
        failure: {
          class: "usage_limit",
          message: "Rate limit exceeded",
          resetAt: futureReset,
        },
      }),
    );

    // 6. failed (provider error -> canResume: true)
    insertThread.run("66666666-6666-6666-6666-666666666666", "proj-1", "Failed thread", isoOffset(baseMs, -5 * 60_000), null, null, "{}");
    insertRun.run("run-fail", "66666666-6666-6666-6666-666666666666", 1, "failed", isoOffset(baseMs, -7 * 60_000), isoOffset(baseMs, -5 * 60_000), "{}");
    insertItem.run(
      "item-fail-err",
      "66666666-6666-6666-6666-666666666666",
      "run-fail",
      null,
      1,
      "error",
      "failed",
      isoOffset(baseMs, -5 * 60_000),
      JSON.stringify({
        failure: {
          class: "provider_error",
          message: "Upstream gateway 502",
        },
      }),
    );

    // 7. input (pending user_input request with question)
    insertThread.run("77777777-7777-7777-7777-777777777777", "proj-1", "Input thread", isoOffset(baseMs, -15_000), null, null, "{}");
    insertRun.run("run-input", "77777777-7777-7777-7777-777777777777", 1, "running", isoOffset(baseMs, -60_000), null, "{}");
    insertReq.run("req-input-1", "77777777-7777-7777-7777-777777777777", "node-input-1", "user_input", "pending", isoOffset(baseMs, -15_000), "{}");
    insertItem.run(
      "item-input-1",
      "77777777-7777-7777-7777-777777777777",
      "run-input",
      "node-input-1",
      1,
      "user_input_request",
      "waiting",
      isoOffset(baseMs, -15_000),
      JSON.stringify({
        requestId: "req-input-1",
        questions: [{ question: "Should I deploy to staging?" }],
      }),
    );

    // 8. perm (pending command permission linked via parent node)
    insertThread.run("88888888-8888-8888-8888-888888888888", "proj-2", "Perm thread", isoOffset(baseMs, -12_000), null, null, "{}");
    insertRun.run("run-perm", "88888888-8888-8888-8888-888888888888", 1, "running", isoOffset(baseMs, -50_000), null, "{}");
    insertNode.run(
      "node-perm-req",
      "88888888-8888-8888-8888-888888888888",
      "run-perm",
      "node-perm-cmd",
      "node-perm-root",
      "runtime_request",
      "waiting",
      JSON.stringify({ parentNodeId: "node-perm-cmd" }),
    );
    insertItem.run(
      "item-perm-cmd",
      "88888888-8888-8888-8888-888888888888",
      "run-perm",
      "node-perm-cmd",
      1,
      "command_execution",
      "waiting",
      isoOffset(baseMs, -12_000),
      JSON.stringify({ input: "git push origin main" }),
    );
    insertReq.run("req-perm-1", "88888888-8888-8888-8888-888888888888", "node-perm-req", "command", "pending", isoOffset(baseMs, -12_000), "{}");

    // Excluded threads: archived, deleted, and subagent lineage
    insertThread.run("99999999-9999-9999-9999-999999999991", "proj-1", "Archived", isoOffset(baseMs, -10_000), isoOffset(baseMs, -10_000), null, "{}");
    insertRun.run("run-arch", "99999999-9999-9999-9999-999999999991", 1, "running", isoOffset(baseMs, -10_000), null, "{}");

    insertThread.run(
      "99999999-9999-9999-9999-999999999992",
      "proj-1",
      "Subagent child",
      isoOffset(baseMs, -10_000),
      null,
      null,
      JSON.stringify({ lineage: { relationshipToParent: "subagent" } }),
    );
    insertRun.run("run-sub", "99999999-9999-9999-9999-999999999992", 1, "running", isoOffset(baseMs, -10_000), null, "{}");

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);
    const snap = provider.snapshot();
    provider.stop();

    expect(snap.available).toBe(true);
    expect(snap.environmentId).toBe("env-1234-abcd");
    expect(snap.webBaseUrl).toBe("http://host.tailnet.ts.net:3773");

    // Verify exact urgency ordering across all 8 phases
    expect(snap.threads.map((t) => t.phase)).toEqual([
      "perm",
      "input",
      "failed",
      "limited",
      "working",
      "starting",
      "waiting",
      "done",
    ]);

    const byPhase = new Map(snap.threads.map((t) => [t.phase, t]));

    expect(byPhase.get("perm")?.summary).toContain("git push origin main");
    expect(byPhase.get("perm")?.canResume).toBe(false);
    expect(byPhase.get("perm")?.project).toBe("Infra");
    expect(byPhase.get("perm")?.projectColor).toBe("amber");

    expect(byPhase.get("input")?.summary).toContain("Should I deploy to staging?");
    expect(byPhase.get("input")?.canResume).toBe(false);

    expect(byPhase.get("failed")?.summary).toContain("Upstream gateway 502");
    expect(byPhase.get("failed")?.canResume).toBe(true);

    expect(byPhase.get("limited")?.resetAt).toBe(futureReset);
    expect(byPhase.get("limited")?.canResume).toBe(false);
    expect(byPhase.get("limited")?.summary.toLowerCase()).toContain("limit");

    expect(byPhase.get("working")?.summary).toContain("t3-live.ts");
    expect(byPhase.get("working")?.issue).toBe("#108");
    expect(byPhase.get("working")?.pr).toEqual({
      number: 77,
      state: "open",
      checks: "success",
    });
    expect(byPhase.get("working")?.project).toBe("OmaSlate");
    expect(byPhase.get("working")?.projectColor).toBe("emerald");

    expect(byPhase.get("starting")?.summary.toLowerCase()).toContain("start");

    expect(byPhase.get("waiting")?.summary).toContain("#42");
    expect(byPhase.get("waiting")?.pr).toEqual({
      number: 42,
      state: "open",
      checks: "pending",
    });

    expect(byPhase.get("done")?.summary.toLowerCase()).toContain("completed");
    expect(byPhase.get("done")?.canResume).toBe(false);

    db.close();
  });

  test("sorts threads within the same phase by recency descending", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();

    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'App')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES (?, 'p1', ?, '{}')`,
    ).run("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1", "Older working");
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES ('r1', ?, 1, 'running', ?, '{}')`,
    ).run("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1", isoOffset(baseMs, -120_000));

    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES (?, 'p1', ?, '{}')`,
    ).run("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2", "Newer working");
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES ('r2', ?, 1, 'running', ?, '{}')`,
    ).run("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2", isoOffset(baseMs, -10_000));

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);
    const ids = provider.snapshot().threads.map((t) => t.id);
    provider.stop();

    expect(ids).toEqual([
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2",
      "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1",
    ]);
    db.close();
  });

  test("enforces done (2 min), failed (12 hr), and limited reset visibility windows", () => {
    let nowMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'App')`).run();

    // Done thread ended at T0
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES ('t-done-0001', 'p1', 'Finished', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json) VALUES ('r-done', 't-done-0001', 1, 'completed', ?, ?, '{}')`,
    ).run(isoOffset(nowMs, -30_000), isoOffset(nowMs, 0));

    // Failed thread ended at T0
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES ('t-fail-0001', 'p1', 'Crashed', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json) VALUES ('r-fail', 't-fail-0001', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(nowMs, -30_000), isoOffset(nowMs, 0));
    db.query(
      `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES ('i-fail', 't-fail-0001', 'r-fail', 1, 'error', 'failed', ?, ?)`,
    ).run(isoOffset(nowMs, 0), JSON.stringify({ failure: { class: "error", message: "Crash" } }));

    // Limited thread ended at T0 with resetAt at T0 + 2 hours
    const resetAt = isoOffset(nowMs, 2 * 3_600_000);
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES ('t-lim-00001', 'p1', 'Limited', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json) VALUES ('r-lim', 't-lim-00001', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(nowMs, -30_000), isoOffset(nowMs, 0));
    db.query(
      `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES ('i-lim', 't-lim-00001', 'r-lim', 1, 'error', 'failed', ?, ?)`,
    ).run(
      isoOffset(nowMs, 0),
      JSON.stringify({ failure: { class: "usage_limit", message: "Quota hit", resetAt } }),
    );

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => nowMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    // At T0 + 119s: all 3 visible, limited cannot resume yet
    nowMs += 119_000;
    provider.poll();
    let snap = provider.snapshot();
    expect(snap.threads.map((t) => t.id)).toEqual(["t-fail-0001", "t-lim-00001", "t-done-0001"]);
    expect(snap.threads.find((t) => t.id === "t-lim-00001")?.canResume).toBe(false);

    // At T0 + 121s: done disappears
    nowMs += 2_000;
    provider.poll();
    snap = provider.snapshot();
    expect(snap.threads.map((t) => t.id)).toEqual(["t-fail-0001", "t-lim-00001"]);

    // At T0 + 2h + 1m (past resetAt): limited now has canResume: true
    nowMs = Date.parse("2026-12-03T18:00:00.000Z") + 2 * 3_600_000 + 60_000;
    provider.poll();
    snap = provider.snapshot();
    expect(snap.threads.map((t) => t.id)).toEqual(["t-fail-0001", "t-lim-00001"]);
    expect(snap.threads.find((t) => t.id === "t-lim-00001")?.canResume).toBe(true);

    // At T0 + 12h + 1m: failed disappears, limited STILL visible (within 12h of resetAt!)
    nowMs = Date.parse("2026-12-03T18:00:00.000Z") + 12 * 3_600_000 + 60_000;
    provider.poll();
    snap = provider.snapshot();
    expect(snap.threads.map((t) => t.id)).toEqual(["t-lim-00001"]);
    expect(snap.threads[0]?.canResume).toBe(true);

    // At T0 + 14h + 1m (past resetAt + 12h): limited also disappears
    nowMs = Date.parse("2026-12-03T18:00:00.000Z") + 14 * 3_600_000 + 60_000;
    provider.poll();
    snap = provider.snapshot();
    expect(snap.threads).toEqual([]);

    provider.stop();
    db.close();
  });

  test("emits updates only when derived state changes", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'App')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES ('t-change-01', 'p1', 'Initial title', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES ('r1', 't-change-01', 1, 'running', ?, '{}')`,
    ).run(isoOffset(baseMs, -10_000));

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    const emitted: T3LiveState[] = [];
    provider.start((state) => emitted.push(state), DEFAULT_WIDGET_CONFIG);

    // Polling identical DB should NOT emit duplicates
    provider.poll();
    provider.poll();
    expect(emitted).toHaveLength(0);

    // Mutate title -> poll emits once
    db.query(
      `UPDATE orchestration_v2_projection_threads SET title = 'Updated title' WHERE thread_id = 't-change-01'`,
    ).run();
    provider.poll();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.threads[0]?.title).toBe("Updated title");

    // Polling again with no new changes -> still 1 emission
    provider.poll();
    expect(emitted).toHaveLength(1);

    provider.stop();
    db.close();
  });

  test("handles missing SQLite file cleanly without crashing", () => {
    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
    const provider = createT3LiveProvider({
      dbPath: "/tmp/omaslate-does-not-exist-statev2.sqlite",
      environmentId: null,
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);
    const snap = provider.snapshot();
    provider.stop();

    expect(snap.available).toBe(false);
    expect(snap.threads).toEqual([]);
  });

  test("focuses existing T3 Code Omarchy WebApp window by address without calling xdg-open", async () => {
    const clients = [
      {
        address: "0x560208b86f00",
        class: "brave-browser",
        initialClass: "brave-browser",
        title: "T3 Code (Nightly) - Brave",
        mapped: true,
        focusHistoryID: 0,
      },
      {
        address: "0x560208b95860",
        class: "chromium",
        initialClass: "chromium",
        title: "T3 Code - Chromium",
        mapped: true,
        focusHistoryID: 1,
      },
      {
        address: "0x560207d301c0",
        class: "brave-127.0.0.1__-Default",
        initialClass: "brave-127.0.0.1__-Default",
        title: "00_start / Thread - T3 Code (Nightly)",
        mapped: true,
        focusHistoryID: 2,
      },
    ];

    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients" && cmd[2] === "-j") {
        return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const db = createT3FixtureDb();
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('abcd1234-5678-90ef', 'p1', 'Failed Thread', ?, '{}')`,
    ).run(isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES ('r-fail-1', 'abcd1234-5678-90ef', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    const focusRes = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(focusRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
    ]);
    expect(calls.some((c) => c[0] === "xdg-open")).toBe(false);
    expect(calls.some((c) => c[0] === "omarchy-launch-webapp")).toBe(false);

    // Also matches localhost WebApp and native t3 / t3-code desktop classes (case-insensitive)
    for (const [cls, addr] of [
      ["brave-localhost__-Default", "0xaaa1"],
      ["T3-Code", "0xaaa2"],
      ["t3", "0xaaa3"],
    ] as const) {
      calls.length = 0;
      clients.length = 0;
      clients.push({
        address: addr,
        class: cls,
        initialClass: cls,
        title: "T3 Code",
        mapped: true,
        focusHistoryID: 0,
      });
      const res = await provider.execute("focus", {
        threadId: "abcd1234-5678-90ef",
      });
      expect(res.ok).toBe(true);
      expect(calls).toEqual([
        ["hyprctl", "clients", "-j"],
        ["hyprctl", "dispatch", "focuswindow", `address:${addr}`],
      ]);
    }

    provider.stop();
    db.close();
  });

  test("surfaces hyprctl dispatch focuswindow stdout !== 'ok' errors cleanly", async () => {
    const clients = [
      {
        address: "0x560207d301c0",
        class: "brave-127.0.0.1__-Default",
        title: "T3 Code",
        mapped: true,
        focusHistoryID: 0,
      },
    ];

    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
        return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        return { exitCode: 0, stdout: "No such window found\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const db = createT3FixtureDb();
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('abcd1234-5678-90ef', 'p1', 'Failed Thread', ?, '{}')`,
    ).run(isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES ('r-fail-1', 'abcd1234-5678-90ef', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    const res = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("error");
    expect(res.message).toContain("No such window found");
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
    ]);

    provider.stop();
    db.close();
  });

  test("ignores generic browsers even with 'T3 Code' in title and launches via omarchy-launch-webapp when no T3 app window is open", async () => {
    const genericBrowserClients = [
      {
        address: "0x1111",
        class: "brave-browser",
        initialClass: "brave-browser",
        title: "T3 Code (Nightly) - Brave",
        mapped: true,
        focusHistoryID: 0,
      },
      {
        address: "0x2222",
        class: "chromium",
        initialClass: "chromium",
        title: "T3 Code - Chromium",
        mapped: true,
        focusHistoryID: 1,
      },
      {
        address: "0x3333",
        class: "firefox",
        initialClass: "firefox",
        title: "T3 Code — Mozilla Firefox",
        mapped: true,
        focusHistoryID: 2,
      },
    ];

    let mimeHandler = "";
    let webappExitCode = 0;

    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
        return {
          exitCode: 0,
          stdout: JSON.stringify(genericBrowserClients),
          stderr: "",
        };
      }
      if (cmd[0] === "xdg-mime") {
        return { exitCode: 0, stdout: mimeHandler, stderr: "" };
      }
      if (cmd[0] === "omarchy-launch-webapp") {
        return {
          exitCode: webappExitCode,
          stdout: "",
          stderr: webappExitCode === 127 ? "ENOENT" : webappExitCode !== 0 ? "launch error" : "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const db = createT3FixtureDb();
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('abcd1234-5678-90ef', 'p1', 'Failed Thread', ?, '{}')`,
    ).run(isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES ('r-fail-1', 'abcd1234-5678-90ef', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    // 1. No t3code:// handler -> launches omarchy-launch-webapp, never focuses generic browser or calls xdg-open
    const webappRes = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(webappRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["xdg-mime", "query", "default", "x-scheme-handler/t3code"],
      [
        "omarchy-launch-webapp",
        "http://host.tailnet.ts.net:3773/env-1234-abcd/abcd1234-5678-90ef",
      ],
    ]);

    // 2. When t3code:// MIME handler is registered -> uses xdg-open t3code:// deep link
    calls.length = 0;
    mimeHandler = "t3-code.desktop\n";
    const deepRes = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(deepRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["xdg-mime", "query", "default", "x-scheme-handler/t3code"],
      ["xdg-open", "t3code://threads/env-1234-abcd/abcd1234-5678-90ef"],
    ]);

    // 3. Falls back to xdg-open http:// ONLY when omarchy-launch-webapp is not installed (exit 127)
    calls.length = 0;
    mimeHandler = "";
    webappExitCode = 127;
    const xdgFallbackRes = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(xdgFallbackRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["xdg-mime", "query", "default", "x-scheme-handler/t3code"],
      [
        "omarchy-launch-webapp",
        "http://host.tailnet.ts.net:3773/env-1234-abcd/abcd1234-5678-90ef",
      ],
      [
        "xdg-open",
        "http://host.tailnet.ts.net:3773/env-1234-abcd/abcd1234-5678-90ef",
      ],
    ]);

    // 4. When omarchy-launch-webapp exists but fails (non-127), returns error without spawning xdg-open
    calls.length = 0;
    webappExitCode = 1;
    const webappErrRes = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(webappErrRes.ok).toBe(false);
    expect(webappErrRes.code).toBe("error");
    expect(webappErrRes.message).toContain("launch error");
    expect(calls.some((c) => c[0] === "xdg-open")).toBe(false);

    provider.stop();
    db.close();
  });

  test("respects options.windowClass regex override, dispatches resume via t3 CLI, and refuses both when hyprlock is active", async () => {
    let locked = false;
    const clients = [
      {
        address: "0xdead1",
        class: "brave-127.0.0.1__-Default",
        title: "T3 Code",
        mapped: true,
        focusHistoryID: 0,
      },
      {
        address: "0xbeef2",
        class: "custom-t3-webapp",
        title: "Custom T3",
        mapped: true,
        focusHistoryID: 1,
      },
    ];

    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
        return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        return { exitCode: 0, stdout: "ok", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const db = createT3FixtureDb();
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('abcd1234-5678-90ef', 'p1', 'Failed Thread', ?, '{}')`,
    ).run(isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES ('r-fail-1', 'abcd1234-5678-90ef', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, {
      ...DEFAULT_WIDGET_CONFIG,
      options: {
        ...DEFAULT_WIDGET_CONFIG.options,
        windowClass: "^custom-t3-webapp$",
      },
    });

    // 1. Custom windowClass regex matches 0xbeef2 instead of default brave-127.0.0.1__-Default
    const focusRes = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(focusRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0xbeef2"],
    ]);

    // 2. Resume invokes local `t3 thread send`
    calls.length = 0;
    const resumeRes = await provider.execute("resume", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(resumeRes.ok).toBe(true);
    expect(calls).toEqual([
      ["t3", "thread", "send", "abcd1234-5678-90ef", "Continue where you left off."],
    ]);

    // 3. Rejects unsafe threadId
    calls.length = 0;
    const badIdRes = await provider.execute("focus", { threadId: "../etc/passwd" });
    expect(badIdRes.ok).toBe(false);
    expect(badIdRes.code).toBe("invalid_action");
    expect(calls).toHaveLength(0);

    // 4. Refuses focus and resume when hyprlock is active
    locked = true;
    calls.length = 0;
    const lockedFocus = await provider.execute("focus", {
      threadId: "abcd1234-5678-90ef",
    });
    const lockedResume = await provider.execute("resume", {
      threadId: "abcd1234-5678-90ef",
    });
    expect(lockedFocus).toMatchObject({ ok: false, code: "locked" });
    expect(lockedResume).toMatchObject({ ok: false, code: "locked" });
    expect(calls).toHaveLength(0);

    provider.stop();
    db.close();
  });

  test("derives waiting for blocked thread-wait turns, hides settled threads, and stops cleanly when disabled", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'App')`).run();

    // Thread running only a t3_thread_wait tool -> derived as waiting
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES ('t-blocked-1', 'p1', 'Waiting on child', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json) VALUES ('r-blk', 't-blocked-1', 1, 'running', ?, '{}')`,
    ).run(isoOffset(baseMs, -15_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json) VALUES ('i-blk', 't-blocked-1', 'r-blk', 1, 'dynamic_tool', 'running', ?, ?)`,
    ).run(
      isoOffset(baseMs, -10_000),
      JSON.stringify({ toolName: "mcp__t3-code__t3_thread_wait" }),
    );

    // Settled done thread should be excluded immediately
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) VALUES ('t-settled-1', 'p1', 'Already settled', ?)`,
    ).run(JSON.stringify({ settledAt: isoOffset(baseMs, -5_000) }));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json) VALUES ('r-set', 't-settled-1', 1, 'completed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -30_000), isoOffset(baseMs, -10_000));

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    const emitted: T3LiveState[] = [];
    provider.start((s) => emitted.push(s), DEFAULT_WIDGET_CONFIG);
    const snap = provider.snapshot();

    expect(snap.threads).toHaveLength(1);
    expect(snap.threads[0]?.id).toBe("t-blocked-1");
    expect(snap.threads[0]?.phase).toBe("waiting");
    expect(snap.threads[0]?.summary).toContain("another thread");

    // After stop(), mutating DB and polling does not emit to the old callback
    provider.stop();
    db.query(
      `UPDATE orchestration_v2_projection_threads SET title = 'After stop' WHERE thread_id = 't-blocked-1'`,
    ).run();
    provider.poll();
    expect(emitted).toHaveLength(0);

    db.close();
  });

  test("skips Command Palette when matched T3 Code WebApp window title already contains the clicked thread title", async () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json)
       VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'p1', 'Switch Active Thread In-Place', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json)
       VALUES ('r1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 1, 'running', ?, '{}')`,
    ).run(isoOffset(baseMs, -10_000));

    const clients = [
      {
        address: "0x560207d301c0",
        class: "brave-127.0.0.1__-Default",
        initialClass: "brave-127.0.0.1__-Default",
        title: "OmaSlate / Switch Active Thread In-Place - T3 Code (Nightly)",
        mapped: true,
        focusHistoryID: 0,
      },
    ];

    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
        return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const sleepCalls: number[] = [];
    const sleep: SleepFn = async (ms) => {
      sleepCalls.push(ms);
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const pasteEngine = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep,
    });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      pasteEngine,
      sleep,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    const res = await provider.execute("focus", {
      threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
    });

    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
    ]);
    expect(sleepCalls).toEqual([]);

    provider.stop();
    db.close();
  });

  test("switches in-place via Ctrl+K, PasteEngine (preserving clipboard), and Return when T3 WebApp is on a different thread", async () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json)
       VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'p1', 'Fix Wayland Paste', '{}')`,
    ).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json)
       VALUES ('r1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 1, 'running', ?, '{}')`,
    ).run(isoOffset(baseMs, -15_000));

    // Also insert a thread NOT in the active snapshot window (completed long ago) to test SQLite fallback lookup
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json)
       VALUES ('t-1', 'p1', 'Short ID Thread', '{}')`,
    ).run();

    const clients = [
      {
        address: "0x560207d301c0",
        class: "brave-127.0.0.1__-Default",
        initialClass: "brave-127.0.0.1__-Default",
        title: "OmaSlate / Different Active Thread - T3 Code (Nightly)",
        mapped: true,
        focusHistoryID: 0,
      },
    ];

    let clipboard = "user-original-clipboard";

    const { calls, stdinByCall, optionsByCall, runCommand } = createFakeRunner(
      (cmd, options) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
        return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            address: "0x560207d301c0",
            class: "brave-127.0.0.1__-Default",
          }),
          stderr: "",
        };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
        return { exitCode: 0, stdout: "text/plain;charset=utf-8\n", stderr: "" };
      }
      if (cmd[0] === "wl-paste") {
        return { exitCode: 0, stdout: clipboard, stderr: "" };
      }
      if (cmd[0] === "wl-copy") {
        clipboard = options?.stdin ?? "";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const sleepCalls: number[] = [];
    const sleep: SleepFn = async (ms) => {
      sleepCalls.push(ms);
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const pasteEngine = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep,
      restoreDelayMs: 250,
    });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      pasteEngine,
      sleep,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    // 1. Standard UUID (>= 8 chars) -> pastes exact threadId to uniquely match via T3 Command Palette ID matcher
    const res = await provider.execute("focus", {
      threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
    });

    expect(res.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
      ["hyprctl", "dispatch", "sendshortcut", "CTRL, k, address:0x560207d301c0"],
      ["hyprctl", "activewindow", "-j"],
      ["wl-paste", "--list-types"],
      ["wl-paste", "--no-newline"],
      ["wl-copy"],
      ["hyprctl", "activewindow", "-j"],
      ["hyprctl", "dispatch", "sendshortcut", "CTRL, v, "],
      ["wl-paste", "--list-types"],
      ["wl-paste", "--no-newline"],
      ["wl-copy"],
      ["hyprctl", "activewindow", "-j"],
      ["hyprctl", "dispatch", "sendshortcut", ", Return, address:0x560207d301c0"],
    ]);
    // Verify the exact threadId was copied with ignoreOutput, then original clipboard was restored
    expect(stdinByCall[6]).toBe("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2");
    expect(optionsByCall[6]?.ignoreOutput).toBe(true);
    expect(stdinByCall[11]).toBe("user-original-clipboard");
    expect(optionsByCall[11]?.ignoreOutput).toBe(true);
    expect(clipboard).toBe("user-original-clipboard");
    // Focus settle (120ms), palette open (150ms), clipboard settle (30ms), PasteEngine restore (250ms), filter settle (150ms)
    expect(sleepCalls).toEqual([120, 150, 30, 250, 150]);

    // 2. Short thread ID (< 8 chars, below T3's ID matcher threshold) resolved from SQLite -> falls back to thread title
    calls.length = 0;
    stdinByCall.length = 0;
    optionsByCall.length = 0;
    sleepCalls.length = 0;
    const shortRes = await provider.execute("focus", { threadId: "t-1" });
    expect(shortRes.ok).toBe(true);
    expect(stdinByCall[6]).toBe("Short ID Thread");
    expect(optionsByCall[6]?.ignoreOutput).toBe(true);
    expect(stdinByCall[11]).toBe("user-original-clipboard");
    expect(optionsByCall[11]?.ignoreOutput).toBe(true);
    expect(clipboard).toBe("user-original-clipboard");

    provider.stop();
    db.close();
  });

  test("handles missing thread title, sendshortcut errors, and hyprlock refusal cleanly with PasteEngine wired", async () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json)
       VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3', 'p1', 'Real Thread', '{}')`,
    ).run();

    const clients = [
      {
        address: "0x560207d301c0",
        class: "brave-127.0.0.1__-Default",
        title: "OmaSlate / Other Thread - T3 Code (Nightly)",
        mapped: true,
        focusHistoryID: 0,
      },
    ];

    let locked = false;
    let ctrlKStdout = "ok\n";

    const { calls, runCommand } = createFakeRunner((cmd) => {
      if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
        return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        if (cmd[2] === "sendshortcut" && cmd[3]?.startsWith("CTRL, k")) {
          return { exitCode: 0, stdout: ctrlKStdout, stderr: "" };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const sleep: SleepFn = async () => {};
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const pasteEngine = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep,
    });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1234-abcd",
      runCommand,
      actionExecutor,
      pasteEngine,
      sleep,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    // 1. Unknown threadId (title unavailable in state & SQLite) -> focuses window gracefully without opening Command Palette
    const missingTitleRes = await provider.execute("focus", {
      threadId: "00000000-0000-0000-0000-000000000000",
    });
    expect(missingTitleRes.ok).toBe(true);
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
    ]);

    // 2. Ctrl+K sendshortcut failure (stdout !== "ok") -> aborts before touching clipboard or sending Return
    calls.length = 0;
    ctrlKStdout = "Window not found\n";
    const ctrlKFailRes = await provider.execute("focus", {
      threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3",
    });
    expect(ctrlKFailRes.ok).toBe(false);
    expect(ctrlKFailRes.code).toBe("error");
    expect(ctrlKFailRes.message).toContain("Window not found");
    expect(calls).toEqual([
      ["hyprctl", "clients", "-j"],
      ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
      ["hyprctl", "dispatch", "sendshortcut", "CTRL, k, address:0x560207d301c0"],
    ]);

    // 3. hyprlock active -> refuses immediately before any Hyprland or clipboard command
    locked = true;
    calls.length = 0;
    const lockedRes = await provider.execute("focus", {
      threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3",
    });
    expect(lockedRes).toMatchObject({ ok: false, code: "locked" });
    expect(calls).toHaveLength(0);

    provider.stop();
    db.close();
  });

  test("redacts homedir prefix to ~ in missing database error message", () => {
    const homeDir = homedir();
    const missingDbPath = join(
      homeDir,
      ".omaslate-nonexistent-t3-dir",
      "statev2.sqlite",
    );
    const runCommand: RunCommand = async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
    });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createT3LiveProvider({
      dbPath: missingDbPath,
      runCommand,
      actionExecutor,
      pollIntervalMs: 60_000,
    });

    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);
    try {
      const snap = provider.snapshot();
      expect(snap.available).toBe(false);
      expect(snap.error).toBe(
        "T3 Code database not found at ~/.omaslate-nonexistent-t3-dir/statev2.sqlite",
      );
      expect(snap.error).not.toContain(homeDir);
    } finally {
      provider.stop();
    }
  });

  test("preserves 100% query parity between production-indexed schema and fallback schema", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");

    const populateDb = (db: Database) => {
      db.query(
        `INSERT INTO projection_projects (project_id, title, project_icon_json) VALUES (?, ?, ?)`,
      ).run("proj-1", "OmaSlate", JSON.stringify({ color: "emerald" }));

      // 1. done (completed 30s ago)
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-done', 'proj-1', 'Done thread', ?, '{}')`,
      ).run(isoOffset(baseMs, -30_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-done', 't-done', 1, 'completed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -90_000), isoOffset(baseMs, -30_000));

      // 2. waiting on PR watch
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-wait', 'proj-1', 'PR watch thread', ?, ?)`,
      ).run(
        isoOffset(baseMs, -60_000),
        JSON.stringify({
          pullRequests: [
            {
              number: 55,
              linkedAt: isoOffset(baseMs, -120_000),
              watch: { checksPending: true, until: "checks" },
              snapshot: { state: "open", checksState: "pending" },
            },
          ],
        }),
      );
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-wait', 't-wait', 1, 'completed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));

      // 3. failed 1h ago
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-fail', 'proj-1', 'Failed thread', ?, '{}')`,
      ).run(isoOffset(baseMs, -3_600_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-fail', 't-fail', 1, 'failed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -3_700_000), isoOffset(baseMs, -3_600_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('i-fail', 't-fail', 'r-fail', 1, 'error', 'failed', ?, ?)`,
      ).run(
        isoOffset(baseMs, -3_600_000),
        JSON.stringify({ failure: { class: "provider_error", message: "HTTP 502" } }),
      );

      // 4. usage_limit failed 18h ago (older than 12h updated_at) with resetAt 1h ago (still visible!)
      const resetAt = isoOffset(baseMs, -3_600_000);
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-lim', 'proj-1', 'Old limited thread', ?, '{}')`,
      ).run(isoOffset(baseMs, -18 * 3_600_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-lim', 't-lim', 1, 'failed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -18 * 3_600_000 - 10_000), isoOffset(baseMs, -18 * 3_600_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('i-lim', 't-lim', 'r-lim', 1, 'error', 'failed', ?, ?)`,
      ).run(
        isoOffset(baseMs, -18 * 3_600_000),
        JSON.stringify({ failure: { class: "usage_limit", message: "Quota", resetAt } }),
      );

      // 5. working
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-work', 'proj-1', 'Working thread', ?, '{}')`,
      ).run(isoOffset(baseMs, -5_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json)
         VALUES ('r-work', 't-work', 1, 'running', ?, '{}')`,
      ).run(isoOffset(baseMs, -15_000));
    };

    const fallbackDb = createT3FixtureDb();
    const indexedDb = createT3FixtureDb();
    // Create production partial indexes on indexedDb
    indexedDb.exec(`
      CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
        ON orchestration_v2_projection_threads(updated_at, thread_id, project_id)
        WHERE deleted_at IS NULL AND archived_at IS NULL;
      CREATE INDEX orchestration_v2_projection_threads_pull_requests_idx
        ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
        WHERE deleted_at IS NULL
          AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL;
      CREATE INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx
        ON orchestration_v2_projection_provider_threads(thread_id)
        WHERE CASE WHEN json_valid(payload_json)
          THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
          ELSE 0 END;
      CREATE INDEX orchestration_v2_projection_turn_items_usage_limit_idx
        ON orchestration_v2_projection_turn_items(thread_id)
        WHERE type = 'error' AND status = 'failed'
          AND CASE WHEN json_valid(payload_json) THEN
            json_extract(payload_json, '$.failure.class') = 'usage_limit'
            ELSE 0 END;
    `);

    populateDb(fallbackDb);
    populateDb(indexedDb);

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });

    const pFallback = createT3LiveProvider({
      db: fallbackDb,
      environmentId: "env-test",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });
    const pIndexed = createT3LiveProvider({
      db: indexedDb,
      environmentId: "env-test",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    pFallback.start(() => {}, DEFAULT_WIDGET_CONFIG);
    pIndexed.start(() => {}, DEFAULT_WIDGET_CONFIG);

    expect(pIndexed.snapshot()).toEqual(pFallback.snapshot());
    expect(pIndexed.snapshot().threads.map((t) => `${t.phase}:${t.id}`)).toEqual([
      "failed:t-fail",
      "limited:t-lim",
      "working:t-work",
      "waiting:t-wait",
      "done:t-done",
    ]);

    pFallback.stop();
    pIndexed.stop();
    fallbackDb.close();
    indexedDb.close();
  });

  test("gates owned on-disk DB polls on PRAGMA data_version + nextExpiryMs and supports setActive(false/true)", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "omaslate-t3-dv-"));
    const dbPath = join(tempDir, "statev2.sqlite");
    writeFileSync(join(tempDir, "environment-id"), "env-disk-1\n", "utf8");
    writeFileSync(
      join(tempDir, "server-runtime.json"),
      JSON.stringify({ origin: "http://host.tailnet.ts.net:3773" }),
      "utf8",
    );

    let nowMs = Date.parse("2026-12-03T18:00:00.000Z");
    const writerDb = new Database(dbPath);
    try {
      writerDb.exec("PRAGMA journal_mode = WAL");
      // Initialize schema
      const memSchema = createT3FixtureDb();
      const tables = memSchema
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL",
        )
        .all();
      memSchema.close();
      for (const t of tables) {
        writerDb.exec(t.sql);
      }

      writerDb
        .query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'App')`)
        .run();
      writerDb
        .query(
          `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
           VALUES ('t-done-dv', 'p1', 'Just Done', ?, '{}')`,
        )
        .run(isoOffset(nowMs, 0));
      writerDb
        .query(
          `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
           VALUES ('r-done-dv', 't-done-dv', 1, 'completed', ?, ?, '{}')`,
        )
        .run(isoOffset(nowMs, -30_000), isoOffset(nowMs, 0));

      const { runCommand } = createFakeRunner();
      const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
      const emitted: T3LiveState[] = [];

      const provider = createT3LiveProvider({
        dbPath,
        dataDir: tempDir,
        runCommand,
        actionExecutor,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });

      provider.start((s) => emitted.push(s), { id: "t3-live" });
      expect(provider.snapshot().available).toBe(true);
      expect(provider.snapshot().threads).toHaveLength(1);
      expect(provider.getQueryCount()).toBe(1);

      // 1. Unchanged DB & before done 2-min expiry: poll() short-circuits via PRAGMA data_version
      nowMs += 30_000;
      expect(provider.poll()).toBe(false);
      expect(provider.getQueryCount()).toBe(1);

      // 2. External writer mutates DB -> PRAGMA data_version increments -> poll() runs query & emits
      writerDb
        .query(
          `UPDATE orchestration_v2_projection_threads SET title = 'Renamed Done' WHERE thread_id = 't-done-dv'`,
        )
        .run();
      expect(provider.poll()).toBe(true);
      expect(provider.getQueryCount()).toBe(2);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.threads[0]?.title).toBe("Renamed Done");

      // 3. Another poll with unchanged DB skips query again
      nowMs += 30_000;
      expect(provider.poll()).toBe(false);
      expect(provider.getQueryCount()).toBe(2);

      // 4. Advance past 2-minute done expiry (nextExpiryMs) without any DB write -> bypasses data_version skip
      nowMs += 65_000; // total +125s > 120s
      expect(provider.poll()).toBe(true);
      expect(provider.getQueryCount()).toBe(3);
      expect(provider.snapshot().threads).toEqual([]);

      // 5. setActive(false) pauses polling, setActive(true) resets data_version & polls immediately
      provider.setActive(false);
      writerDb
        .query(
          `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
           VALUES ('t-awake', 'p1', 'Awake Thread', ?, '{}')`,
        )
        .run(isoOffset(nowMs, 0));
      writerDb
        .query(
          `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json)
           VALUES ('r-awake', 't-awake', 1, 'running', ?, '{}')`,
        )
        .run(isoOffset(nowMs, 0));

      // Still paused — snapshot hasn't polled automatically
      expect(provider.getQueryCount()).toBe(3);

      // Waking resets lastDataVersion and runs an immediate poll()
      provider.setActive(true);
      expect(provider.getQueryCount()).toBe(4);
      expect(provider.snapshot().threads.map((t) => t.id)).toEqual(["t-awake"]);

      provider.stop();
    } finally {
      writerDb.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("executeResume enforces Bridge-side canResume eligibility and deduplicates concurrent resume calls per threadId", async () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();

    // Working thread (not resumable)
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('t-working', 'p1', 'Active work', ?, '{}')`,
    ).run(isoOffset(baseMs, -10_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json)
       VALUES ('r-w', 't-working', 1, 'running', ?, '{}')`,
    ).run(isoOffset(baseMs, -10_000));

    // Limited thread NOT yet reset (not resumable)
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('t-lim-future', 'p1', 'Future limit', ?, '{}')`,
    ).run(isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES ('r-lf', 't-lim-future', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
       VALUES ('i-lf', 't-lim-future', 'r-lf', 1, 'error', 'failed', ?, ?)`,
    ).run(
      isoOffset(baseMs, -60_000),
      JSON.stringify({
        failure: {
          class: "usage_limit",
          message: "Quota",
          resetAt: isoOffset(baseMs, 3_600_000),
        },
      }),
    );

    // Failed thread (resumable)
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
       VALUES ('t-failed', 'p1', 'Crashed run', ?, '{}')`,
    ).run(isoOffset(baseMs, -60_000));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
       VALUES ('r-f', 't-failed', 1, 'failed', ?, ?, '{}')`,
    ).run(isoOffset(baseMs, -120_000), isoOffset(baseMs, -60_000));

    const calls: string[][] = [];
    let resolveResume: ((res: CommandResult) => void) | null = null;
    const runCommand: RunCommand = async (cmd) => {
      calls.push([...cmd]);
      if (cmd[0] === "t3" && cmd[1] === "thread" && cmd[2] === "send") {
        return new Promise((resolve) => {
          resolveResume = resolve;
        });
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const provider = createT3LiveProvider({
      db,
      environmentId: "env-1",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });
    provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

    // 1. Unknown thread rejected
    const unknownRes = await provider.execute("resume", { threadId: "t-missing" });
    expect(unknownRes).toMatchObject({ ok: false, code: "invalid_action" });

    // 2. Working thread rejected
    const workingRes = await provider.execute("resume", { threadId: "t-working" });
    expect(workingRes).toMatchObject({ ok: false, code: "invalid_action" });

    // 3. Un-reset limited thread rejected
    const limitedRes = await provider.execute("resume", { threadId: "t-lim-future" });
    expect(limitedRes).toMatchObject({ ok: false, code: "invalid_action" });
    expect(calls).toHaveLength(0);

    // 4. Concurrent resumes for the same eligible thread deduplicate to a single `t3 thread send`
    const p1 = provider.execute("resume", { threadId: "t-failed" });
    const p2 = provider.execute("resume", { threadId: "t-failed" });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(resolveResume).not.toBeNull();
    resolveResume!({ exitCode: 0, stdout: "", stderr: "" });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(calls).toHaveLength(1);

    provider.stop();
    db.close();
  });

  test("executeFocus re-checks hyprlock before Ctrl+K and Return, and aborts before paste if active window focus moved", async () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");
    const db = createT3FixtureDb();
    db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
    db.query(
      `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, payload_json)
       VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2', 'p1', 'Target Thread', '{}')`,
    ).run();

    const clients = [
      {
        address: "0x560207d301c0",
        class: "brave-127.0.0.1__-Default",
        title: "OmaSlate / Other Thread - T3 Code",
        mapped: true,
        focusHistoryID: 0,
      },
    ];

    // 1. Lock engages before CTRL+K -> aborts before CTRL+K
    {
      let lockChecks = 0;
      const { calls, runCommand } = createFakeRunner((cmd) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
          return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      const sleep: SleepFn = async () => {};
      const actionExecutor = new ActionExecutor({
        runCommand,
        isLocked: async () => {
          lockChecks += 1;
          return lockChecks >= 2;
        },
      });
      const pasteEngine = new PasteEngine({ runCommand, actionExecutor, sleep });
      const provider = createT3LiveProvider({
        db,
        environmentId: "env-1",
        runCommand,
        actionExecutor,
        pasteEngine,
        sleep,
        now: () => baseMs,
        pollIntervalMs: 60_000,
      });
      provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

      const res = await provider.execute("focus", {
        threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      });
      expect(res).toMatchObject({ ok: false, code: "locked" });
      expect(calls).toEqual([
        ["hyprctl", "clients", "-j"],
        ["hyprctl", "dispatch", "focuswindow", "address:0x560207d301c0"],
      ]);
      provider.stop();
    }

    // 2. Focus moves to a different window before paste -> aborts without touching clipboard
    {
      const { calls, runCommand } = createFakeRunner((cmd) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
          return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ address: "0x999999", class: "Alacritty" }),
            stderr: "",
          };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      const sleep: SleepFn = async () => {};
      const actionExecutor = new ActionExecutor({
        runCommand,
        isLocked: async () => false,
      });
      const pasteEngine = new PasteEngine({ runCommand, actionExecutor, sleep });
      const provider = createT3LiveProvider({
        db,
        environmentId: "env-1",
        runCommand,
        actionExecutor,
        pasteEngine,
        sleep,
        now: () => baseMs,
        pollIntervalMs: 60_000,
      });
      provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

      const res = await provider.execute("focus", {
        threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe("error");
      expect(calls.some((c) => c[0] === "wl-copy")).toBe(false);
      provider.stop();
    }

    // 3. Lock engages after paste, right before Return -> aborts before Return
    {
      let locked = false;
      const { calls, runCommand } = createFakeRunner((cmd) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
          return { exitCode: 0, stdout: JSON.stringify(clients), stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              address: "0x560207d301c0",
              class: "brave-127.0.0.1__-Default",
            }),
            stderr: "",
          };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
          if (cmd[3] === "CTRL, v, ") {
            locked = true;
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      const sleep: SleepFn = async () => {};
      const actionExecutor = new ActionExecutor({
        runCommand,
        isLocked: async () => locked,
      });
      const pasteEngine = new PasteEngine({
        runCommand,
        actionExecutor,
        sleep,
        clipboardSettleMs: 0,
        restoreDelayMs: 0,
      });
      const provider = createT3LiveProvider({
        db,
        environmentId: "env-1",
        runCommand,
        actionExecutor,
        pasteEngine,
        sleep,
        now: () => baseMs,
        pollIntervalMs: 60_000,
      });
      provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

      const res = await provider.execute("focus", {
        threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      });
      expect(res).toMatchObject({ ok: false, code: "locked" });
      expect(
        calls.some(
          (c) =>
            c[0] === "hyprctl" &&
            c[2] === "sendshortcut" &&
            c[3]?.includes("Return"),
        ),
      ).toBe(false);
      provider.stop();
    }

    db.close();
  });

  test("handles non-object pullRequests array elements without SQLite malformed JSON errors in indexed and fallback queries", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");

    const populate = (db: Database) => {
      db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
      // Thread with malformed/non-object pullRequests entries
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-bad-pr', 'p1', 'Bad PR Array', ?, ?)`,
      ).run(
        isoOffset(baseMs, -10_000),
        JSON.stringify({ pullRequests: ["oops", 123, null] }),
      );
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, payload_json)
         VALUES ('r-bad-pr', 't-bad-pr', 1, 'running', ?, '{}')`,
      ).run(isoOffset(baseMs, -10_000));

      // Thread with mixed non-object and valid PR object
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-mixed-pr', 'p1', 'Mixed PR Array', ?, ?)`,
      ).run(
        isoOffset(baseMs, -10_000),
        JSON.stringify({
          pullRequests: [
            "oops",
            {
              number: 88,
              linkedAt: isoOffset(baseMs, -20_000),
              watch: { checksPending: true, until: "checks" },
              snapshot: { state: "open", checksState: "pending" },
            },
          ],
        }),
      );
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-mixed-pr', 't-mixed-pr', 1, 'completed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -60_000), isoOffset(baseMs, -30_000));
    };

    const fallbackDb = createT3FixtureDb();
    const indexedDb = createT3FixtureDb();
    indexedDb.exec(`
      CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
        ON orchestration_v2_projection_threads(updated_at, thread_id, project_id)
        WHERE deleted_at IS NULL AND archived_at IS NULL;
    `);
    populate(fallbackDb);
    populate(indexedDb);

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });

    const pFallback = createT3LiveProvider({
      db: fallbackDb,
      environmentId: "env-test",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });
    const pIndexed = createT3LiveProvider({
      db: indexedDb,
      environmentId: "env-test",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    pFallback.start(() => {}, DEFAULT_WIDGET_CONFIG);
    pIndexed.start(() => {}, DEFAULT_WIDGET_CONFIG);

    expect(pFallback.snapshot().available).toBe(true);
    expect(pIndexed.snapshot().available).toBe(true);
    expect(pIndexed.snapshot()).toEqual(pFallback.snapshot());
    expect(pIndexed.snapshot().threads.map((t) => `${t.phase}:${t.id}`)).toEqual([
      "working:t-bad-pr",
      "waiting:t-mixed-pr",
    ]);
    expect(pIndexed.snapshot().threads[1]?.pr?.number).toBe(88);

    pFallback.stop();
    pIndexed.stop();
    fallbackDb.close();
    indexedDb.close();
  });

  test("preserves indexed vs fallback parity for late subagent completions when parent thread updated_at is older than done/failed cutoffs", () => {
    const baseMs = Date.parse("2026-12-03T18:00:00.000Z");

    const populate = (db: Database) => {
      db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();

      // Case A: Parent thread updated_at is 15 min ago (> 2 min done cutoff), subagent completed 30s ago
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-late-15m', 'p1', 'Late Subagent 15m', ?, '{}')`,
      ).run(isoOffset(baseMs, -15 * 60_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-late-15m', 't-late-15m', 1, 'completed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -16 * 60_000), isoOffset(baseMs, -15 * 60_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('i-late-15m', 't-late-15m', 'r-late-15m', 1, 'subagent', 'completed', ?, '{}')`,
      ).run(isoOffset(baseMs, -30_000));

      // Case B: Parent thread updated_at is 14h ago (> 12h failed cutoff, < 24h waitend cutoff), subagent completed 20s ago
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-late-14h', 'p1', 'Late Subagent 14h', ?, '{}')`,
      ).run(isoOffset(baseMs, -14 * 3_600_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-late-14h', 't-late-14h', 1, 'completed', ?, ?, '{}')`,
      ).run(isoOffset(baseMs, -14 * 3_600_000 - 60_000), isoOffset(baseMs, -14 * 3_600_000));
      db.query(
        `INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES ('i-late-14h', 't-late-14h', 'r-late-14h', 1, 'subagent', 'completed', ?, '{}')`,
      ).run(isoOffset(baseMs, -20_000));
    };

    const fallbackDb = createT3FixtureDb();
    const indexedDb = createT3FixtureDb();
    indexedDb.exec(`
      CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
        ON orchestration_v2_projection_threads(updated_at, thread_id, project_id)
        WHERE deleted_at IS NULL AND archived_at IS NULL;
    `);
    populate(fallbackDb);
    populate(indexedDb);

    const { runCommand } = createFakeRunner();
    const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });

    const pFallback = createT3LiveProvider({
      db: fallbackDb,
      environmentId: "env-test",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });
    const pIndexed = createT3LiveProvider({
      db: indexedDb,
      environmentId: "env-test",
      runCommand,
      actionExecutor,
      now: () => baseMs,
      pollIntervalMs: 60_000,
    });

    pFallback.start(() => {}, DEFAULT_WIDGET_CONFIG);
    pIndexed.start(() => {}, DEFAULT_WIDGET_CONFIG);

    expect(pFallback.snapshot().threads.map((t) => `${t.phase}:${t.id}`)).toEqual([
      "done:t-late-14h",
      "done:t-late-15m",
    ]);
    expect(pIndexed.snapshot()).toEqual(pFallback.snapshot());

    pFallback.stop();
    pIndexed.stop();
    fallbackDb.close();
    indexedDb.close();
  });

  test("F1B: executeFocus uses fresh lock re-checks before Ctrl+K, paste, and Return despite 150ms FastLockProbe TTL", async () => {
    const runScenario = async (lockPhase: "beforePalette" | "beforePaste" | "beforeReturn") => {
      const procDir = mkdtempSync(join(tmpdir(), `omaslate-t3-f1b-${lockPhase}-`));
      const db = createT3FixtureDb();
      try {
        db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
        db.query(
          `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
           VALUES ('thread-12345678', 'p1', 'Target Thread', '2026-12-04T10:00:00.000Z', '{}')`,
        ).run();

        let nowMs = 20_000;
        const isLocked = createFastHyprlockProbe({
          procDir,
          cacheTtlMs: 150,
          now: () => nowMs,
        });

        const shortcuts: string[] = [];
        let wlCopyCount = 0;
        let clipboard = "ORIG";
        const engageLock = () => {
          mkdirSync(join(procDir, "4242"), { recursive: true });
          writeFileSync(join(procDir, "4242", "comm"), "hyprlock\n");
        };

        const runCommand: RunCommand = async (cmd, opts) => {
          if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                { address: "0x1", class: "t3-code", title: "Other Thread", mapped: true, focusHistoryID: 0 },
              ]),
              stderr: "",
            };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
            return { exitCode: 0, stdout: JSON.stringify({ address: "0x1", class: "t3-code" }), stderr: "" };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
            if (cmd[2] === "sendshortcut") {
              shortcuts.push(cmd[3]!);
            }
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
            return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
            return { exitCode: 0, stdout: clipboard, stderr: "" };
          }
          if (cmd[0] === "wl-copy") {
            wlCopyCount += 1;
            clipboard = opts?.stdin ?? "";
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        };

        let sleep150Count = 0;
        const sleep: SleepFn = async (ms) => {
          // Keep elapsed time strictly < 150ms TTL so only `{ fresh: true }` catches the lock
          nowMs += Math.min(ms, 40);
          if (lockPhase === "beforePalette" && ms === 120) {
            engageLock();
          } else if (lockPhase === "beforePaste" && ms === 150 && sleep150Count === 0) {
            sleep150Count += 1;
            engageLock();
          } else if (ms === 150) {
            sleep150Count += 1;
            if (lockPhase === "beforeReturn" && sleep150Count === 2) {
              engageLock();
            }
          }
        };

        const actionExecutor = new ActionExecutor({ runCommand, isLocked, sleep });
        const pasteEngine = new PasteEngine({
          runCommand,
          actionExecutor,
          sleep: async () => {},
          clipboardSettleMs: 0,
          restoreDelayMs: 0,
          lockFilePath: null,
        });
        const provider = createT3LiveProvider({
          db,
          runCommand,
          actionExecutor,
          pasteEngine,
          sleep,
          now: () => nowMs,
          pollIntervalMs: 60_000,
        });
        provider.start(() => {}, DEFAULT_WIDGET_CONFIG);
        const res = await provider.execute("focus", { threadId: "thread-12345678" });
        provider.stop();
        return { res, shortcuts, wlCopyCount };
      } finally {
        db.close();
        rmSync(procDir, { recursive: true, force: true });
      }
    };

    const r1 = await runScenario("beforePalette");
    expect(r1.res).toMatchObject({ ok: false, code: "locked" });
    expect(r1.shortcuts).toEqual([]);

    const r2 = await runScenario("beforePaste");
    expect(r2.res).toMatchObject({ ok: false, code: "locked" });
    expect(r2.shortcuts).toEqual(["CTRL, k, address:0x1"]);
    expect(r2.wlCopyCount).toBe(0);

    const r3 = await runScenario("beforeReturn");
    expect(r3.res).toMatchObject({ ok: false, code: "locked" });
    expect(r3.shortcuts).toEqual(["CTRL, k, address:0x1", "CTRL, v, "]);
  });

  test("F2: serializes concurrent executeFocus calls so Command Palette never toggles closed, and recovers after rejection", async () => {
    const db = createT3FixtureDb();
    try {
      db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('thread-alpha-1111', 'p1', 'Alpha Thread', '2026-12-04T10:00:00.000Z', '{}'),
                ('thread-beta-2222', 'p1', 'Beta Thread', '2026-12-04T10:00:00.000Z', '{}')`,
      ).run();

      let paletteOpen = false;
      let paletteBuf = "";
      let chatComposer = "";
      const submittedChatMessages: string[] = [];
      const selectedPaletteQueries: string[] = [];
      let clipboard = "ORIG";
      let throwOnNextClients = false;

      const runCommand: RunCommand = async (cmd, opts) => {
        if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
          if (throwOnNextClients) {
            throwOnNextClients = false;
            throw new Error("simulated hyprctl crash");
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { address: "0x1", class: "t3-code", title: "Current Thread", mapped: true, focusHistoryID: 0 },
            ]),
            stderr: "",
          };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
          return { exitCode: 0, stdout: JSON.stringify({ address: "0x1", class: "t3-code" }), stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch" && cmd[2] === "focuswindow") {
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
        }
        if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
          return { exitCode: 0, stdout: clipboard, stderr: "" };
        }
        if (cmd[0] === "wl-copy") {
          clipboard = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd[0] === "hyprctl" && cmd[1] === "dispatch" && cmd[2] === "sendshortcut") {
          const arg = cmd[3]!;
          if (arg.startsWith("CTRL, k,")) {
            paletteOpen = !paletteOpen;
            paletteBuf = "";
          } else if (arg.startsWith("CTRL, v,")) {
            if (paletteOpen) {
              paletteBuf += clipboard;
            } else {
              chatComposer += clipboard;
            }
          } else if (arg.startsWith(", Return,")) {
            if (paletteOpen) {
              selectedPaletteQueries.push(paletteBuf);
              paletteOpen = false;
              paletteBuf = "";
            } else if (chatComposer.length > 0) {
              submittedChatMessages.push(chatComposer);
              chatComposer = "";
            }
          }
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const shortYield: SleepFn = async () => {
        await new Promise((r) => setTimeout(r, 2));
      };
      const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false, sleep: shortYield });
      const pasteEngine = new PasteEngine({
        runCommand,
        actionExecutor,
        sleep: async () => {},
        clipboardSettleMs: 0,
        restoreDelayMs: 0,
        lockFilePath: null,
      });
      const provider = createT3LiveProvider({
        db,
        runCommand,
        actionExecutor,
        pasteEngine,
        sleep: shortYield,
        pollIntervalMs: 60_000,
      });
      provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

      const [r1, r2] = await Promise.all([
        provider.execute("focus", { threadId: "thread-alpha-1111" }),
        provider.execute("focus", { threadId: "thread-beta-2222" }),
      ]);

      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(submittedChatMessages).toEqual([]);
      expect(selectedPaletteQueries).toEqual(["thread-alpha-1111", "thread-beta-2222"]);

      // Queue error recovery: a rejected focus call must not poison subsequent calls
      throwOnNextClients = true;
      await expect(
        provider.execute("focus", { threadId: "thread-alpha-1111" }),
      ).rejects.toThrow("simulated hyprctl crash");

      const r3 = await provider.execute("focus", { threadId: "thread-beta-2222" });
      expect(r3.ok).toBe(true);
      expect(selectedPaletteQueries).toEqual([
        "thread-alpha-1111",
        "thread-beta-2222",
        "thread-beta-2222",
      ]);

      provider.stop();
    } finally {
      db.close();
    }
  });

  test("F3: executeFocus passes expectedWindowAddress to PasteEngine and re-verifies active window before Return", async () => {
    const db = createT3FixtureDb();
    try {
      db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('thread-secret-9999', 'p1', 'Secret Thread', '2026-12-04T10:00:00.000Z', '{}')`,
      ).run();

      // Case 1: Focus moves while executeFocus is queued behind PasteEngine.pasteQueue
      {
        let activeAddress = "0x888";
        let activeClass = "kitty";
        let clipboard = "ORIG";
        const pastedEvents: Array<{ targetWin: string; text: string }> = [];
        const returnEvents: string[] = [];

        let resolveBgPaste!: () => void;
        const releaseBgPaste = new Promise<void>((r) => {
          resolveBgPaste = r;
        });
        let resolveEnteredRestore!: () => void;
        const bgEnteredRestore = new Promise<void>((r) => {
          resolveEnteredRestore = r;
        });
        let bgHoldArmed = true;

        const runCommand: RunCommand = async (cmd, opts) => {
          if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                { address: "0x1", class: "t3-code", title: "Other Thread", mapped: true, focusHistoryID: 0 },
              ]),
              stderr: "",
            };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ address: activeAddress, class: activeClass }),
              stderr: "",
            };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "dispatch" && cmd[2] === "focuswindow") {
            activeAddress = "0x1";
            activeClass = "t3-code";
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
            return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
            return { exitCode: 0, stdout: clipboard, stderr: "" };
          }
          if (cmd[0] === "wl-copy") {
            clipboard = opts?.stdin ?? "";
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "dispatch" && cmd[2] === "sendshortcut") {
            const arg = cmd[3]!;
            if (arg === "CTRL, v, " || arg === "CTRL SHIFT, v, ") {
              pastedEvents.push({ targetWin: activeAddress, text: clipboard });
            } else if (arg.startsWith(", Return,")) {
              returnEvents.push(arg);
            }
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        };

        const pasteSleep: SleepFn = async (ms) => {
          if (ms === 250 && bgHoldArmed) {
            bgHoldArmed = false;
            resolveEnteredRestore();
            await releaseBgPaste;
          }
        };

        const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
        const pasteEngine = new PasteEngine({
          runCommand,
          actionExecutor,
          sleep: pasteSleep,
          clipboardSettleMs: 0,
          restoreDelayMs: 250,
          lockFilePath: null,
        });
        const provider = createT3LiveProvider({
          db,
          runCommand,
          actionExecutor,
          pasteEngine,
          sleep: async () => {},
          pollIntervalMs: 60_000,
        });
        provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

        const bgPromise = pasteEngine.paste("bg-snippet");
        await bgEnteredRestore;

        const focusPromise = provider.execute("focus", { threadId: "thread-secret-9999" });
        await new Promise((r) => setTimeout(r, 5));

        activeAddress = "0x999";
        activeClass = "slack";
        resolveBgPaste();

        const [, focusRes] = await Promise.all([bgPromise, focusPromise]);
        provider.stop();

        expect(focusRes.ok).toBe(false);
        expect(pastedEvents.some((e) => e.targetWin === "0x999")).toBe(false);
        expect(returnEvents).toEqual([]);
      }

      // Case 2: Focus moves during PALETTE_FILTER_DELAY_MS right before Return
      {
        let activeAddress = "0x1";
        let clipboard = "ORIG";
        const returnEvents: string[] = [];

        const runCommand: RunCommand = async (cmd, opts) => {
          if (cmd[0] === "hyprctl" && cmd[1] === "clients") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                { address: "0x1", class: "t3-code", title: "Other Thread", mapped: true, focusHistoryID: 0 },
              ]),
              stderr: "",
            };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ address: activeAddress, class: "t3-code" }),
              stderr: "",
            };
          }
          if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
            if (cmd[2] === "sendshortcut" && cmd[3]?.startsWith(", Return,")) {
              returnEvents.push(cmd[3]!);
            }
            return { exitCode: 0, stdout: "ok", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--list-types") {
            return { exitCode: 0, stdout: "text/plain\n", stderr: "" };
          }
          if (cmd[0] === "wl-paste" && cmd[1] === "--no-newline") {
            return { exitCode: 0, stdout: clipboard, stderr: "" };
          }
          if (cmd[0] === "wl-copy") {
            clipboard = opts?.stdin ?? "";
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        };

        let sleep150 = 0;
        const sleep: SleepFn = async (ms) => {
          if (ms === 150) {
            sleep150 += 1;
            if (sleep150 === 2) {
              // Switch focus during PALETTE_FILTER_DELAY_MS right before Return
              activeAddress = "0x999";
            }
          }
        };

        const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
        const pasteEngine = new PasteEngine({
          runCommand,
          actionExecutor,
          sleep: async () => {},
          clipboardSettleMs: 0,
          restoreDelayMs: 0,
          lockFilePath: null,
        });
        const provider = createT3LiveProvider({
          db,
          runCommand,
          actionExecutor,
          pasteEngine,
          sleep,
          pollIntervalMs: 60_000,
        });
        provider.start(() => {}, DEFAULT_WIDGET_CONFIG);

        const focusRes = await provider.execute("focus", { threadId: "thread-secret-9999" });
        provider.stop();

        expect(focusRes.ok).toBe(false);
        expect(returnEvents).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  test("F4: executeResume refreshes live DB state, prevents double-resume during poll lag, and blocks externally resumed threads", async () => {
    const db = createT3FixtureDb();
    try {
      const nowIso = "2026-12-04T10:00:00.000Z";
      let nowMs = Date.parse(nowIso);
      db.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
      db.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-fail-1', 'p1', 'Failed Thread', ?, '{}'),
                ('t-ext-1', 'p1', 'Externally Resumed Thread', ?, '{}')`,
      ).run(nowIso, nowIso);
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r1', 't-fail-1', 1, 'failed', ?, ?, '{}'),
                ('r-ext-1', 't-ext-1', 1, 'failed', ?, ?, '{}')`,
      ).run(nowIso, nowIso, nowIso, nowIso);

      const sends: string[][] = [];
      let failNextSend = false;
      const runCommand: RunCommand = async (cmd) => {
        if (cmd[0] === "t3" && cmd[1] === "thread" && cmd[2] === "send") {
          sends.push([...cmd]);
          if (failNextSend) {
            failNextSend = false;
            return { exitCode: 1, stdout: "", stderr: "transient CLI error" };
          }
          // Notice: even if T3 hasn't written the new running row to SQLite yet,
          // Bridge must immediately mark canResume=false and reject a second tap!
          return { exitCode: 0, stdout: "ok", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      };

      const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
      const emitted: T3LiveState[] = [];
      const provider = createT3LiveProvider({
        db,
        runCommand,
        actionExecutor,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });
      provider.start((s) => emitted.push(s), DEFAULT_WIDGET_CONFIG);

      // 1. Failed `t3 thread send` leaves thread resumable for retry
      failNextSend = true;
      const failedRes = await provider.execute("resume", { threadId: "t-fail-1" });
      expect(failedRes.ok).toBe(false);
      expect(provider.snapshot().threads.find((t) => t.id === "t-fail-1")?.canResume).toBe(true);

      // 2. Successful resume immediately flips canResume=false, emits state, and rejects rapid second tap
      sends.length = 0;
      const r1 = await provider.execute("resume", { threadId: "t-fail-1" });
      expect(r1.ok).toBe(true);
      expect(provider.snapshot().threads.find((t) => t.id === "t-fail-1")?.canResume).toBe(false);
      expect(emitted.length).toBeGreaterThanOrEqual(1);
      expect(emitted[emitted.length - 1]?.threads.find((t) => t.id === "t-fail-1")?.canResume).toBe(false);

      nowMs += 50; // 50ms later during 750ms-5000ms poll lag
      const r2 = await provider.execute("resume", { threadId: "t-fail-1" });
      expect(r2).toMatchObject({ ok: false, code: "invalid_action" });
      expect(sends).toHaveLength(1);

      // 3. Thread externally resumed in SQLite before Bridge's next poll is rejected synchronously
      db.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r-ext-2', 't-ext-1', 2, 'running', ?, NULL, '{}')`,
      ).run(nowIso);
      const rExt = await provider.execute("resume", { threadId: "t-ext-1" });
      expect(rExt).toMatchObject({ ok: false, code: "invalid_action" });
      expect(sends).toHaveLength(1);

      provider.stop();
    } finally {
      db.close();
    }
  });

  test("F7: poll() PRAGMA data_version fast-path wakes up when a snoozed failed thread's snoozedUntil expires without DB writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "omaslate-t3-f7-"));
    const dbPath = join(dir, "statev2.sqlite");
    const writerDb = new Database(dbPath);
    try {
      const memSchema = createT3FixtureDb();
      const tables = memSchema
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL",
        )
        .all();
      memSchema.close();
      for (const t of tables) {
        writerDb.exec(t.sql);
      }

      const t0Iso = "2026-12-04T10:00:00.000Z";
      const snoozeUntilIso = "2026-12-04T10:01:00.000Z";
      writerDb.query(`INSERT INTO projection_projects (project_id, title) VALUES ('p1', 'OmaSlate')`).run();
      writerDb.query(
        `INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, payload_json)
         VALUES ('t-snoozed', 'p1', 'Snoozed Failed Thread', ?, ?)`,
      ).run(t0Iso, JSON.stringify({ snoozedUntil: snoozeUntilIso }));
      writerDb.query(
        `INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json)
         VALUES ('r1', 't-snoozed', 1, 'failed', ?, ?, '{}')`,
      ).run(t0Iso, t0Iso);

      let nowMs = Date.parse(t0Iso);
      const { runCommand } = createFakeRunner();
      const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
      const emitted: T3LiveState[] = [];
      const provider = createT3LiveProvider({
        dbPath,
        dataDir: dir,
        runCommand,
        actionExecutor,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });

      provider.start((s) => emitted.push(s), { id: "t3-live" });
      expect(provider.snapshot().threads).toEqual([]);
      expect(provider.getQueryCount()).toBe(1);

      // Still before snoozedUntil: fast-path skips SQL query
      nowMs = Date.parse("2026-12-04T10:00:30.000Z");
      expect(provider.poll()).toBe(false);
      expect(provider.getQueryCount()).toBe(1);

      // Past snoozedUntil with ZERO DB writes: wakes up and resurfaces thread!
      nowMs = Date.parse("2026-12-04T10:05:00.000Z");
      expect(provider.poll()).toBe(true);
      expect(provider.getQueryCount()).toBe(2);
      expect(provider.snapshot().threads.map((t) => t.id)).toEqual(["t-snoozed"]);
      expect(emitted).toHaveLength(1);

      provider.stop();
    } finally {
      writerDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("F9: poll() fast-path refreshes server-runtime.json and environment-id past 30s TTL even while SQLite is idle", () => {
    const dir = mkdtempSync(join(tmpdir(), "omaslate-t3-f9-"));
    const dbPath = join(dir, "statev2.sqlite");
    const writerDb = new Database(dbPath);
    try {
      const memSchema = createT3FixtureDb();
      const tables = memSchema
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL",
        )
        .all();
      memSchema.close();
      for (const t of tables) {
        writerDb.exec(t.sql);
      }

      writeFileSync(
        join(dir, "server-runtime.json"),
        JSON.stringify({ origin: "http://127.0.0.1:4100" }),
      );
      writeFileSync(join(dir, "environment-id"), "env-1");

      let nowMs = Date.parse("2026-12-04T10:00:00.000Z");
      const { runCommand } = createFakeRunner();
      const actionExecutor = new ActionExecutor({ runCommand, isLocked: async () => false });
      const emitted: T3LiveState[] = [];
      const provider = createT3LiveProvider({
        dbPath,
        dataDir: dir,
        runCommand,
        actionExecutor,
        now: () => nowMs,
        pollIntervalMs: 60_000,
      });

      provider.start((s) => emitted.push(s), { id: "t3-live" });
      expect(provider.snapshot().webBaseUrl).toBe("http://127.0.0.1:4100");
      expect(provider.snapshot().environmentId).toBe("env-1");
      expect(provider.getQueryCount()).toBe(1);

      // Update server-runtime.json & environment-id without writing to SQLite
      writeFileSync(
        join(dir, "server-runtime.json"),
        JSON.stringify({ origin: "http://127.0.0.1:4200" }),
      );
      writeFileSync(join(dir, "environment-id"), "env-2");

      // Before 30s TTL: cached values still used
      nowMs += 10_000;
      expect(provider.poll()).toBe(false);
      expect(provider.snapshot().webBaseUrl).toBe("http://127.0.0.1:4100");

      // Past 30s TTL: refreshes metadata and emits updated state without unnecessary SQLite query
      nowMs += 50_000;
      expect(provider.poll()).toBe(true);
      expect(provider.snapshot().webBaseUrl).toBe("http://127.0.0.1:4200");
      expect(provider.snapshot().environmentId).toBe("env-2");
      expect(emitted).toHaveLength(1);
      expect(provider.getQueryCount()).toBe(1);

      provider.stop();
    } finally {
      writerDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
