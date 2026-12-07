import type { ComponentChildren, JSX } from "preact";
import { memo } from "preact/compat";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type {
  HyprlandState,
  WidgetId,
  WorkspaceInfo,
} from "../shared/types.ts";
import { BoardIcon } from "./icons.tsx";
import { formatLatencyMs, type LatencySnapshot } from "./latency.ts";
import { useKeyedInstantTap } from "./tactile.ts";
import type { ConnectionStatus, SendActionFn } from "./use-board-state.ts";

const LONG_PRESS_MS = 400;
const MOVE_CANCEL_PX = 14;

export type BoardViewMode = "board" | "canvas";

export interface TopBarDrawerItem {
  id: WidgetId;
  label: string;
  baseClassName?: string;
  className?: string;
  tooltip: string;
  ariaLabel?: string;
  indicator?: ComponentChildren;
}

export interface TopBarProps {
  hyprland: HyprlandState | undefined;
  locked: boolean;
  status: ConnectionStatus;
  reconnectAttempt: number;
  activeView?: BoardViewMode;
  onSelectView?: (view: BoardViewMode) => void;
  canvasUnread?: boolean;
  drawers?: readonly TopBarDrawerItem[];
  activeDrawerId?: WidgetId | null;
  onToggleDrawer?: (id: WidgetId) => void;
  rightSlot?: JSX.Element;
  latency?: LatencySnapshot;
  onPing?: () => void;
  sendAction: SendActionFn;
}

function statusLabel(status: ConnectionStatus, attempt: number): string {
  switch (status) {
    case "connected":
      return "Live";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return attempt > 0 ? `Retry #${attempt}` : "Reconnecting";
    case "disconnected":
      return "Offline";
  }
}

function statusTitle(status: ConnectionStatus, attempt: number): string {
  switch (status) {
    case "connected":
      return "Bridge connected (Live)";
    case "connecting":
      return "Connecting to OmaSlate Bridge";
    case "reconnecting":
      return attempt > 0
        ? `Reconnecting to OmaSlate Bridge (attempt #${attempt})`
        : "Reconnecting to OmaSlate Bridge";
    case "disconnected":
      return "Disconnected from OmaSlate Bridge";
  }
}

interface WorkspacePillProps {
  ws: WorkspaceInfo;
  active: boolean;
  locked: boolean;
  onFocus: (wsId: number) => void;
  onMoveActive: (wsId: number) => void;
}

function WorkspacePill({
  ws,
  active,
  locked,
  onFocus,
  onMoveActive,
}: WorkspacePillProps) {
  const [holding, setHolding] = useState(false);
  const [movedPulse, setMovedPulse] = useState(false);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerActiveRef = useRef(false);
  const longPressFiredRef = useRef(false);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);

  const clearHold = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setHolding(false);
  };

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    };
  }, []);

  const handlePointerDown = (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    pointerActiveRef.current = true;
    longPressFiredRef.current = false;
    startPosRef.current = { x: e.clientX, y: e.clientY };
    setHolding(true);

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!pointerActiveRef.current) return;
      longPressFiredRef.current = true;
      pointerActiveRef.current = false;
      setHolding(false);
      setMovedPulse(true);
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = setTimeout(() => setMovedPulse(false), 450);
      onMoveActive(ws.id);
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (e: JSX.TargetedPointerEvent<HTMLButtonElement>) => {
    if (!pointerActiveRef.current || !startPosRef.current) return;
    const dx = Math.abs(e.clientX - startPosRef.current.x);
    const dy = Math.abs(e.clientY - startPosRef.current.y);
    if (dx > MOVE_CANCEL_PX || dy > MOVE_CANCEL_PX) {
      pointerActiveRef.current = false;
      clearHold();
    }
  };

  const handlePointerUp = () => {
    const wasActive = pointerActiveRef.current;
    const didLongPress = longPressFiredRef.current;
    pointerActiveRef.current = false;
    clearHold();
    if (wasActive && !didLongPress) {
      onFocus(ws.id);
    }
  };

  const handlePointerCancel = () => {
    pointerActiveRef.current = false;
    clearHold();
  };

  const handleKeyDown = (e: JSX.TargetedKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (e.shiftKey) {
        onMoveActive(ws.id);
      } else {
        onFocus(ws.id);
      }
    }
  };

  const classes = [
    "ws-pill",
    active ? "ws-pill-active" : "",
    ws.windows > 0 ? "ws-pill-occupied" : "",
    holding ? "ws-pill-holding" : "",
    movedPulse ? "ws-pill-moved" : "",
    locked ? "ws-pill-locked" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      type="button"
      class={classes}
      aria-pressed={active}
      aria-label={`Workspace ${ws.name}${active ? " (active)" : ""}${ws.windows > 0 ? `, ${ws.windows} window${ws.windows === 1 ? "" : "s"}` : ""}`}
      title={`Tap: switch to WS ${ws.name} • Hold 400ms: move active window to WS ${ws.name}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={handlePointerCancel}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      <span class="ws-pill-label">{ws.name}</span>
      {ws.windows > 0 && <span class="ws-pill-dot" aria-hidden="true" />}
      <span class="ws-pill-hold-bar" aria-hidden="true" />
    </button>
  );
}

export const TopBar = memo(function TopBar({
  hyprland,
  locked,
  status,
  reconnectAttempt,
  activeView = "board",
  onSelectView,
  canvasUnread = false,
  drawers,
  activeDrawerId = null,
  onToggleDrawer,
  rightSlot,
  latency,
  onPing,
  sendAction,
}: TopBarProps) {
  const [optimisticActiveWs, setOptimisticActiveWs] = useState<
    number | string | null
  >(null);
  const [latencyOpen, setLatencyOpen] = useState(false);

  const focusSeqRef = useRef(0);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const ledBtnRef = useRef<HTMLButtonElement | null>(null);
  const getDrawerTapHandlers = useKeyedInstantTap();

  // Clear optimistic workspace highlight whenever Bridge reports an update.
  useEffect(() => {
    setOptimisticActiveWs(null);
  }, [hyprland?.activeWorkspaceId]);

  useEffect(() => {
    if (locked) {
      setOptimisticActiveWs(null);
    }
  }, [locked]);

  // Send a single live WS ping when diagnostics popover opens (zero background polling).
  useEffect(() => {
    if (!latencyOpen) return;
    onPing?.();
  }, [latencyOpen, onPing]);

  // Dismiss diagnostics popover on Escape or outside tap.
  useEffect(() => {
    if (!latencyOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLatencyOpen(false);
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (ledBtnRef.current?.contains(target)) return;
      setLatencyOpen(false);
    };

    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [latencyOpen]);

  const handleFocusWorkspace = useCallback(
    (id: number) => {
      const seq = ++focusSeqRef.current;
      if (!locked) {
        setOptimisticActiveWs(id);
      }
      void sendAction("core", "workspace.focus", { workspace: id }).then(
        (res) => {
          if (!res.ok && focusSeqRef.current === seq) {
            setOptimisticActiveWs(null);
          }
        },
      );
    },
    [locked, sendAction],
  );
  const handleMoveActiveWorkspace = useCallback(
    (id: number) => {
      void sendAction("core", "workspace.moveActive", { workspace: id });
    },
    [sendAction],
  );
  const hasDrawers = Boolean(onToggleDrawer && drawers && drawers.length > 0);
  const showQuietLed = status === "connected" && !locked;
  const hasWorkspaces = Boolean(
    hyprland?.available && hyprland.workspaces.length > 0,
  );
  const showCanvasUnread = Boolean(canvasUnread) && activeView !== "canvas";
  const boardViewTap = getDrawerTapHandlers("view:board", () =>
    onSelectView?.("board"),
  );
  const canvasViewTap = getDrawerTapHandlers("view:canvas", () =>
    onSelectView?.("canvas"),
  );

  return (
    <>
      <header class="top-bar">
        <div class="top-bar-left">
          <div class="mode-switcher" role="tablist" aria-label="View mode">
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "board"}
              class={`mode-tab ${activeView === "board" ? "mode-tab-active" : ""}`}
              title="Switch to OmaSlate Board"
              onPointerDown={boardViewTap.onPointerDown}
              onClick={boardViewTap.onClick}
            >
              BOARD
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeView === "canvas"}
              class={[
                "mode-tab",
                activeView === "canvas" ? "mode-tab-active" : "",
                showCanvasUnread ? "mode-tab-unread" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              title={
                showCanvasUnread
                  ? "Switch to Agent Canvas (new diagram)"
                  : "Switch to Agent Canvas"
              }
              onPointerDown={canvasViewTap.onPointerDown}
              onClick={canvasViewTap.onClick}
            >
              <span class="mode-tab-label">CANVAS</span>
              {showCanvasUnread && (
                <span class="mode-tab-unread-dot" aria-hidden="true" />
              )}
            </button>
          </div>

          {hasWorkspaces && (
            <span
              class="top-bar-divider mode-switcher-divider"
              aria-hidden="true"
            />
          )}

          {hasWorkspaces && (
            <nav class="workspace-strip" aria-label="Workspaces">
              {hyprland!.workspaces.map((ws) => {
                const isActive =
                  optimisticActiveWs !== null
                    ? ws.id === optimisticActiveWs ||
                      ws.name === optimisticActiveWs
                    : ws.active;
                return (
                  <WorkspacePill
                    key={ws.id}
                    ws={ws}
                    active={isActive}
                    locked={locked}
                    onFocus={handleFocusWorkspace}
                    onMoveActive={handleMoveActiveWorkspace}
                  />
                );
              })}
            </nav>
          )}
        </div>

        <div class="top-bar-right">
          {hasDrawers && (
            <div class="top-bar-drawers" role="group" aria-label="On-touch drawers">
              {drawers!.map((item) => {
                const isOpen = activeDrawerId === item.id;
                const baseClass = item.baseClassName ?? "numpad-toggle-btn";
                const extraClass =
                  item.className !== undefined
                    ? item.className
                    : isOpen
                      ? `${baseClass}-active`
                      : "";
                const classes = [baseClass, extraClass]
                  .filter(Boolean)
                  .join(" ");
                const tap = getDrawerTapHandlers(item.id, () =>
                  onToggleDrawer!(item.id),
                );
                return (
                  <button
                    key={item.id}
                    type="button"
                    class={classes}
                    aria-pressed={isOpen}
                    aria-label={item.ariaLabel ?? item.tooltip}
                    title={item.tooltip}
                    onPointerDown={tap.onPointerDown}
                    onClick={tap.onClick}
                  >
                    {item.indicator}
                    {item.indicator ? (
                      <span class="sw-toggle-label">{item.label}</span>
                    ) : (
                      item.label
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {hasDrawers && <span class="top-bar-divider" aria-hidden="true" />}

          <div class="top-bar-controls">
            {rightSlot}
            {showQuietLed ? (
              <button
                ref={ledBtnRef}
                type="button"
                class={`status-led-btn ${latencyOpen ? "status-led-btn-open" : ""}`}
                aria-expanded={latencyOpen}
                aria-haspopup="dialog"
                aria-controls="latency-popover"
                title="Bridge connected (Live) — tap for latency diagnostics"
                aria-label="Live — tap for latency diagnostics"
                onClick={() => setLatencyOpen((prev) => !prev)}
              >
                <span
                  class="status-led status-led-connected"
                  aria-hidden="true"
                />
              </button>
            ) : (
              <button
                ref={ledBtnRef}
                type="button"
                class={`status-led-btn status-led-btn-pills ${latencyOpen ? "status-led-btn-open" : ""}`}
                aria-expanded={latencyOpen}
                aria-haspopup="dialog"
                aria-controls="latency-popover"
                aria-label={`${statusLabel(status, reconnectAttempt)}${locked ? ", host locked" : ""} — tap for latency diagnostics`}
                title={`${statusTitle(status, reconnectAttempt)} — tap for latency diagnostics`}
                onClick={() => setLatencyOpen((prev) => !prev)}
              >
                {locked && (
                  <span
                    class="status-pill status-pill-locked"
                    role="status"
                  >
                    <BoardIcon name="lock" size={13} />
                    LOCKED
                  </span>
                )}
                {status !== "connected" && (
                  <span
                    class={`status-pill status-pill-${status}`}
                    role="status"
                  >
                    <span class="status-dot" aria-hidden="true" />
                    {statusLabel(status, reconnectAttempt)}
                  </span>
                )}
              </button>
            )}
          </div>
        </div>
      </header>

      {latencyOpen && (
        <div
          id="latency-popover"
          ref={popoverRef}
          class="latency-popover"
          role="dialog"
          aria-label="Latency diagnostics"
        >
          <div class="latency-popover-header">
            <div class="latency-popover-title-group">
              <span class="latency-popover-title">LATENCY</span>
              <span class={`latency-conn-badge latency-conn-${status}`}>
                <span class="latency-conn-dot" aria-hidden="true" />
                {statusLabel(status, reconnectAttempt)}
              </span>
            </div>
            <button
              type="button"
              class="latency-ping-btn"
              disabled={status !== "connected" || !onPing}
              aria-label="Send WebSocket ping"
              onClick={() => onPing?.()}
            >
              PING
            </button>
          </div>

          <div class="latency-ping-row">
            <span class="latency-ping-label">WS PING</span>
            <span class="latency-ping-value">
              {formatLatencyMs(latency?.lastPingMs ?? null)}
            </span>
          </div>

          <div
            class="latency-metrics-grid"
            role="table"
            aria-label="Action latency percentiles"
          >
            <div class="latency-grid-head" role="row">
              <span role="columnheader">METRIC</span>
              <span role="columnheader">P50</span>
              <span role="columnheader">P95</span>
            </div>
            {(
              [
                ["RTT", latency?.rtt],
                ["NET", latency?.net],
                ["BRIDGE", latency?.bridge],
                ["LOCK", latency?.lock],
                ["EXEC", latency?.exec],
              ] as const
            ).map(([label, summary]) => (
              <div key={label} class="latency-grid-row" role="row">
                <span class="latency-metric-name" role="cell">
                  {label}
                </span>
                <span class="latency-metric-val" role="cell">
                  {formatLatencyMs(summary?.p50 ?? null)}
                </span>
                <span class="latency-metric-val" role="cell">
                  {formatLatencyMs(summary?.p95 ?? null)}
                </span>
              </div>
            ))}
          </div>

          <div class="latency-recent-section">
            <div class="latency-recent-head">
              <span class="latency-recent-title">RECENT</span>
              <span class="latency-recent-count">
                {latency && latency.sampleCount > 0
                  ? `n=${latency.sampleCount}`
                  : "0 samples"}
              </span>
            </div>

            {!latency || latency.recent.length === 0 ? (
              <div class="latency-recent-empty">
                Tap any control to record latency
              </div>
            ) : (
              <ul class="latency-recent-list">
                {latency.recent.slice(0, 4).map((sample, idx) => (
                  <li
                    key={`${sample.at}-${sample.target}-${sample.action}-${idx}`}
                    class="latency-recent-row"
                  >
                    <span
                      class={`latency-sample-dot ${sample.ok ? "latency-sample-ok" : "latency-sample-err"}`}
                      aria-label={sample.ok ? "Success" : "Failed"}
                    />
                    <span
                      class="latency-sample-name"
                      title={`${sample.target}/${sample.action}`}
                    >
                      {sample.target}/{sample.action}
                    </span>
                    <span class="latency-sample-times">
                      <span class="latency-sample-rtt">
                        {formatLatencyMs(sample.rttMs)}
                      </span>
                      {sample.bridgeMs !== null && (
                        <span class="latency-sample-bridge">
                          ({sample.bridgeMs.toFixed(1)})
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {locked && (
        <div class="locked-banner" role="status" aria-live="polite">
          <BoardIcon name="lock" size={15} class="locked-banner-icon" />
          <span class="locked-banner-text">
            <strong>HOST LOCKED</strong> — Desktop actions are disabled while{" "}
            <code>hyprlock</code> is active (live read-only monitoring continues)
          </span>
        </div>
      )}
    </>
  );
});
