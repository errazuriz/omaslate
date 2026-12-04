import type { JSX } from "preact";
import { memo } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import type {
  T3LiveState,
  T3ThreadPhase,
  T3ThreadPrView,
  T3ThreadView,
} from "../../shared/types.ts";
import { BoardIcon } from "../icons.tsx";
import { SplitFlapCard } from "../split-flap.tsx";
import { useChime } from "../use-chime.ts";
import type { WidgetViewProps } from "../widget-registry.tsx";

const PHASE_LABELS: Record<T3ThreadPhase, string> = {
  perm: "APPROVE",
  input: "ANSWER",
  failed: "FAILED",
  limited: "LIMIT",
  working: "WORKING",
  starting: "STARTING",
  waiting: "WAITING",
  done: "DONE",
};

const URGENT_PHASES = new Set<T3ThreadPhase>(["perm", "input", "failed"]);
const CHIME_PHASES = new Set<T3ThreadPhase>(["perm", "input", "failed", "done"]);
const RESUME_TIMEOUT_MS = 15_000;

const CHIME_PRIORITY: Record<T3ThreadPhase, number> = {
  perm: 0,
  input: 1,
  failed: 2,
  limited: 3,
  working: 4,
  starting: 5,
  waiting: 6,
  done: 7,
};

// T3 project icon Tailwind color names mapped to crisp dark-friendly tints.
const PROJECT_COLOR_MAP: Record<string, string> = {
  red: "#f87171",
  rose: "#fb7185",
  pink: "#f472b6",
  fuchsia: "#e879f9",
  purple: "#c084fc",
  violet: "#a78bfa",
  indigo: "#818cf8",
  blue: "#60a5fa",
  sky: "#38bdf8",
  cyan: "#22d3ee",
  teal: "#2dd4bf",
  emerald: "#34d399",
  green: "#4ade80",
  lime: "#a3e635",
  yellow: "#facc15",
  amber: "#fbbf24",
  orange: "#fb923c",
  gray: "#94a3b8",
  slate: "#94a3b8",
  zinc: "#a1a1aa",
  neutral: "#a3a3a3",
  stone: "#a8a29e",
};

function resolveProjectColor(name: string): string | undefined {
  if (!name) return undefined;
  return PROJECT_COLOR_MAP[name.toLowerCase()];
}

export function formatElapsed(since: string | null, ended: string | null, nowMs: number): string {
  const startMs = since ? Date.parse(since) : Number.NaN;
  if (Number.isNaN(startMs)) return "";

  const endMs = ended ? Date.parse(ended) : nowMs;
  const safeEnd = Number.isNaN(endMs) ? nowMs : endMs;
  const totalSec = Math.max(0, Math.floor((safeEnd - startMs) / 1000));

  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");

  if (hours > 0) return `${hours}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

function prToneClass(pr: T3ThreadPrView): string {
  if (pr.state === "merged") return "t3-pr-merged";
  if (pr.state === "closed" || pr.checks === "failure") return "t3-pr-fail";
  if (pr.checks === "pending") return "t3-pr-pending";
  if (pr.checks === "success") return "t3-pr-pass";
  return "t3-pr-open";
}

function threadTransitionKey(t: T3ThreadView): string {
  const stamp = t.ended || t.since || "";
  return `${t.phase}@${stamp}`;
}

interface T3ElapsedProps {
  since: string | null;
  ended: string | null;
}

const T3Elapsed = memo(function T3Elapsed({ since, ended }: T3ElapsedProps) {
  const isLive = !ended && since !== null;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!isLive) return;
    setNowMs(Date.now());
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [isLive, since]);

  const text = formatElapsed(since, ended, nowMs);
  if (!text) return null;
  return <span class="t3-elapsed">{text}</span>;
});

export const T3LiveWidget = memo(function T3LiveWidget({
  config,
  state,
  locked,
  sendAction,
}: WidgetViewProps<T3LiveState>) {
  const chime = useChime();
  const [resumingIds, setResumingIds] = useState<Record<string, number>>({});
  const initializedRef = useRef(false);
  const seenRef = useRef<Map<string, string>>(new Map());

  const threads = state?.threads ?? [];

  // Clear optimistic "Resuming…" markers once thread leaves stopped phase or after 15s
  // (scheduled via setTimeout so expiry works even when no active !ended timers are ticking).
  useEffect(() => {
    const entries = Object.entries(resumingIds);
    if (entries.length === 0) return;
    const byId = new Map(threads.map((t) => [t.id, t]));
    const now = Date.now();
    let changed = false;
    let earliestExpiryMs = Number.POSITIVE_INFINITY;
    const next: Record<string, number> = {};

    for (const [id, ts] of entries) {
      const current = byId.get(id);
      const expiresAt = ts + RESUME_TIMEOUT_MS;
      if (current && current.canResume && now < expiresAt) {
        next[id] = ts;
        if (expiresAt < earliestExpiryMs) {
          earliestExpiryMs = expiresAt;
        }
      } else {
        changed = true;
      }
    }

    if (changed) {
      setResumingIds(next);
      return;
    }

    if (Number.isFinite(earliestExpiryMs)) {
      const delay = Math.max(0, earliestExpiryMs - now);
      const timer = setTimeout(() => {
        const checkNow = Date.now();
        setResumingIds((prev) => {
          let pruned = false;
          const remaining: Record<string, number> = {};
          for (const [id, ts] of Object.entries(prev)) {
            if (checkNow - ts < RESUME_TIMEOUT_MS) {
              remaining[id] = ts;
            } else {
              pruned = true;
            }
          }
          return pruned ? remaining : prev;
        });
      }, delay);
      return () => clearTimeout(timer);
    }
  }, [threads, resumingIds]);

  // Detect attention phase transitions for optional Web Audio chime (never on initial load).
  useEffect(() => {
    if (!state || !state.available) return;

    const nextSeen = new Map<string, string>();
    for (const t of state.threads) {
      nextSeen.set(t.id, threadTransitionKey(t));
    }

    if (!initializedRef.current) {
      initializedRef.current = true;
      seenRef.current = nextSeen;
      return;
    }

    let chimePhase: T3ThreadPhase | null = null;
    for (const t of state.threads) {
      if (!CHIME_PHASES.has(t.phase)) continue;
      const key = threadTransitionKey(t);
      if (seenRef.current.get(t.id) !== key) {
        if (
          chimePhase === null ||
          CHIME_PRIORITY[t.phase] < CHIME_PRIORITY[chimePhase]
        ) {
          chimePhase = t.phase;
        }
      }
    }

    seenRef.current = nextSeen;

    if (chimePhase !== null && chime.enabled) {
      chime.playForPhase(chimePhase);
    }
  }, [state, chime.enabled, chime.playForPhase]);

  const urgentCount = threads.filter((t) => t.phase === "perm" || t.phase === "input").length;
  const failedCount = threads.filter((t) => t.phase === "failed" || t.phase === "limited").length;
  const liveCount = threads.filter((t) => t.phase === "working" || t.phase === "starting").length;
  const waitingCount = threads.filter((t) => t.phase === "waiting").length;

  const handleFocus = (threadId: string) => {
    sendAction("focus", { threadId });
  };

  const handleResume = (e: MouseEvent, threadId: string) => {
    e.stopPropagation();
    if (locked) {
      sendAction("resume", { threadId });
      return;
    }
    setResumingIds((prev) => ({ ...prev, [threadId]: Date.now() }));
    sendAction("resume", { threadId });
  };

  return (
    <div class="widget-t3-live">
      <div class="widget-card-header t3-card-header">
        <span class="widget-card-title">{config.title ?? config.id}</span>

        <div class="t3-header-controls">
          <div class="t3-counts" aria-live="polite">
            {!state ? (
              <SplitFlapCard
                key="status"
                className="t3-count-pill"
                toneClass="t3-count-muted"
                value="CONNECTING…"
              />
            ) : !state.available ? (
              <SplitFlapCard
                key="status"
                className="t3-count-pill"
                toneClass="t3-count-danger"
                value="OFFLINE"
              />
            ) : threads.length === 0 ? (
              <SplitFlapCard
                key="status"
                className="t3-count-pill"
                toneClass="t3-count-muted"
                value="ALL QUIET"
              />
            ) : (
              <>
                {urgentCount > 0 && (
                  <SplitFlapCard
                    key="urgent"
                    className="t3-count-pill"
                    toneClass="t3-count-urgent"
                    value={`${urgentCount} NEED YOU`}
                  />
                )}
                {failedCount > 0 && (
                  <SplitFlapCard
                    key="failed"
                    className="t3-count-pill"
                    toneClass="t3-count-failed"
                    value={`${failedCount} STOPPED`}
                  />
                )}
                {liveCount > 0 && (
                  <SplitFlapCard
                    key="live"
                    className="t3-count-pill"
                    toneClass="t3-count-live"
                    value={`${liveCount} LIVE`}
                  />
                )}
                {waitingCount > 0 && (
                  <SplitFlapCard
                    key="waiting"
                    className="t3-count-pill"
                    toneClass="t3-count-muted"
                    value={`${waitingCount} WAITING`}
                  />
                )}
                {urgentCount === 0 &&
                  failedCount === 0 &&
                  liveCount === 0 &&
                  waitingCount === 0 && (
                    <SplitFlapCard
                      key="done"
                      className="t3-count-pill"
                      toneClass="t3-count-done"
                      value={`${threads.length} DONE`}
                    />
                  )}
              </>
            )}
          </div>

          <button
            type="button"
            class={`t3-chime-btn ${chime.enabled ? "t3-chime-btn-on" : ""}`}
            aria-pressed={chime.enabled}
            aria-label={chime.enabled ? "Disable alert chime" : "Enable alert chime"}
            title={
              chime.enabled
                ? "Alert chime ON (tap to mute)"
                : "Alert chime OFF (tap to enable)"
            }
            onClick={chime.toggle}
          >
            <BoardIcon name={chime.enabled ? "bell" : "bell-off"} size={14} />
            <span>{chime.enabled ? "CHIME" : "MUTE"}</span>
          </button>
        </div>
      </div>

      <div class="widget-card-body t3-card-body">
        {!state ? (
          <div class="t3-empty">
            <div class="t3-empty-title">Connecting to T3 Code…</div>
            <div class="t3-empty-sub">Waiting for live thread feed from Bridge</div>
          </div>
        ) : !state.available ? (
          <div class="t3-empty">
            <div class="t3-empty-title">T3 Code Feed Unavailable</div>
            <div class="t3-empty-sub">
              {state.error ?? "Waiting for ~/.t3/userdata/statev2.sqlite on Host"}
            </div>
          </div>
        ) : threads.length === 0 ? (
          <div class="t3-empty">
            <div class="t3-empty-title">No Active Threads</div>
            <div class="t3-empty-sub">
              Live, waiting, failed, and recently completed T3 Code threads appear here
            </div>
          </div>
        ) : (
          <div class="t3-list" role="list">
            {threads.map((thread) => {
              const isUrgent = URGENT_PHASES.has(thread.phase);
              const isResuming = Boolean(resumingIds[thread.id]);
              const projectHex = resolveProjectColor(thread.projectColor);

              const projectStyle: JSX.CSSProperties & Record<string, string> = projectHex
                ? { "--project-color": projectHex }
                : {};

              return (
                <div
                  key={thread.id}
                  role="listitem"
                  class={`t3-row t3-row-${thread.phase} ${isUrgent ? "t3-row-urgent" : ""} ${locked ? "t3-row-locked" : ""}`}
                  tabIndex={0}
                  aria-label={`${PHASE_LABELS[thread.phase]}: ${thread.title}`}
                  onClick={() => handleFocus(thread.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleFocus(thread.id);
                    }
                  }}
                >
                  <div class="t3-row-lead">
                    <SplitFlapCard
                      className="t3-badge"
                      toneClass={`t3-badge-${thread.phase}`}
                      value={PHASE_LABELS[thread.phase]}
                    />
                    <T3Elapsed since={thread.since} ended={thread.ended} />
                  </div>

                  <div class="t3-row-body">
                    <div class="t3-row-top">
                      <span class="t3-title">{thread.title}</span>
                    </div>

                    <div class="t3-row-meta">
                      {thread.project && (
                        <span
                          class={`t3-project-pill ${projectHex ? "t3-project-tinted" : ""}`}
                          style={projectStyle}
                        >
                          <span class="t3-project-dot" aria-hidden="true" />
                          <span>{thread.project}</span>
                        </span>
                      )}
                      {thread.pr && (
                        <span class={`t3-meta-tag ${prToneClass(thread.pr)}`}>
                          <BoardIcon name="git-pull-request" size={12} />
                          <span>#{thread.pr.number}</span>
                        </span>
                      )}
                      {thread.issue && (
                        <span class="t3-meta-tag t3-issue-tag">{thread.issue}</span>
                      )}
                    </div>

                    {thread.summary && (
                      <div class="t3-summary">{thread.summary}</div>
                    )}
                  </div>

                  {thread.canResume && (
                    <div
                      class="t3-row-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        class={`t3-action-btn t3-resume-btn ${isResuming ? "t3-resume-busy" : ""}`}
                        disabled={isResuming}
                        aria-label={`Resume ${thread.title}`}
                        onClick={(e) => handleResume(e, thread.id)}
                      >
                        <BoardIcon name="play" size={13} />
                        <span>{isResuming ? "RESUMING" : "RESUME"}</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
