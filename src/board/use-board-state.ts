import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type {
  ActionResult,
  BoardState,
  BoardStatePatch,
  ClientMessage,
  ServerMessage,
} from "../shared/types.ts";
import {
  LatencyTracker,
  roundMs,
  type LatencySnapshot,
} from "./latency.ts";

export type ConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

export interface BoardToast {
  id: number;
  kind: "info" | "error";
  message: string;
}

export type SendActionFn = (
  target: string,
  action: string,
  payload?: unknown,
) => Promise<ActionResult>;

export interface UseBoardStateResult {
  state: BoardState | null;
  status: ConnectionStatus;
  reconnectAttempt: number;
  toast: BoardToast | null;
  latency: LatencySnapshot;
  sendAction: SendActionFn;
  sendPing: () => number | null;
}

interface PendingActionEntry {
  target: string;
  action: string;
  sentAt: number;
  resolve: (result: ActionResult) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 15_000;
const ACTION_TIMEOUT_MS = 10_000;
const STALE_PONG_TIMEOUT_MS = 2_500;
export const LAST_RELOADED_BUILD_STORAGE_KEY = "omaslate.lastReloadedBuildId";

export interface BuildReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function shouldAutoReloadForBuild(
  clientBuildId: string | null,
  serverBuildId: string | undefined,
  lastReloadedBuildId: string | null,
): boolean {
  const client = clientBuildId?.trim() ?? "";
  const server = serverBuildId?.trim() ?? "";
  const lastReloaded = lastReloadedBuildId?.trim() ?? "";
  if (!client || !server) return false;
  if (client === server) return false;
  if (lastReloaded === server) return false;
  return true;
}

export function tryClaimBuildAutoReload(
  clientBuildId: string | null,
  serverBuildId: string | undefined,
  storage: BuildReloadStorage | null | undefined,
): boolean {
  if (!storage) return false;
  let lastReloaded: string | null = null;
  try {
    lastReloaded = storage.getItem(LAST_RELOADED_BUILD_STORAGE_KEY);
  } catch {
    return false;
  }
  const normalizedServerBuildId = serverBuildId?.trim() ?? "";
  if (
    !shouldAutoReloadForBuild(
      clientBuildId,
      normalizedServerBuildId,
      lastReloaded,
    )
  ) {
    return false;
  }
  let persisted = false;
  try {
    storage.setItem(LAST_RELOADED_BUILD_STORAGE_KEY, normalizedServerBuildId);
    persisted = true;
  } catch {
    // Ignore storage quota or privacy-mode errors; never reload without persisting the guard.
  }
  return persisted;
}

export function applyPatch(prev: BoardState, patch: BoardStatePatch): BoardState {
  const hasRemoved = Boolean(
    patch.removedWidgets && patch.removedWidgets.length > 0,
  );
  const widgetEntries = patch.widgets ? Object.entries(patch.widgets) : [];

  let nextWidgets = prev.widgets;
  if (hasRemoved || widgetEntries.length > 0) {
    nextWidgets = { ...prev.widgets };

    if (patch.removedWidgets) {
      for (const id of patch.removedWidgets) {
        delete nextWidgets[id];
      }
    }

    for (const [id, widgetState] of widgetEntries) {
      nextWidgets[id] = widgetState;
    }
  }

  const {
    widgets: _w,
    removedWidgets: _r,
    ...topLevel
  } = patch;

  return {
    ...prev,
    ...topLevel,
    widgets: nextWidgets,
  };
}

function getWebSocketUrl(): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

export function useBoardState(): UseBoardStateResult {
  const [state, setState] = useState<BoardState | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [toast, setToast] = useState<BoardToast | null>(null);

  const latencyTrackerRef = useRef<LatencyTracker | null>(null);
  if (!latencyTrackerRef.current) {
    latencyTrackerRef.current = new LatencyTracker(30);
  }
  const [latency, setLatency] = useState<LatencySnapshot>(() =>
    latencyTrackerRef.current!.snapshot(),
  );

  const wsRef = useRef<WebSocket | null>(null);
  const attemptRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const staleProbeClientTimeRef = useRef<number | null>(null);
  const snapshotReceivedRef = useRef(false);
  const pendingActionsRef = useRef<Map<string, PendingActionEntry>>(new Map());
  const seqRef = useRef(0);

  const showToast = useCallback((kind: "info" | "error", message: string) => {
    const id = ++seqRef.current;
    setToast({ id, kind, message });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast((current) => (current?.id === id ? null : current));
    }, 4000);
  }, []);

  const clearStaleTimer = useCallback(() => {
    if (staleTimerRef.current) {
      clearTimeout(staleTimerRef.current);
      staleTimerRef.current = null;
    }
    staleProbeClientTimeRef.current = null;
  }, []);

  const rejectPendingActions = useCallback((message: string) => {
    const pending = pendingActionsRef.current;
    if (pending.size === 0) return;
    const entries = Array.from(pending.values());
    pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timeoutId);
      entry.resolve({
        ok: false,
        code: "command_failed",
        message,
      });
    }
  }, []);

  const sendPing = useCallback((): number | null => {
    const socket = wsRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const clientTime = performance.now();
    const msg: ClientMessage = {
      type: "ping",
      clientTime,
    };
    try {
      socket.send(JSON.stringify(msg));
      return clientTime;
    } catch {
      // Ignore send errors on closing socket.
      return null;
    }
  }, []);

  useEffect(() => {
    let disposed = false;

    const connect = () => {
      if (disposed) return;

      const isRetry = attemptRef.current > 0;
      setStatus(isRetry ? "reconnecting" : "connecting");

      snapshotReceivedRef.current = false;
      const socket = new WebSocket(getWebSocketUrl());
      wsRef.current = socket;

      socket.addEventListener("open", () => {
        if (disposed) {
          socket.close();
          return;
        }
        setStatus("connecting");
      });

      socket.addEventListener("message", (event) => {
        if (disposed) return;
        let msg: ServerMessage;
        try {
          msg = JSON.parse(String(event.data)) as ServerMessage;
        } catch {
          return;
        }

        if (msg.type === "snapshot") {
          clearStaleTimer();
          const clientBuildId =
            typeof document !== "undefined"
              ? (document
                  .querySelector('meta[name="omaslate-build-id"]')
                  ?.getAttribute("content") ?? null)
              : null;
          let storage: BuildReloadStorage | null = null;
          try {
            storage =
              typeof sessionStorage !== "undefined" ? sessionStorage : null;
          } catch {
            storage = null;
          }
          if (tryClaimBuildAutoReload(clientBuildId, msg.state.buildId, storage)) {
            window.location.reload();
            return;
          }
          attemptRef.current = 0;
          setReconnectAttempt(0);
          snapshotReceivedRef.current = true;
          setStatus("connected");
          setState(msg.state);
        } else if (msg.type === "patch") {
          setState((prev) => (prev ? applyPatch(prev, msg.patch) : prev));
        } else if (msg.type === "error") {
          showToast("error", msg.error.message);
        } else if (msg.type === "pong") {
          if (
            staleProbeClientTimeRef.current !== null &&
            typeof msg.clientTime === "number" &&
            msg.clientTime >= staleProbeClientTimeRef.current
          ) {
            clearStaleTimer();
          }
          const pingRttMs = roundMs(performance.now() - msg.clientTime);
          latencyTrackerRef.current!.recordPing(pingRttMs);
          setLatency(latencyTrackerRef.current!.snapshot());
        } else if (msg.type === "action_ack") {
          const result: ActionResult = msg.result;
          if (msg.requestId) {
            const entry = pendingActionsRef.current.get(msg.requestId);
            if (entry) {
              pendingActionsRef.current.delete(msg.requestId);
              clearTimeout(entry.timeoutId);
              const rttMs = roundMs(performance.now() - entry.sentAt);
              latencyTrackerRef.current!.recordAction({
                target: msg.target,
                action: msg.action,
                rttMs,
                timing: result.timing,
                ok: result.ok,
              });
              setLatency(latencyTrackerRef.current!.snapshot());
              entry.resolve(result);
            }
          }
          if (!result.ok) {
            showToast(
              "error",
              result.message ?? `Action "${msg.action}" failed`,
            );
          } else if (msg.target === "core" && msg.action === "workspace.moveActive") {
            showToast("info", result.message ?? "Moved active window to workspace");
          }
        }
      });

      socket.addEventListener("close", () => {
        if (disposed) return;
        clearStaleTimer();
        rejectPendingActions("Disconnected before action acknowledged");
        if (wsRef.current === socket) {
          wsRef.current = null;
          snapshotReceivedRef.current = false;
        }
        attemptRef.current += 1;
        setReconnectAttempt(attemptRef.current);
        setStatus("reconnecting");

        const delay = Math.min(
          MAX_BACKOFF_MS,
          INITIAL_BACKOFF_MS * 2 ** (attemptRef.current - 1),
        );
        timerRef.current = setTimeout(connect, delay);
      });

      socket.addEventListener("error", () => {
        // Close event handles reconnect scheduling.
      });
    };

    const probeSocketOnWake = () => {
      if (disposed) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") {
        return;
      }
      const socket = wsRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      const clientTime = sendPing();
      clearStaleTimer();
      staleProbeClientTimeRef.current = clientTime;
      staleTimerRef.current = setTimeout(() => {
        staleTimerRef.current = null;
        staleProbeClientTimeRef.current = null;
        if (!disposed && wsRef.current === socket && socket.readyState === WebSocket.OPEN) {
          socket.close();
        }
      }, STALE_PONG_TIMEOUT_MS);
    };

    connect();

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", probeSocketOnWake);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("pageshow", probeSocketOnWake);
    }

    return () => {
      disposed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", probeSocketOnWake);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("pageshow", probeSocketOnWake);
      }
      clearStaleTimer();
      rejectPendingActions("Disconnected before action acknowledged");
      if (timerRef.current) clearTimeout(timerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      snapshotReceivedRef.current = false;
      setStatus("disconnected");
    };
  }, [showToast, clearStaleTimer, rejectPendingActions, sendPing]);

  const sendAction = useCallback<SendActionFn>(
    (target: string, action: string, payload?: unknown) => {
      const socket = wsRef.current;
      if (
        !socket ||
        socket.readyState !== WebSocket.OPEN ||
        !snapshotReceivedRef.current
      ) {
        const message =
          socket && socket.readyState === WebSocket.OPEN
            ? "Bridge is connecting"
            : "Bridge is disconnected";
        showToast("error", message);
        return Promise.resolve<ActionResult>({
          ok: false,
          code: "command_failed",
          message,
        });
      }
      const requestId = `ui-${++seqRef.current}`;
      const sentAt = performance.now();
      const msg: ClientMessage = {
        type: "action",
        requestId,
        target,
        action,
        ...(payload !== undefined ? { payload } : {}),
      };

      return new Promise<ActionResult>((resolve) => {
        const timeoutId = setTimeout(() => {
          pendingActionsRef.current.delete(requestId);
          resolve({
            ok: false,
            code: "command_failed",
            message: `Action "${action}" timed out`,
          });
        }, ACTION_TIMEOUT_MS);

        pendingActionsRef.current.set(requestId, {
          target,
          action,
          sentAt,
          resolve,
          timeoutId,
        });

        try {
          socket.send(JSON.stringify(msg));
        } catch {
          pendingActionsRef.current.delete(requestId);
          clearTimeout(timeoutId);
          resolve({
            ok: false,
            code: "command_failed",
            message: "Disconnected before action acknowledged",
          });
        }
      });
    },
    [showToast],
  );

  return {
    state,
    status,
    reconnectAttempt,
    toast,
    latency,
    sendAction,
    sendPing,
  };
}
