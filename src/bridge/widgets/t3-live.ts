import { Database } from "bun:sqlite";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ActionResult,
  T3LiveState,
  T3ThreadPhase,
  T3ThreadPrView,
  T3ThreadView,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import type { ActionExecutor, RunCommand, SleepFn } from "../action-executor.ts";
import type { PasteEngine } from "../paste-engine.ts";
import { redactHomePath } from "../path-redact.ts";

export interface T3LiveProviderOptions {
  db?: Database;
  dbPath?: string;
  dataDir?: string;
  environmentId?: string | null;
  windowClass?: string;
  runCommand: RunCommand;
  actionExecutor: ActionExecutor;
  pasteEngine?: PasteEngine;
  sleep?: SleepFn;
  now?: () => number;
  pollIntervalMs?: number;
}

const DONE_WINDOW_MS = 120_000; // 2 minutes
const FAILED_WINDOW_MS = 43_200_000; // 12 hours
const WAITEND_WINDOW_MS = 86_400_000; // 24 hours
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const WATCH_DEBOUNCE_MS = 750;
const META_CACHE_TTL_MS = 30_000;
const FOCUS_SETTLE_DELAY_MS = 120;
const PALETTE_OPEN_DELAY_MS = 150;
const PALETTE_FILTER_DELAY_MS = 150;
const MIN_COMMAND_PALETTE_ID_QUERY_LENGTH = 8;
const RESUME_MESSAGE = "Continue where you left off.";
const RESUME_COOLDOWN_MS = 10_000;

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const SAFE_ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{0,127}$/;
const SAFE_COLOR_RE = /^[a-z]{3,16}$/;
const SAFE_ISSUE_RE = /^#?[A-Za-z0-9_.-]{1,24}$/;
const SAFE_HYPR_ADDRESS_RE = /^0x[0-9a-fA-F]+$/;

const DEFAULT_T3_WINDOW_CLASS_PATTERNS: readonly RegExp[] = [
  /^brave-127\.0\.0\.1__-Default$/i,
  /^brave-localhost__-Default$/i,
  /^t3(-code)?$/i,
];

const GENERIC_BROWSER_CLASS_RE =
  /^(brave-browser|chromium|google-chrome|firefox|firefox-esr|librewolf|zen|zen-browser|vivaldi-stable|vivaldi|opera|microsoft-edge|msedge|epiphany|midori|qutebrowser|floorp|waterfox)$/i;

const PHASE_PRIORITY: Record<T3ThreadPhase, number> = {
  perm: 0,
  input: 1,
  failed: 2,
  limited: 3,
  working: 4,
  starting: 5,
  waiting: 6,
  done: 7,
};

interface RawThreadRow {
  id: string;
  title: string | null;
  project: string | null;
  projectColor: string | null;
  issue: string | null;
  failure: string | null;
  recovery: string | null;
  state: string;
  askKind: string | null;
  permDetail: string | null;
  since: string | null;
  ended: string | null;
  question: string | null;
  step: string | null;
  pr: string | null;
}

interface ParsedFailure {
  class?: string;
  message?: string;
  resetAt?: string;
}

interface ParsedRecovery {
  autoResume?: boolean;
  snooze?: boolean;
}

interface ParsedPr {
  n?: number;
  state?: string;
  checks?: string;
  review?: string;
}

interface RawHyprClient {
  address?: unknown;
  class?: unknown;
  initialClass?: unknown;
  title?: unknown;
  mapped?: unknown;
  focusHistoryID?: unknown;
}

interface MatchedHyprWindow {
  address: string;
  title: string;
  focusHistoryID: number;
  index: number;
}

interface FoundT3Window {
  address: string;
  title: string;
}

// Indexed read-only query mirroring omarchy-t3-live/feed.sh, with materialized
// CTEs, exact SQLite partial-index predicates, and parameterized time cutoffs.
function buildT3LiveQuery(useActiveShellIndex: boolean): string {
  const recentThreadCtes = useActiveShellIndex
    ? `, recent_threads AS MATERIALIZED (
  SELECT DISTINCT thread_id FROM (
    SELECT t.thread_id
    FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND t.updated_at >= $waitEndCutoffIso
    UNION ALL
    SELECT i.thread_id
    FROM orchestration_v2_projection_turn_items i
    WHERE i.type = 'error' AND i.status = 'failed'
      AND CASE WHEN json_valid(i.payload_json) THEN
        json_extract(i.payload_json, '$.failure.class') = 'usage_limit'
        ELSE 0 END
  )
), recent_latest_runs AS MATERIALIZED (
  SELECT rt.thread_id,
    (SELECT o.run_id FROM orchestration_v2_projection_runs o
     WHERE o.thread_id = rt.thread_id AND o.status <> 'queued'
     ORDER BY o.ordinal DESC LIMIT 1) AS last_run_id
  FROM recent_threads rt
)`
    : "";

  const waitendCte = useActiveShellIndex
    ? `waitend AS MATERIALIZED (
  SELECT r.thread_id, max(i.updated_at) AS at,
         max(CASE WHEN i.status IN ('completed', 'failed') THEN i.updated_at END) AS ok
  FROM recent_latest_runs rd
  CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = rd.last_run_id
  CROSS JOIN orchestration_v2_projection_turn_items i ON i.thread_id = r.thread_id
    AND i.type IN ('dynamic_tool', 'subagent') AND i.status IN ('completed', 'failed', 'cancelled', 'interrupted')
    AND i.updated_at > strftime('%Y-%m-%dT%H:%M:%fZ', r.completed_at, '+5 seconds')
    AND NOT (i.type = 'dynamic_tool' AND json_extract(i.payload_json, '$.input.persistent') IS 1)
    AND coalesce((SELECT x.status FROM orchestration_v2_projection_runs x WHERE x.run_id = i.run_id), '') <> 'rolled_back'
  WHERE r.status = 'completed' AND r.completed_at > $waitEndCutoffIso
  GROUP BY r.thread_id
)`
    : `waitend AS MATERIALIZED (
  SELECT r.thread_id, max(i.updated_at) AS at,
         max(CASE WHEN i.status IN ('completed', 'failed') THEN i.updated_at END) AS ok
  FROM orchestration_v2_projection_runs r
  JOIN orchestration_v2_projection_turn_items i ON i.thread_id = r.thread_id
    AND i.type IN ('dynamic_tool', 'subagent') AND i.status IN ('completed', 'failed', 'cancelled', 'interrupted')
    AND i.updated_at > strftime('%Y-%m-%dT%H:%M:%fZ', r.completed_at, '+5 seconds')
    AND NOT (i.type = 'dynamic_tool' AND json_extract(i.payload_json, '$.input.persistent') IS 1)
    AND coalesce((SELECT x.status FROM orchestration_v2_projection_runs x WHERE x.run_id = i.run_id), '') <> 'rolled_back'
  WHERE r.status = 'completed' AND r.completed_at > $waitEndCutoffIso
    AND r.ordinal = (SELECT max(o.ordinal) FROM orchestration_v2_projection_runs o
                     WHERE o.thread_id = r.thread_id AND o.status <> 'queued')
  GROUP BY r.thread_id
)`;

  const endedCte = useActiveShellIndex
    ? `ended AS (
  SELECT r.run_id, r.thread_id, r.status, coalesce(json_extract(r.payload_json, '$.startedAt'), r.requested_at) AS since,
         coalesce((SELECT w.at FROM waitdone w WHERE w.thread_id = r.thread_id AND r.status = 'completed'), r.completed_at) AS ended
  FROM recent_latest_runs rl
  CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = rl.last_run_id
  WHERE ((r.status = 'completed' AND (r.completed_at > $doneCutoffIso
        OR r.thread_id IN (SELECT thread_id FROM waitdone)))
      OR (r.status = 'failed' AND (r.completed_at > $failedCutoffIso
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
          WHERE i.thread_id = r.thread_id AND i.run_id = r.run_id AND i.type = 'error' AND i.status = 'failed'
            AND json_extract(i.payload_json, '$.failure.resetAt') > $failedCutoffIso))))
    AND r.thread_id NOT IN (SELECT thread_id FROM live) AND r.thread_id NOT IN (SELECT thread_id FROM waits)
    AND NOT (r.status = 'completed' AND r.thread_id IN (SELECT thread_id FROM waitcancel))
)`
    : `ended AS (
  SELECT r.run_id, r.thread_id, r.status, coalesce(json_extract(r.payload_json, '$.startedAt'), r.requested_at) AS since,
         coalesce((SELECT w.at FROM waitdone w WHERE w.thread_id = r.thread_id AND r.status = 'completed'), r.completed_at) AS ended
  FROM orchestration_v2_projection_runs r
  WHERE r.ordinal = (SELECT max(o.ordinal) FROM orchestration_v2_projection_runs o
                     WHERE o.thread_id = r.thread_id AND o.status <> 'queued')
    AND ((r.status = 'completed' AND (r.completed_at > $doneCutoffIso
        OR r.thread_id IN (SELECT thread_id FROM waitdone)))
      OR (r.status = 'failed' AND (r.completed_at > $failedCutoffIso
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
          WHERE i.thread_id = r.thread_id AND i.run_id = r.run_id AND i.type = 'error' AND i.status = 'failed'
            AND json_extract(i.payload_json, '$.failure.resetAt') > $failedCutoffIso))))
    AND r.thread_id NOT IN (SELECT thread_id FROM live) AND r.thread_id NOT IN (SELECT thread_id FROM waits)
    AND NOT (r.status = 'completed' AND r.thread_id IN (SELECT thread_id FROM waitcancel))
)`;

  return `
WITH live AS MATERIALIZED (
  SELECT thread_id, min(coalesce(json_extract(payload_json, '$.startedAt'), requested_at)) AS since,
         max(status IN ('running', 'waiting')) AS running
  FROM orchestration_v2_projection_runs
  WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  GROUP BY thread_id
), blocked AS MATERIALIZED (
  SELECT i.thread_id
  FROM orchestration_v2_projection_runs r
  CROSS JOIN orchestration_v2_projection_turn_items i ON i.thread_id = r.thread_id AND i.run_id = r.run_id
  WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    AND r.status = 'running'
    AND i.status IN ('pending', 'running', 'waiting') AND i.status <> 'pending'
    AND i.type IN ('command_execution', 'dynamic_tool', 'subagent', 'file_change', 'file_search', 'web_search', 'compaction')
    AND NOT (i.type = 'subagent' AND json_extract(i.payload_json, '$.origin') = 'app_owned')
  GROUP BY i.thread_id
  HAVING min(coalesce(i.type = 'dynamic_tool' AND (json_extract(i.payload_json, '$.toolName') IN (
      't3_thread_wait', 'mcp__t3-code__t3_thread_wait', 'mcp__t3_code__t3_thread_wait', 'mcp__t3code__t3_thread_wait',
      'mcp__t3-code-direct__t3_thread_wait', 'mcp__t3_code_direct__t3_thread_wait',
      't3-code.t3_thread_wait', 't3-code:t3_thread_wait', 't3-code/t3_thread_wait',
      't3_code.t3_thread_wait', 't3_code:t3_thread_wait', 't3_code/t3_thread_wait',
      't3code.t3_thread_wait', 't3code:t3_thread_wait', 't3code/t3_thread_wait',
      't3-code-direct.t3_thread_wait', 't3-code-direct:t3_thread_wait', 't3-code-direct/t3_thread_wait',
      't3_code_direct.t3_thread_wait', 't3_code_direct:t3_thread_wait', 't3_code_direct/t3_thread_wait',
      't3-code · t3_thread_wait', 't3_code · t3_thread_wait', 't3code · t3_thread_wait',
      't3-code-direct · t3_thread_wait', 't3_code_direct · t3_thread_wait'
    ) OR (json_extract(i.payload_json, '$.toolName') IN (
      'delegate_task', 'mcp__t3-code__delegate_task', 'mcp__t3_code__delegate_task', 'mcp__t3code__delegate_task',
      'mcp__t3-code-direct__delegate_task', 'mcp__t3_code_direct__delegate_task',
      't3-code.delegate_task', 't3-code:delegate_task', 't3-code/delegate_task',
      't3_code.delegate_task', 't3_code:delegate_task', 't3_code/delegate_task',
      't3code.delegate_task', 't3code:delegate_task', 't3code/delegate_task',
      't3-code-direct.delegate_task', 't3-code-direct:delegate_task', 't3-code-direct/delegate_task',
      't3_code_direct.delegate_task', 't3_code_direct:delegate_task', 't3_code_direct/delegate_task',
      't3-code · delegate_task', 't3_code · delegate_task', 't3code · delegate_task',
      't3-code-direct · delegate_task', 't3_code_direct · delegate_task'
    ) AND json_extract(i.payload_json, '$.input.mode') = 'wait')), 0)) = 1
), pend AS MATERIALIZED (
  SELECT i.thread_id, 1 AS prio, json_array(i.type, coalesce(CASE i.type
      WHEN 'dynamic_tool' THEN json_extract(i.payload_json, '$.toolName')
      WHEN 'subagent' THEN substr(json_extract(i.payload_json, '$.title'), 1, 120)
    END, '')) AS step
  FROM orchestration_v2_projection_turn_items i
  WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
    AND i.type <> 'command_execution'
    AND i.status IN ('pending', 'running', 'waiting')
    AND NOT (i.type = 'dynamic_tool' AND json_extract(i.payload_json, '$.input.persistent') IS 1)
    AND coalesce((SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.run_id = i.run_id), '') <> 'rolled_back'
  UNION ALL
  SELECT pt.thread_id, 2, json_array('background', replace(substr(coalesce(CASE WHEN b.type = 'object' THEN json_extract(b.value, '$.description') END, ''), 1, 160), char(10), ' '))
  FROM orchestration_v2_projection_provider_threads pt
  JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
  JOIN json_each(
    CASE
      WHEN json_valid(pt.payload_json) AND json_type(pt.payload_json, '$.pendingBackgroundTasks') = 'array'
      THEN json_extract(pt.payload_json, '$.pendingBackgroundTasks')
      ELSE '[]'
    END
  ) b
  WHERE (CASE WHEN json_valid(pt.payload_json)
      THEN json_array_length(pt.payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END)
    AND b.type = 'object'
    AND coalesce(json_extract(t.payload_json, '$.activeProviderThreadId'), pt.provider_thread_id) = pt.provider_thread_id
    AND ((CASE WHEN b.type = 'object' THEN json_extract(b.value, '$.awaited') END) IS 1
      OR (CASE WHEN b.type = 'object' THEN json_extract(b.value, '$.kind') END) IN ('subagent', 'background_task'))
  UNION ALL
  SELECT t.thread_id, 0, json_array('watch_pr', CAST(CASE WHEN w.type = 'object' THEN json_extract(w.value, '$.number') END AS TEXT))
  FROM orchestration_v2_projection_threads t
  JOIN json_each(
    CASE
      WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '$.pullRequests') = 'array'
      THEN json_extract(t.payload_json, '$.pullRequests')
      ELSE '[]'
    END
  ) w
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    AND (CASE WHEN json_valid(t.payload_json) THEN json_type(t.payload_json, '$.pullRequests[0]') END) IS NOT NULL
    AND w.type = 'object'
    AND (CASE WHEN w.type = 'object' THEN json_extract(w.value, '$.watch') END) IS NOT NULL
    AND coalesce(CASE WHEN w.type = 'object' THEN json_extract(w.value, '$.source') END, '') <> 'stack-dismissed'
    AND ((CASE WHEN w.type = 'object' THEN json_type(w.value, '$.watch.checksPending') END) IS NOT 'false'
      OR (CASE WHEN w.type = 'object' THEN json_extract(w.value, '$.watch.until') END) IS 'merged'
      OR (CASE WHEN w.type = 'object' THEN json_extract(w.value, '$.snapshot.state') END) IS 'merged')
)${recentThreadCtes}, waits AS MATERIALIZED (
  SELECT r.run_id, r.thread_id, r.completed_at AS since
  FROM orchestration_v2_projection_runs r
  WHERE r.thread_id IN (SELECT thread_id FROM pend) AND r.thread_id NOT IN (SELECT thread_id FROM live)
    AND r.status IN ('completed', 'cancelled', 'interrupted')
    AND r.ordinal = (SELECT max(o.ordinal) FROM orchestration_v2_projection_runs o
                     WHERE o.thread_id = r.thread_id AND o.status <> 'queued')
  UNION ALL
  SELECT NULL, t.thread_id, json_extract(t.payload_json, '$.updatedAt')
  FROM orchestration_v2_projection_threads t
  WHERE t.thread_id IN (SELECT thread_id FROM pend WHERE prio = 0)
    AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs o WHERE o.thread_id = t.thread_id AND o.status <> 'queued')
    AND t.thread_id NOT IN (SELECT thread_id FROM live)
), ${waitendCte}, waitdone AS (
  SELECT thread_id, at FROM waitend
  WHERE at = ok AND at > $doneCutoffIso
), waitcancel AS (
  SELECT thread_id FROM waitend WHERE ok IS NULL OR at > ok
), ${endedCte}, act AS (
  SELECT thread_id, since, NULL AS ended, CASE WHEN thread_id IN (SELECT thread_id FROM blocked) THEN 'blocked' END AS outcome,
    running, NULL AS run_id FROM live
  UNION ALL
  SELECT thread_id, since, NULL, 'waiting', 1, run_id FROM waits
  UNION ALL
  SELECT thread_id, since, ended, status, 1, run_id FROM ended
), ask AS (
  SELECT thread_id, runtime_request_id, node_id, kind, min(created_at) AS since
  FROM orchestration_v2_projection_runtime_requests
  WHERE status = 'pending' AND kind <> 'dynamic_tool_call'
  GROUP BY thread_id
), rows AS (
  SELECT t.thread_id AS id, t.title, coalesce(p.title, '') AS project,
    coalesce(json_extract(p.project_icon_json, '$.color'), '') AS projectColor,
    coalesce(json_extract(t.payload_json, '$.issues[0].displayKey'), '') AS issue,
    (SELECT json_extract(i.payload_json, '$.failure')
      FROM orchestration_v2_projection_turn_items i
      WHERE x.outcome = 'failed' AND i.thread_id = t.thread_id AND i.run_id = x.run_id
        AND i.type = 'error' AND i.status = 'failed'
      ORDER BY i.ordinal DESC LIMIT 1) AS failure,
    CASE WHEN json_extract(t.payload_json, '$.limitRecovery.runId') = x.run_id
      THEN json_object('autoResume', json(CASE WHEN json_extract(t.payload_json, '$.limitRecovery.autoResume') THEN 'true' ELSE 'false' END),
                       'snooze', json(CASE WHEN json_extract(t.payload_json, '$.limitRecovery.snooze') THEN 'true' ELSE 'false' END))
    END AS recovery,
    CASE
      WHEN x.outcome = 'completed' THEN 'done'
      WHEN x.outcome = 'failed' THEN 'failed'
      WHEN a.kind IN ('command', 'file-read', 'file-change', 'permission') THEN 'perm'
      WHEN a.thread_id IS NOT NULL THEN 'input'
      WHEN x.outcome IN ('waiting', 'blocked') THEN 'waiting'
      WHEN x.running = 0 THEN 'starting'
      ELSE 'working'
    END AS state,
    coalesce(a.kind, '') AS askKind,
    CASE WHEN a.kind IN ('command', 'file-read', 'file-change', 'permission') THEN coalesce((
      SELECT replace(replace(substr(coalesce(json_extract(i.payload_json, '$.input'), json_extract(i.payload_json, '$.fileName'), ''), 1, 160), char(10), ' '), char(13), ' ')
      FROM orchestration_v2_projection_turn_items i
      WHERE i.thread_id = t.thread_id
        AND i.node_id = (SELECT json_extract(n.payload_json, '$.parentNodeId') FROM orchestration_v2_projection_nodes n WHERE n.node_id = a.node_id)
      LIMIT 1), '') ELSE '' END AS permDetail,
    coalesce(a.since, x.since) AS since,
    coalesce(x.ended, '') AS ended,
    CASE WHEN a.kind = 'user_input' THEN coalesce((
      SELECT json_extract(i.payload_json, '$.questions[0].question')
      FROM orchestration_v2_projection_turn_items i
      WHERE i.thread_id = t.thread_id AND i.type = 'user_input_request'
        AND json_extract(i.payload_json, '$.requestId') = a.runtime_request_id
    ), '') ELSE '' END AS question,
    CASE WHEN x.outcome = 'waiting' THEN (SELECT p.step FROM pend p WHERE p.thread_id = t.thread_id ORDER BY p.prio LIMIT 1)
      WHEN x.outcome = 'blocked' THEN json_array('wait_thread', '')
      WHEN x.ended IS NULL THEN (
      SELECT json_array(i.type, coalesce(CASE i.type
        WHEN 'command_execution' THEN replace(replace(substr(json_extract(i.payload_json, '$.input'), 1, 160), char(10), ' '), char(13), ' ')
        WHEN 'file_change' THEN substr(json_extract(i.payload_json, '$.fileName'), -120)
        WHEN 'dynamic_tool' THEN json_extract(i.payload_json, '$.toolName')
        WHEN 'subagent' THEN substr(json_extract(i.payload_json, '$.title'), 1, 120)
      END, ''))
      FROM orchestration_v2_projection_turn_items i
      WHERE i.thread_id = t.thread_id
      ORDER BY i.ordinal DESC LIMIT 1
    ) END AS step,
    (SELECT json_object(
        'n', CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.number') END,
        'state', CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.snapshot.state') END,
        'checks', CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.snapshot.checksState') END,
        'review', CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.snapshot.reviewDecision') END)
      FROM json_each(
        CASE
          WHEN json_valid(t.payload_json) AND json_type(t.payload_json, '$.pullRequests') = 'array'
          THEN json_extract(t.payload_json, '$.pullRequests')
          ELSE '[]'
        END
      ) je
      WHERE je.type = 'object'
      ORDER BY CASE WHEN je.type = 'object' THEN json_extract(je.value, '$.linkedAt') END DESC LIMIT 1) AS pr
  FROM act x
  CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = x.thread_id
  LEFT JOIN ask a ON a.thread_id = t.thread_id AND x.ended IS NULL
  LEFT JOIN projection_projects p ON p.project_id = t.project_id
  WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
    AND coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
    AND (x.outcome IS NOT 'failed' OR (json_extract(t.payload_json, '$.settledAt') IS NULL
      AND coalesce(json_extract(t.payload_json, '$.snoozedUntil'), '') < $nowIso))
    AND (x.outcome IS NOT 'completed' OR coalesce(json_extract(t.payload_json, '$.settledAt'), '') < x.ended)
), classified AS (
  SELECT
    id,
    substr(coalesce(title, ''), 1, 120) AS title,
    substr(coalesce(project, ''), 1, 60) AS project,
    substr(coalesce(projectColor, ''), 1, 16) AS projectColor,
    substr(coalesce(issue, ''), 1, 24) AS issue,
    CASE WHEN state = 'failed' AND json_extract(failure, '$.class') = 'usage_limit' THEN 'limited' ELSE state END AS state,
    askKind,
    permDetail,
    failure,
    recovery,
    substr(coalesce(question, ''), 1, 300) AS question,
    step,
    pr,
    since,
    ended
  FROM rows
)
SELECT *
FROM classified
ORDER BY CASE state
  WHEN 'perm' THEN 0
  WHEN 'input' THEN 1
  WHEN 'failed' THEN 2
  WHEN 'limited' THEN 3
  WHEN 'working' THEN 4
  WHEN 'starting' THEN 5
  WHEN 'waiting' THEN 6
  ELSE 7
END, coalesce(nullif(ended, ''), since) DESC
LIMIT 50;
`;
}

const T3_LIVE_QUERY_INDEXED = buildT3LiveQuery(true);
const T3_LIVE_QUERY_FALLBACK = buildT3LiveQuery(false);

const T3_NEXT_SNOOZE_QUERY = `
SELECT min(json_extract(t.payload_json, '$.snoozedUntil')) AS nextSnooze
FROM orchestration_v2_projection_threads t
WHERE t.deleted_at IS NULL
  AND t.archived_at IS NULL
  AND coalesce(json_extract(t.payload_json, '$.lineage.relationshipToParent'), '') <> 'subagent'
  AND json_valid(t.payload_json)
  AND json_extract(t.payload_json, '$.settledAt') IS NULL
  AND json_type(t.payload_json, '$.snoozedUntil') = 'text'
  AND json_extract(t.payload_json, '$.snoozedUntil') >= $nowIso
  AND EXISTS (
    SELECT 1
    FROM orchestration_v2_projection_runs r
    WHERE r.thread_id = t.thread_id
      AND r.status = 'failed'
      AND r.ordinal = (
        SELECT max(o.ordinal)
        FROM orchestration_v2_projection_runs o
        WHERE o.thread_id = t.thread_id AND o.status <> 'queued'
      )
      AND (
        r.completed_at > $failedCutoffIso
        OR EXISTS (
          SELECT 1
          FROM orchestration_v2_projection_turn_items i
          WHERE i.thread_id = r.thread_id
            AND i.run_id = r.run_id
            AND i.type = 'error'
            AND i.status = 'failed'
            AND json_extract(i.payload_json, '$.failure.resetAt') > $failedCutoffIso
        )
      )
  );
`;

function detectActiveShellIndex(db: Database): boolean {
  try {
    const row = db
      .query<{ ok: number }, []>(
        `SELECT 1 AS ok
         FROM sqlite_master
         WHERE type = 'index'
           AND name = 'orchestration_v2_projection_threads_active_shell_idx'
         LIMIT 1`,
      )
      .get();
    return row?.ok === 1;
  } catch {
    return false;
  }
}

function computeNextExpiryMs(threads: T3ThreadView[], nowMs: number): number {
  let nextExpiry = Number.POSITIVE_INFINITY;
  for (const thread of threads) {
    if (thread.phase === "done") {
      const endedMs = parseTimestampMs(thread.ended);
      if (endedMs > 0) {
        nextExpiry = Math.min(nextExpiry, endedMs + DONE_WINDOW_MS);
      }
    } else if (thread.phase === "failed") {
      const endedMs = parseTimestampMs(thread.ended);
      if (endedMs > 0) {
        nextExpiry = Math.min(nextExpiry, endedMs + FAILED_WINDOW_MS);
      }
    } else if (thread.phase === "limited") {
      const endedMs = parseTimestampMs(thread.ended);
      const resetMs = parseTimestampMs(thread.resetAt);
      if (resetMs > nowMs) {
        nextExpiry = Math.min(nextExpiry, resetMs);
      }
      const windowBase = Math.max(endedMs, resetMs);
      if (windowBase > 0) {
        nextExpiry = Math.min(nextExpiry, windowBase + FAILED_WINDOW_MS);
      }
    }
  }
  return nextExpiry;
}

function resolveDefaultDataDir(): string {
  const t3Home = process.env.T3CODE_HOME?.trim() || join(homedir(), ".t3");
  return join(t3Home, "userdata");
}

function normalizeUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function parseWindowClassRegex(raw: unknown): RegExp | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return null;
  }
}

function findMatchingT3Window(
  rawJson: string,
  customWindowClassRe: RegExp | null,
): FoundT3Window | null {
  const parsed = safeJsonParse<unknown>(rawJson);
  if (!Array.isArray(parsed)) return null;

  const matches: MatchedHyprWindow[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (!entry || typeof entry !== "object") continue;
    const client = entry as RawHyprClient;

    if (client.mapped === false) continue;

    const address =
      typeof client.address === "string" ? client.address.trim() : "";
    if (!SAFE_HYPR_ADDRESS_RE.test(address)) continue;

    const cls = typeof client.class === "string" ? client.class.trim() : "";
    const initialCls =
      typeof client.initialClass === "string" ? client.initialClass.trim() : "";
    const candidates = [cls, initialCls].filter((c) => c.length > 0);
    if (candidates.length === 0) continue;

    let matched = false;
    if (customWindowClassRe) {
      matched = candidates.some((c) => customWindowClassRe.test(c));
    } else {
      if (candidates.some((c) => GENERIC_BROWSER_CLASS_RE.test(c))) {
        continue;
      }
      matched = candidates.some((c) =>
        DEFAULT_T3_WINDOW_CLASS_PATTERNS.some((pattern) => pattern.test(c)),
      );
    }

    if (!matched) continue;

    const focusHistoryID =
      typeof client.focusHistoryID === "number" &&
      Number.isFinite(client.focusHistoryID) &&
      client.focusHistoryID >= 0
        ? client.focusHistoryID
        : Number.MAX_SAFE_INTEGER;

    const title = typeof client.title === "string" ? client.title : "";

    matches.push({ address, title, focusHistoryID, index: i });
  }

  if (matches.length === 0) return null;

  matches.sort(
    (a, b) => a.focusHistoryID - b.focusHistoryID || a.index - b.index,
  );
  const best = matches[0]!;
  return { address: best.address, title: best.title };
}

function windowTitleContainsThreadTitle(
  windowTitle: string,
  threadTitle: string,
): boolean {
  const normWindow = cleanOneLine(windowTitle, 500).toLowerCase();
  const normThread = cleanOneLine(threadTitle, 300).toLowerCase();
  if (normWindow.length === 0 || normThread.length === 0) return false;
  return normWindow.includes(normThread);
}

function readEnvironmentId(dataDir: string): string | null {
  try {
    const raw = readFileSync(join(dataDir, "environment-id"), "utf8").trim();
    return SAFE_ID_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function readServerOrigin(dataDir: string): string | null {
  try {
    const raw = readFileSync(join(dataDir, "server-runtime.json"), "utf8");
    const parsed = JSON.parse(raw) as { origin?: unknown };
    return normalizeUrl(parsed?.origin);
  } catch {
    return null;
  }
}

function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function cleanOneLine(value: string | null | undefined, maxLen = 180): string {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

function fileLeaf(pathStr: string): string {
  const trimmed = pathStr.trim();
  if (!trimmed) return "";
  const parts = trimmed.split(/[/\\]/);
  return parts[parts.length - 1] || trimmed;
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function formatDurationCompact(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatResetTime(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function deriveSummary(
  phase: T3ThreadPhase,
  row: RawThreadRow,
  failure: ParsedFailure | null,
  step: [string, string] | null,
  canResume: boolean,
): string {
  switch (phase) {
    case "perm": {
      const detail = cleanOneLine(row.permDetail, 140);
      if (detail) {
        if (row.askKind === "command") return `Run: ${detail}`;
        if (row.askKind === "file-change") return `Edit ${fileLeaf(detail)}`;
        if (row.askKind === "file-read") return `Read ${fileLeaf(detail)}`;
        return `Approve: ${detail}`;
      }
      if (row.askKind === "command") return "Approve command execution";
      if (row.askKind === "file-change") return "Approve file edit";
      if (row.askKind === "file-read") return "Approve file read";
      return "Approval required";
    }
    case "input": {
      const question = cleanOneLine(row.question, 160);
      return question || "Waiting for your answer";
    }
    case "failed": {
      const message = cleanOneLine(failure?.message, 160);
      return message || "Run failed";
    }
    case "limited": {
      if (canResume) {
        return "Usage limit reset — ready to resume";
      }
      if (failure?.resetAt) {
        return `Usage limit — resets at ${formatResetTime(failure.resetAt)}`;
      }
      const message = cleanOneLine(failure?.message, 160);
      return message || "Usage limit reached";
    }
    case "working": {
      if (step) {
        const [type, rawDetail] = step;
        const detail = cleanOneLine(rawDetail, 140);
        switch (type) {
          case "command_execution":
            return detail ? `Running ${detail}` : "Running command…";
          case "file_change":
            return detail ? `Editing ${fileLeaf(detail)}` : "Editing file…";
          case "dynamic_tool":
            return detail ? `Tool: ${detail.split("__").pop()}` : "Running tool…";
          case "subagent":
            return detail ? `Subagent: ${detail}` : "Running subagent…";
          case "web_search":
            return "Searching the web…";
          case "file_search":
            return "Searching files…";
          case "reasoning":
            return "Thinking…";
          case "assistant_message":
            return "Writing response…";
          case "compaction":
            return "Compacting context…";
          default:
            break;
        }
      }
      return "Working…";
    }
    case "starting":
      return "Starting turn…";
    case "waiting": {
      if (step) {
        const [type, rawDetail] = step;
        const detail = cleanOneLine(rawDetail, 140);
        switch (type) {
          case "watch_pr":
            return detail ? `Watching PR #${detail}` : "Watching pull request";
          case "wait_thread":
            return "Waiting on another thread";
          case "subagent":
            return detail ? `Waiting on subagent: ${detail}` : "Waiting on subagent";
          case "dynamic_tool":
            return detail ? `Waiting on ${detail.split("__").pop()}` : "Waiting on tool";
          case "background":
            return detail ? `Background: ${detail}` : "Waiting on background task";
          default:
            break;
        }
      }
      return "Waiting…";
    }
    case "done": {
      const sinceMs = parseTimestampMs(row.since);
      const endedMs = parseTimestampMs(row.ended);
      if (sinceMs > 0 && endedMs >= sinceMs) {
        return `Completed in ${formatDurationCompact(endedMs - sinceMs)}`;
      }
      return "Completed";
    }
  }
}

function isValidPhase(value: string): value is T3ThreadPhase {
  return value in PHASE_PRIORITY;
}

function parseStep(raw: string | null): [string, string] | null {
  const parsed = safeJsonParse<unknown>(raw);
  if (!Array.isArray(parsed) || typeof parsed[0] !== "string") return null;
  return [parsed[0], typeof parsed[1] === "string" ? parsed[1] : ""];
}

function parsePr(raw: string | null): T3ThreadPrView | null {
  const parsed = safeJsonParse<ParsedPr>(raw);
  if (
    !parsed ||
    typeof parsed.n !== "number" ||
    !Number.isInteger(parsed.n) ||
    parsed.n <= 0
  ) {
    return null;
  }
  const state = typeof parsed.state === "string" ? parsed.state : "open";
  const checks =
    typeof parsed.checks === "string" && parsed.checks.length > 0
      ? parsed.checks
      : undefined;
  return {
    number: parsed.n,
    state,
    ...(checks !== undefined ? { checks } : {}),
  };
}

function extractThreadId(payload: unknown): string | null {
  let candidate: unknown = null;
  if (typeof payload === "string") {
    candidate = payload;
  } else if (typeof payload === "object" && payload !== null) {
    const obj = payload as { threadId?: unknown; id?: unknown };
    candidate = obj.threadId ?? obj.id;
  }
  if (typeof candidate !== "string") return null;
  const trimmed = candidate.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : null;
}

function mapRawRow(row: RawThreadRow, nowMs: number): T3ThreadView | null {
  if (!row.id || !isValidPhase(row.state)) return null;
  const phase: T3ThreadPhase = row.state;
  const failure = safeJsonParse<ParsedFailure>(row.failure);
  const recovery = safeJsonParse<ParsedRecovery>(row.recovery);
  const step = parseStep(row.step);
  const pr = parsePr(row.pr);

  const resetAt =
    phase === "limited" && typeof failure?.resetAt === "string" && failure.resetAt.length > 0
      ? failure.resetAt
      : null;

  let canResume = false;
  if (phase === "failed") {
    canResume = true;
  } else if (phase === "limited") {
    const resetMs = parseTimestampMs(resetAt);
    const limitDue = resetMs === 0 || nowMs >= resetMs;
    canResume = limitDue && recovery?.autoResume !== true;
  }

  const projectColor =
    typeof row.projectColor === "string" && SAFE_COLOR_RE.test(row.projectColor)
      ? row.projectColor
      : "";

  const issue =
    typeof row.issue === "string" && SAFE_ISSUE_RE.test(row.issue)
      ? row.issue
      : null;

  const since = row.since && row.since.length > 0 ? row.since : null;
  const ended = row.ended && row.ended.length > 0 ? row.ended : null;

  return {
    id: row.id,
    title: cleanOneLine(row.title, 120) || "Untitled thread",
    project: cleanOneLine(row.project, 60),
    projectColor,
    phase,
    summary: deriveSummary(phase, row, failure, step, canResume),
    since,
    ended,
    canResume,
    ...(resetAt !== null ? { resetAt } : {}),
    ...(pr !== null ? { pr } : {}),
    ...(issue !== null ? { issue } : {}),
  };
}

function sortThreads(threads: T3ThreadView[]): T3ThreadView[] {
  return threads.sort((a, b) => {
    const prioDiff = PHASE_PRIORITY[a.phase] - PHASE_PRIORITY[b.phase];
    if (prioDiff !== 0) return prioDiff;
    const recA = parseTimestampMs(a.ended) || parseTimestampMs(a.since);
    const recB = parseTimestampMs(b.ended) || parseTimestampMs(b.since);
    if (recB !== recA) return recB - recA;
    return a.id.localeCompare(b.id);
  });
}

export class T3LiveProvider implements WidgetProvider<T3LiveState> {
  public readonly id = "t3-live";

  private readonly injectedDb?: Database;
  private readonly explicitDbPath?: string;
  private readonly explicitDataDir?: string;
  private readonly explicitEnvId?: string | null;
  private readonly explicitWindowClassRe: RegExp | null;
  private readonly runCommand: RunCommand;
  private readonly actionExecutor: ActionExecutor;
  private readonly pasteEngine?: PasteEngine;
  private readonly sleep: SleepFn;
  private readonly now: () => number;
  private readonly defaultPollIntervalMs: number;

  private db: Database | null = null;
  private ownsDb = false;
  private hasActiveShellIndex = false;
  private activeDataDir: string | null = null;
  private activeDbPath: string | null = null;
  private configuredWebBaseUrl: string | null = null;
  private configuredWindowClassRe: RegExp | null = null;

  private started = false;
  private active = true;
  private activePollIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private emitFn: ((state: T3LiveState) => void) | null = null;

  private state: T3LiveState;
  private lastSerialized: string;
  private consecutiveErrors = 0;
  private lastDataVersion: number | null = null;
  private nextExpiryMs = Number.POSITIVE_INFINITY;
  private queryCount = 0;

  private cachedEnvId: string | null = null;
  private cachedEnvIdAtMs: number | null = null;
  private cachedServerOrigin: string | null = null;
  private cachedServerOriginAtMs: number | null = null;
  private focusQueue: Promise<void> = Promise.resolve();
  private focusInFlight = false;
  private readonly inflightResumes = new Map<string, Promise<ActionResult>>();
  private readonly recentResumes = new Map<string, number>();

  constructor(options: T3LiveProviderOptions) {
    this.injectedDb = options.db;
    this.explicitDbPath = options.dbPath;
    this.explicitDataDir = options.dataDir;
    this.explicitEnvId = options.environmentId;
    this.explicitWindowClassRe = parseWindowClassRegex(options.windowClass);
    this.configuredWindowClassRe = this.explicitWindowClassRe;
    this.runCommand = options.runCommand;
    this.actionExecutor = options.actionExecutor;
    this.pasteEngine = options.pasteEngine;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
    this.defaultPollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.activePollIntervalMs = this.defaultPollIntervalMs;

    this.state = {
      available: false,
      environmentId: options.environmentId ?? null,
      threads: [],
      webBaseUrl: null,
      error: null,
    };
    this.lastSerialized = JSON.stringify(this.state);
  }

  public start(
    emit: (state: T3LiveState) => void,
    config: WidgetConfig,
  ): void {
    this.stop();
    this.emitFn = emit;
    this.started = true;
    this.active = true;
    this.consecutiveErrors = 0;
    this.lastDataVersion = null;
    this.nextExpiryMs = Number.POSITIVE_INFINITY;
    this.recentResumes.clear();
    this.invalidateMetaCache();

    this.configuredWebBaseUrl = normalizeUrl(config.options?.webBaseUrl);
    this.configuredWindowClassRe =
      parseWindowClassRegex(config.options?.windowClass) ??
      this.explicitWindowClassRe;

    if (this.injectedDb) {
      this.db = this.injectedDb;
      this.ownsDb = false;
      this.hasActiveShellIndex = detectActiveShellIndex(this.db);
      this.activeDataDir = this.explicitDataDir ?? null;
      this.activeDbPath = null;
    } else {
      const dataDir = this.explicitDataDir ?? resolveDefaultDataDir();
      this.activeDataDir = dataDir;
      this.activeDbPath = this.explicitDbPath ?? join(dataDir, "statev2.sqlite");
      this.tryOpenDatabase();
      this.setupFileWatcher();
    }

    // Perform initial synchronous derivation without emitting a duplicate
    // (BridgeServer reads snapshot() immediately after start()).
    const initial = this.computeNextState();
    this.state = initial;
    this.lastSerialized = JSON.stringify(initial);

    const rawInterval = config.options?.pollIntervalMs;
    this.activePollIntervalMs =
      typeof rawInterval === "number" && Number.isFinite(rawInterval)
        ? Math.max(500, Math.min(60_000, Math.round(rawInterval)))
        : this.defaultPollIntervalMs;

    this.timer = setInterval(() => {
      this.poll();
    }, this.activePollIntervalMs);
  }

  public stop(): void {
    this.started = false;
    this.active = false;
    this.clearPollingResources();
    if (this.ownsDb && this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore DB close errors.
      }
    }
    this.db = null;
    this.ownsDb = false;
    this.hasActiveShellIndex = false;
    this.lastDataVersion = null;
    this.nextExpiryMs = Number.POSITIVE_INFINITY;
    this.recentResumes.clear();
    this.emitFn = null;
  }

  public setActive(active: boolean): void {
    if (!this.started || this.active === active) return;
    this.active = active;

    if (!active) {
      this.clearPollingResources();
      return;
    }

    this.lastDataVersion = null;
    this.invalidateMetaCache();
    if (!this.injectedDb) {
      this.setupFileWatcher();
    }
    this.timer = setInterval(() => {
      this.poll();
    }, this.activePollIntervalMs);
    this.poll();
  }

  public getQueryCount(): number {
    return this.queryCount;
  }

  public snapshot(): T3LiveState {
    return structuredClone(this.state);
  }

  /**
   * Executes a read-only poll against the SQLite DB and emits if and only if
   * the derived state snapshot changed.
   */
  public poll(options?: { force?: boolean }): boolean {
    if (
      !options?.force &&
      this.ownsDb &&
      this.db &&
      this.state.available &&
      this.lastDataVersion !== null
    ) {
      const currentVersion = this.readDataVersion();
      if (
        currentVersion !== null &&
        currentVersion === this.lastDataVersion &&
        this.now() < this.nextExpiryMs
      ) {
        if (!this.isMetaCacheExpired()) {
          return false;
        }
        // Metadata TTL elapsed while SQLite is idle: refresh server-runtime.json /
        // environment-id cheaply without re-running the SQLite query.
        const environmentId = this.resolveEnvironmentId();
        const webBaseUrl = this.resolveWebBaseUrl();
        if (
          environmentId === this.state.environmentId &&
          webBaseUrl === this.state.webBaseUrl
        ) {
          return false;
        }
        const nextMeta: T3LiveState = {
          ...this.state,
          environmentId,
          webBaseUrl,
        };
        this.state = nextMeta;
        this.lastSerialized = JSON.stringify(nextMeta);
        this.emitFn?.(this.snapshot());
        return true;
      }
    }

    const next = this.computeNextState();
    const serialized = JSON.stringify(next);
    if (serialized === this.lastSerialized) {
      return false;
    }
    this.state = next;
    this.lastSerialized = serialized;
    this.emitFn?.(this.snapshot());
    return true;
  }

  private clearPollingResources(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.watchDebounceTimer) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // Ignore watcher close errors.
      }
      this.watcher = null;
    }
  }

  private invalidateMetaCache(): void {
    this.cachedEnvIdAtMs = null;
    this.cachedServerOriginAtMs = null;
  }

  private isMetaCacheExpired(): boolean {
    if (!this.activeDataDir) return false;
    const nowMs = this.now();
    if (this.explicitEnvId === undefined) {
      if (
        this.cachedEnvIdAtMs === null ||
        nowMs < this.cachedEnvIdAtMs ||
        nowMs - this.cachedEnvIdAtMs >= META_CACHE_TTL_MS
      ) {
        return true;
      }
    }
    if (!this.configuredWebBaseUrl) {
      if (
        this.cachedServerOriginAtMs === null ||
        nowMs < this.cachedServerOriginAtMs ||
        nowMs - this.cachedServerOriginAtMs >= META_CACHE_TTL_MS
      ) {
        return true;
      }
    }
    return false;
  }

  private readDataVersion(): number | null {
    if (!this.db) return null;
    try {
      const row = this.db
        .query<{ data_version: number }, []>("PRAGMA data_version")
        .get();
      return typeof row?.data_version === "number" ? row.data_version : null;
    } catch {
      return null;
    }
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    if (action === "refresh") {
      this.poll();
      return { ok: true, code: "ok", data: this.snapshot() };
    }

    if (action !== "focus" && action !== "resume") {
      return {
        ok: false,
        code: "invalid_action",
        message: `t3-live does not support action "${action}"`,
      };
    }

    const locked = await this.actionExecutor.guardLocked();
    if (locked) return locked;

    const threadId = extractThreadId(payload);
    if (!threadId) {
      return {
        ok: false,
        code: "invalid_action",
        message: `t3-live "${action}" requires a valid threadId`,
      };
    }

    if (action === "focus") {
      return this.executeFocus(threadId);
    }

    return this.executeResume(threadId);
  }

  private async findExistingT3Window(): Promise<FoundT3Window | null> {
    const clientsRes = await this.runCommand(["hyprctl", "clients", "-j"]);
    if (clientsRes.exitCode !== 0) {
      return null;
    }
    return findMatchingT3Window(clientsRes.stdout, this.configuredWindowClassRe);
  }

  private resolveThreadTitle(threadId: string): string | null {
    const fromState = this.state.threads.find((t) => t.id === threadId);
    const stateTitle = fromState ? cleanOneLine(fromState.title, 300) : "";
    if (
      stateTitle.length > 0 &&
      stateTitle !== "Untitled thread" &&
      !stateTitle.endsWith("…")
    ) {
      return stateTitle;
    }

    if (!this.db && this.activeDbPath) {
      this.tryOpenDatabase();
    }
    if (this.db) {
      try {
        const row = this.db
          .query<{ title: string | null }, [string]>(
            `SELECT title
             FROM orchestration_v2_projection_threads
             WHERE thread_id = ?
               AND deleted_at IS NULL
               AND archived_at IS NULL
             LIMIT 1`,
          )
          .get(threadId);
        if (row && typeof row.title === "string") {
          const dbTitle = cleanOneLine(row.title, 300);
          if (dbTitle.length > 0) return dbTitle;
        }
      } catch {
        // Fall through to any non-empty title from snapshot state.
      }
    }

    if (stateTitle.length > 0 && stateTitle !== "Untitled thread") {
      return stateTitle;
    }

    return null;
  }

  private async readActiveWindowAddress(): Promise<string | null> {
    try {
      const res = await this.runCommand(["hyprctl", "activewindow", "-j"]);
      if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
        return null;
      }
      const parsed = safeJsonParse<{ address?: unknown }>(res.stdout);
      if (
        parsed &&
        typeof parsed.address === "string" &&
        SAFE_HYPR_ADDRESS_RE.test(parsed.address.trim())
      ) {
        return parsed.address.trim();
      }
      return null;
    } catch {
      return null;
    }
  }

  private async dispatchHyprShortcut(
    shortcutArg: string,
  ): Promise<ActionResult> {
    const res = await this.runCommand([
      "hyprctl",
      "dispatch",
      "sendshortcut",
      shortcutArg,
    ]);
    const out = res.stdout.trim();
    if (res.exitCode !== 0 || out !== "ok") {
      const detail = res.stderr.trim() || out;
      return {
        ok: false,
        code: "error",
        message: detail
          ? `hyprctl sendshortcut failed: ${detail}`
          : `hyprctl sendshortcut failed with exit code ${res.exitCode}`,
      };
    }
    return { ok: true, code: "ok" };
  }

  private executeFocus(threadId: string): Promise<ActionResult> {
    const queuedBehindActive = this.focusInFlight;
    const run = this.focusQueue.then(async () => {
      this.focusInFlight = true;
      try {
        if (queuedBehindActive) {
          const lockedAfterQueue = await this.actionExecutor.guardLocked({
            fresh: true,
          });
          if (lockedAfterQueue) {
            return lockedAfterQueue;
          }
        }
        return await this.executeFocusInternal(threadId);
      } finally {
        this.focusInFlight = false;
      }
    });
    this.focusQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async executeFocusInternal(threadId: string): Promise<ActionResult> {
    const existingWindow = await this.findExistingT3Window();
    if (existingWindow) {
      const focusRes = await this.runCommand([
        "hyprctl",
        "dispatch",
        "focuswindow",
        `address:${existingWindow.address}`,
      ]);
      const focusOut = focusRes.stdout.trim();
      if (focusRes.exitCode !== 0 || focusOut !== "ok") {
        const detail = focusRes.stderr.trim() || focusOut;
        return {
          ok: false,
          code: "error",
          message: detail
            ? `hyprctl focuswindow failed: ${detail}`
            : `hyprctl focuswindow failed with exit code ${focusRes.exitCode}`,
        };
      }

      const threadTitle = this.resolveThreadTitle(threadId);
      if (
        threadTitle &&
        windowTitleContainsThreadTitle(existingWindow.title, threadTitle)
      ) {
        return {
          ok: true,
          code: "ok",
          message: "Focused T3 Code window",
        };
      }

      // T3 Code's Command Palette matches thread IDs uniquely via its ID/link
      // reference matcher when query length >= 8; fall back to title for shorter IDs.
      const query = threadTitle
        ? threadId.length >= MIN_COMMAND_PALETTE_ID_QUERY_LENGTH
          ? threadId
          : threadTitle
        : null;

      if (query && this.pasteEngine) {
        await this.sleep(FOCUS_SETTLE_DELAY_MS);

        const lockedBeforePalette = await this.actionExecutor.guardLocked({
          fresh: true,
        });
        if (lockedBeforePalette) {
          return lockedBeforePalette;
        }

        const openPaletteRes = await this.dispatchHyprShortcut(
          `CTRL, k, address:${existingWindow.address}`,
        );
        if (!openPaletteRes.ok) {
          return openPaletteRes;
        }

        await this.sleep(PALETTE_OPEN_DELAY_MS);

        const lockedBeforePaste = await this.actionExecutor.guardLocked({
          fresh: true,
        });
        if (lockedBeforePaste) {
          return lockedBeforePaste;
        }

        const activeAddress = await this.readActiveWindowAddress();
        if (
          activeAddress === null ||
          activeAddress.toLowerCase() !== existingWindow.address.toLowerCase()
        ) {
          return {
            ok: false,
            code: "error",
            message:
              "Focus moved away from T3 Code window before pasting thread query",
          };
        }

        const pasteRes = await this.pasteEngine.paste(query, {
          autoEnter: false,
          expectedWindowAddress: existingWindow.address,
        });
        if (!pasteRes.ok) {
          return pasteRes;
        }

        await this.sleep(PALETTE_FILTER_DELAY_MS);

        const lockedBeforeReturn = await this.actionExecutor.guardLocked({
          fresh: true,
        });
        if (lockedBeforeReturn) {
          return lockedBeforeReturn;
        }

        const activeBeforeReturn = await this.readActiveWindowAddress();
        if (
          activeBeforeReturn === null ||
          activeBeforeReturn.toLowerCase() !==
            existingWindow.address.toLowerCase()
        ) {
          return {
            ok: false,
            code: "error",
            message:
              "Focus moved away from T3 Code window before confirming selection",
          };
        }

        const selectRes = await this.dispatchHyprShortcut(
          `, Return, address:${existingWindow.address}`,
        );
        if (!selectRes.ok) {
          return selectRes;
        }

        return {
          ok: true,
          code: "ok",
          message: "Switched to thread in T3 Code",
        };
      }

      return {
        ok: true,
        code: "ok",
        message: "Focused T3 Code window",
      };
    }

    const envId = this.resolveEnvironmentId();
    if (!envId || !SAFE_ID_RE.test(envId)) {
      return {
        ok: false,
        code: "error",
        message: "T3 Code environmentId is unavailable",
      };
    }

    let lastError = "";
    const mimeRes = await this.runCommand([
      "xdg-mime",
      "query",
      "default",
      "x-scheme-handler/t3code",
    ]);
    const hasDeepLinkHandler =
      mimeRes.exitCode === 0 && mimeRes.stdout.trim().length > 0;

    if (hasDeepLinkHandler) {
      const deepLink = `t3code://threads/${envId}/${threadId}`;
      const deepRes = await this.runCommand(["xdg-open", deepLink]);
      if (deepRes.exitCode === 0) {
        return {
          ok: true,
          code: "ok",
          message: "Opened thread in T3 Code",
        };
      }
      lastError = deepRes.stderr.trim() || deepRes.stdout.trim();
    }

    const origin = this.resolveFocusOrigin();
    if (!origin) {
      return {
        ok: false,
        code: "error",
        message: lastError || "T3 Code server origin is unavailable",
      };
    }

    const targetUrl = `${origin}/${envId}/${threadId}`;
    const webappRes = await this.runCommand([
      "omarchy-launch-webapp",
      targetUrl,
    ]);
    if (webappRes.exitCode === 0) {
      return {
        ok: true,
        code: "ok",
        message: "Launched T3 Code WebApp",
      };
    }

    if (webappRes.exitCode === 127) {
      const webRes = await this.runCommand(["xdg-open", targetUrl]);
      if (webRes.exitCode === 0) {
        return {
          ok: true,
          code: "ok",
          message: "Opened thread in browser",
        };
      }
      const detail = webRes.stderr.trim() || webRes.stdout.trim() || lastError;
      return {
        ok: false,
        code: "error",
        message: detail
          ? redactHomePath(detail)
          : "Failed to open thread in T3 Code",
      };
    }

    const detail =
      webappRes.stderr.trim() || webappRes.stdout.trim() || lastError;
    return {
      ok: false,
      code: "error",
      message: detail
        ? redactHomePath(`omarchy-launch-webapp failed: ${detail}`)
        : `omarchy-launch-webapp failed with exit code ${webappRes.exitCode}`,
    };
  }

  private async executeResume(threadId: string): Promise<ActionResult> {
    const existing = this.inflightResumes.get(threadId);
    if (existing) {
      return existing;
    }

    const nowMs = this.now();
    const recentUntilMs = this.recentResumes.get(threadId);
    if (recentUntilMs !== undefined) {
      if (nowMs < recentUntilMs) {
        return {
          ok: false,
          code: "invalid_action",
          message: `Thread "${threadId}" was already resumed; waiting for state refresh`,
        };
      }
      this.recentResumes.delete(threadId);
    }

    // Refresh synchronously from SQLite so stale snapshot state (or an external
    // resume in T3 Code) cannot pass canResume eligibility.
    if (this.db || this.activeDbPath) {
      this.poll({ force: true });
    }

    const thread = this.state.threads.find((t) => t.id === threadId);
    if (!thread || !thread.canResume) {
      return {
        ok: false,
        code: "invalid_action",
        message: thread
          ? `Thread "${threadId}" is in phase "${thread.phase}" and cannot be resumed`
          : `Thread "${threadId}" is not available or cannot be resumed`,
      };
    }

    const run = (async (): Promise<ActionResult> => {
      const res = await this.runCommand([
        "t3",
        "thread",
        "send",
        threadId,
        RESUME_MESSAGE,
      ]);

      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim();
        return {
          ok: false,
          code: "error",
          message: detail
            ? redactHomePath(`t3 resume failed (exit ${res.exitCode}): ${detail}`)
            : `t3 resume failed with exit code ${res.exitCode}`,
        };
      }

      // Immediately suppress duplicate resumes during poll lag before releasing
      // `inflightResumes` in `finally`.
      const cooldownUntilMs = this.now() + RESUME_COOLDOWN_MS;
      this.recentResumes.set(threadId, cooldownUntilMs);
      this.nextExpiryMs = Math.min(this.nextExpiryMs, cooldownUntilMs);
      this.markThreadNotResumable(threadId);

      return {
        ok: true,
        code: "ok",
        message: "Resume sent to thread",
      };
    })();

    this.inflightResumes.set(threadId, run);
    try {
      return await run;
    } finally {
      if (this.inflightResumes.get(threadId) === run) {
        this.inflightResumes.delete(threadId);
      }
    }
  }

  private markThreadNotResumable(threadId: string): void {
    let changed = false;
    const nextThreads = this.state.threads.map((t) => {
      if (t.id === threadId && t.canResume) {
        changed = true;
        return { ...t, canResume: false };
      }
      return t;
    });
    if (!changed) return;
    const next: T3LiveState = {
      ...this.state,
      threads: nextThreads,
    };
    this.state = next;
    this.lastSerialized = JSON.stringify(next);
    this.emitFn?.(this.snapshot());
  }

  private resolveEnvironmentId(): string | null {
    if (this.explicitEnvId !== undefined) {
      return this.explicitEnvId;
    }
    if (!this.activeDataDir) return null;

    const nowMs = this.now();
    if (
      this.cachedEnvIdAtMs !== null &&
      nowMs >= this.cachedEnvIdAtMs &&
      nowMs - this.cachedEnvIdAtMs < META_CACHE_TTL_MS
    ) {
      return this.cachedEnvId;
    }
    this.cachedEnvId = readEnvironmentId(this.activeDataDir);
    this.cachedEnvIdAtMs = nowMs;
    return this.cachedEnvId;
  }

  private resolveServerOriginCached(): string | null {
    if (!this.activeDataDir) return null;

    const nowMs = this.now();
    if (
      this.cachedServerOriginAtMs !== null &&
      nowMs >= this.cachedServerOriginAtMs &&
      nowMs - this.cachedServerOriginAtMs < META_CACHE_TTL_MS
    ) {
      return this.cachedServerOrigin;
    }
    this.cachedServerOrigin = readServerOrigin(this.activeDataDir);
    this.cachedServerOriginAtMs = nowMs;
    return this.cachedServerOrigin;
  }

  private resolveWebBaseUrl(): string | null {
    if (this.configuredWebBaseUrl) {
      return this.configuredWebBaseUrl;
    }
    return this.resolveServerOriginCached();
  }

  private resolveFocusOrigin(): string | null {
    const runtimeOrigin = this.resolveServerOriginCached();
    if (runtimeOrigin) return runtimeOrigin;
    return this.configuredWebBaseUrl;
  }

  private tryOpenDatabase(): void {
    if (this.db || !this.activeDbPath) return;
    if (!existsSync(this.activeDbPath)) return;

    try {
      const opened = new Database(this.activeDbPath, { readonly: true });
      try {
        opened.exec("PRAGMA busy_timeout = 1000");
      } catch {
        // Non-fatal if SQLite build rejects PRAGMA on readonly handle.
      }
      this.db = opened;
      this.ownsDb = true;
      this.hasActiveShellIndex = detectActiveShellIndex(opened);
      this.lastDataVersion = null;
      this.invalidateMetaCache();
    } catch {
      this.db = null;
      this.ownsDb = false;
      this.hasActiveShellIndex = false;
    }
  }

  private setupFileWatcher(): void {
    if (!this.activeDbPath) return;
    const dir = dirname(this.activeDbPath);
    if (!existsSync(dir)) return;

    const dbName = basename(this.activeDbPath);
    const walName = `${dbName}-wal`;

    try {
      this.watcher = watch(dir, (_event, filename) => {
        const name = filename?.toString();
        if (name && name !== dbName && name !== walName) return;
        if (this.watchDebounceTimer) clearTimeout(this.watchDebounceTimer);
        this.watchDebounceTimer = setTimeout(() => {
          this.watchDebounceTimer = null;
          this.poll();
        }, WATCH_DEBOUNCE_MS);
      });
      this.watcher.on("error", () => {});
    } catch {
      this.watcher = null;
    }
  }

  private computeNextState(): T3LiveState {
    const environmentId = this.resolveEnvironmentId();
    const webBaseUrl = this.resolveWebBaseUrl();

    if (!this.db && this.activeDbPath) {
      this.tryOpenDatabase();
    }

    if (!this.db) {
      return {
        available: false,
        environmentId,
        threads: [],
        webBaseUrl,
        error: this.activeDbPath
          ? `T3 Code database not found at ${redactHomePath(this.activeDbPath)}`
          : "T3 Code database unavailable",
      };
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const doneCutoffIso = new Date(nowMs - DONE_WINDOW_MS).toISOString();
    const failedCutoffIso = new Date(nowMs - FAILED_WINDOW_MS).toISOString();
    const waitEndCutoffIso = new Date(nowMs - WAITEND_WINDOW_MS).toISOString();
    const querySql = this.hasActiveShellIndex
      ? T3_LIVE_QUERY_INDEXED
      : T3_LIVE_QUERY_FALLBACK;

    try {
      const dataVersionBefore = this.ownsDb ? this.readDataVersion() : null;
      this.queryCount += 1;
      const rawRows = this.db
        .query<
          RawThreadRow,
          {
            $nowIso: string;
            $doneCutoffIso: string;
            $failedCutoffIso: string;
            $waitEndCutoffIso: string;
          }
        >(querySql)
        .all({
          $nowIso: nowIso,
          $doneCutoffIso: doneCutoffIso,
          $failedCutoffIso: failedCutoffIso,
          $waitEndCutoffIso: waitEndCutoffIso,
        });

      const threads: T3ThreadView[] = [];
      for (const raw of rawRows) {
        const mapped = mapRawRow(raw, nowMs);
        if (mapped) threads.push(mapped);
      }

      const sorted = sortThreads(threads);
      let nextExpiry = computeNextExpiryMs(sorted, nowMs);

      // Apply per-thread resume cooldown so stale DB rows during poll lag
      // cannot re-enable canResume immediately after a successful send.
      if (this.recentResumes.size > 0) {
        const byId = new Map(sorted.map((t) => [t.id, t]));
        for (const [id, untilMs] of this.recentResumes) {
          const item = byId.get(id);
          if (
            nowMs >= untilMs ||
            !item ||
            (item.phase !== "failed" && item.phase !== "limited")
          ) {
            this.recentResumes.delete(id);
          } else {
            item.canResume = false;
            nextExpiry = Math.min(nextExpiry, untilMs);
          }
        }
      }

      const nextSnoozeWakeMs = this.queryNextSnoozeWakeMs(
        nowMs,
        nowIso,
        failedCutoffIso,
      );
      nextExpiry = Math.min(nextExpiry, nextSnoozeWakeMs);

      this.consecutiveErrors = 0;
      this.nextExpiryMs = nextExpiry;
      if (this.ownsDb) {
        this.lastDataVersion = dataVersionBefore;
      }

      return {
        available: true,
        environmentId,
        threads: sorted,
        webBaseUrl,
        error: null,
      };
    } catch (err) {
      this.consecutiveErrors += 1;
      this.lastDataVersion = null;
      const message = err instanceof Error ? err.message : String(err);

      // On transient busy errors, preserve last good snapshot for up to 2 polls.
      if (this.state.available && this.consecutiveErrors < 3) {
        return {
          ...this.state,
          environmentId,
          webBaseUrl,
        };
      }

      return {
        available: false,
        environmentId,
        threads: [],
        webBaseUrl,
        error: redactHomePath(`Failed to read T3 Code database: ${message}`),
      };
    }
  }

  private queryNextSnoozeWakeMs(
    nowMs: number,
    nowIso: string,
    failedCutoffIso: string,
  ): number {
    if (!this.db) return Number.POSITIVE_INFINITY;
    try {
      const row = this.db
        .query<
          { nextSnooze: string | null },
          { $nowIso: string; $failedCutoffIso: string }
        >(T3_NEXT_SNOOZE_QUERY)
        .get({
          $nowIso: nowIso,
          $failedCutoffIso: failedCutoffIso,
        });
      const snoozeMs = parseTimestampMs(row?.nextSnooze);
      if (snoozeMs <= 0) return Number.POSITIVE_INFINITY;
      // SQL filter uses strict `< $nowIso`, so wake up at snoozeMs + 1 if equal.
      return snoozeMs > nowMs ? snoozeMs : nowMs + 1;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
}

export function createT3LiveProvider(
  options: T3LiveProviderOptions,
): T3LiveProvider {
  return new T3LiveProvider(options);
}
