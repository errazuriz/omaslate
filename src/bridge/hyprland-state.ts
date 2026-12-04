import { existsSync } from "node:fs";
import type { Socket } from "bun";
import {
  DEFAULT_HYPRLAND_STATE,
  type ActiveWindowInfo,
  type HyprlandState,
  type WorkspaceInfo,
} from "../shared/types.ts";
import { createBunCommandRunner, type RunCommand } from "./action-executor.ts";
import {
  DEFAULT_HYPRLAND_SOCKET1_TIMEOUT_MS,
  queryHyprlandSocket1,
  resolveHyprlandSocketPaths,
} from "./hyprland-ipc.ts";

export { queryHyprlandSocket1, resolveHyprlandSocketPaths };

export interface HyprlandStateOptions {
  runCommand?: RunCommand;
  debounceMs?: number;
  reconnectMs?: number;
  minWorkspaces?: number;
  socket1Path?: string | null;
  socket2Path?: string | null;
  instanceSignature?: string | null;
}

const MAX_SOCKET_BUFFER_BYTES = 256 * 1024;

const RELEVANT_EVENTS = new Set([
  "workspace",
  "workspacev2",
  "focusedmon",
  "focusedmonv2",
  "activewindow",
  "activewindowv2",
  "windowtitlev2",
  "openwindow",
  "closewindow",
  "movewindow",
  "movewindowv2",
  "createworkspace",
  "createworkspacev2",
  "destroyworkspace",
  "destroyworkspacev2",
  "renameworkspace",
]);

interface RawHyprWorkspace {
  id?: unknown;
  name?: unknown;
  windows?: unknown;
}

interface RawHyprActiveWindow {
  title?: unknown;
  class?: unknown;
  address?: unknown;
}

function parseJsonSafe<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkspaceArray(value: unknown): value is RawHyprWorkspace[] {
  return Array.isArray(value);
}

function isRawHyprObject(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}

export class HyprlandStateModule {
  private readonly runCommand: RunCommand;
  private readonly hasCustomRunCommand: boolean;
  private readonly debounceMs: number;
  private readonly reconnectMs: number;
  private readonly minWorkspaces: number;
  private readonly explicitSocket1Path: string | null | undefined;
  private readonly explicitSocket2Path: string | null | undefined;
  private readonly explicitInstanceSignature: string | null | undefined;

  private state: HyprlandState = structuredClone(DEFAULT_HYPRLAND_STATE);
  private lastSerialized = JSON.stringify(this.state);
  private onChange: ((state: HyprlandState) => void) | null = null;
  private running = false;
  private active = true;
  private dirtyWhileIdle = false;
  private socket: Socket<undefined> | null = null;
  private buffer = "";
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshing = false;
  private refreshQueued = false;

  constructor(options: HyprlandStateOptions = {}) {
    this.hasCustomRunCommand = options.runCommand !== undefined;
    this.runCommand =
      options.runCommand ??
      createBunCommandRunner({ timeoutMs: 3000, killOnTimeout: true });
    this.debounceMs = options.debounceMs ?? 80;
    this.reconnectMs = options.reconnectMs ?? 3000;
    this.minWorkspaces = options.minWorkspaces ?? 5;
    this.explicitSocket1Path = options.socket1Path;
    this.explicitSocket2Path = options.socket2Path;
    this.explicitInstanceSignature = options.instanceSignature;
  }

  public snapshot(): HyprlandState {
    return structuredClone(this.state);
  }

  public start(onChange: (state: HyprlandState) => void): void {
    this.stop();
    this.onChange = onChange;
    this.running = true;
    this.active = true;
    this.dirtyWhileIdle = false;

    void this.refresh();
    this.connectSocket();
  }

  public stop(): void {
    this.running = false;
    this.active = false;
    this.dirtyWhileIdle = false;
    this.onChange = null;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.end();
      } catch {
        // Ignore socket teardown errors.
      }
      this.socket = null;
    }
    this.buffer = "";
  }

  public setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;

    if (!active) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
        this.dirtyWhileIdle = true;
      }
      return;
    }

    if (this.running && this.dirtyWhileIdle) {
      this.dirtyWhileIdle = false;
      void this.refresh();
    }
  }

  public async refresh(): Promise<HyprlandState> {
    if (this.refreshing) {
      this.refreshQueued = true;
      return this.snapshot();
    }

    this.refreshing = true;
    try {
      const next = await this.queryHyprlandState();
      this.applyState(next);
      return this.snapshot();
    } finally {
      this.refreshing = false;
      if (this.refreshQueued && this.running) {
        this.refreshQueued = false;
        void this.refresh();
      }
    }
  }

  private resolveInstanceSignature(): string {
    if (this.explicitInstanceSignature !== undefined) {
      return (this.explicitInstanceSignature ?? "").trim();
    }
    return process.env.HYPRLAND_INSTANCE_SIGNATURE?.trim() ?? "";
  }

  private async queryParsedJson<T>(
    socketCommand: string,
    hyprctlCommand: string,
    socket1Path: string | null,
    isValid: (value: unknown) => value is T,
  ): Promise<T | null> {
    if (socket1Path) {
      const direct = await queryHyprlandSocket1(
        socket1Path,
        socketCommand,
        DEFAULT_HYPRLAND_SOCKET1_TIMEOUT_MS,
      );
      if (direct !== null) {
        const parsed = parseJsonSafe<unknown>(direct);
        if (parsed !== null && isValid(parsed)) {
          return parsed;
        }
      }
    }

    const res = await this.runCommand(["hyprctl", "-j", hyprctlCommand]);
    if (res.exitCode !== 0) {
      return null;
    }
    const parsed = parseJsonSafe<unknown>(res.stdout);
    return parsed !== null && isValid(parsed) ? parsed : null;
  }

  private async queryHyprlandState(): Promise<HyprlandState> {
    if (!this.resolveInstanceSignature()) {
      return structuredClone(DEFAULT_HYPRLAND_STATE);
    }

    try {
      const socket1Path =
        this.explicitSocket1Path !== undefined
          ? this.explicitSocket1Path
          : this.hasCustomRunCommand
            ? null
            : resolveHyprlandSocketPaths().socket1;
      const [rawWorkspaces, rawActiveWs, rawActiveWin] = await Promise.all([
        this.queryParsedJson<RawHyprWorkspace[]>(
          "j/workspaces",
          "workspaces",
          socket1Path,
          isWorkspaceArray,
        ),
        this.queryParsedJson<RawHyprWorkspace>(
          "j/activeworkspace",
          "activeworkspace",
          socket1Path,
          isRawHyprObject,
        ),
        this.queryParsedJson<RawHyprActiveWindow>(
          "j/activewindow",
          "activewindow",
          socket1Path,
          isRawHyprObject,
        ),
      ]);

      if (rawWorkspaces === null || rawActiveWs === null) {
        return structuredClone(DEFAULT_HYPRLAND_STATE);
      }

      const activeWorkspaceId =
        typeof rawActiveWs?.id === "number" && Number.isInteger(rawActiveWs.id)
          ? rawActiveWs.id
          : null;

      const wsMap = new Map<number, WorkspaceInfo>();
      for (let i = 1; i <= this.minWorkspaces; i++) {
        wsMap.set(i, {
          id: i,
          name: String(i),
          windows: 0,
          active: activeWorkspaceId === i,
        });
      }

      for (const entry of rawWorkspaces) {
        if (
          typeof entry.id !== "number" ||
          !Number.isInteger(entry.id) ||
          entry.id <= 0
        ) {
          continue;
        }
        const name =
          typeof entry.name === "string" && entry.name.trim().length > 0
            ? entry.name.trim()
            : String(entry.id);
        const windows =
          typeof entry.windows === "number" && Number.isFinite(entry.windows)
            ? Math.max(0, Math.round(entry.windows))
            : 0;

        wsMap.set(entry.id, {
          id: entry.id,
          name,
          windows,
          active: activeWorkspaceId === entry.id,
        });
      }

      if (activeWorkspaceId !== null && activeWorkspaceId > 0 && !wsMap.has(activeWorkspaceId)) {
        const activeName =
          typeof rawActiveWs?.name === "string" && rawActiveWs.name.trim().length > 0
            ? rawActiveWs.name.trim()
            : String(activeWorkspaceId);
        wsMap.set(activeWorkspaceId, {
          id: activeWorkspaceId,
          name: activeName,
          windows:
            typeof rawActiveWs?.windows === "number"
              ? Math.max(0, Math.round(rawActiveWs.windows))
              : 0,
          active: true,
        });
      }

      const workspaces = Array.from(wsMap.values()).sort((a, b) => a.id - b.id);

      let activeWindow: ActiveWindowInfo | null = null;
      if (rawActiveWin) {
        const title = typeof rawActiveWin.title === "string" ? rawActiveWin.title.trim() : "";
        const winClass =
          typeof rawActiveWin.class === "string" ? rawActiveWin.class.trim() : "";
        const address =
          typeof rawActiveWin.address === "string" && rawActiveWin.address.length > 0
            ? rawActiveWin.address
            : undefined;

        if (title.length > 0 || winClass.length > 0) {
          activeWindow = {
            title: title || winClass,
            class: winClass || "window",
            ...(address ? { address } : {}),
          };
        }
      }

      return {
        available: true,
        workspaces,
        activeWorkspaceId,
        activeWindow,
      };
    } catch {
      return structuredClone(DEFAULT_HYPRLAND_STATE);
    }
  }

  private applyState(next: HyprlandState): void {
    const serialized = JSON.stringify(next);
    if (serialized === this.lastSerialized) return;
    this.lastSerialized = serialized;
    this.state = next;
    this.onChange?.(this.snapshot());
  }

  private scheduleRefresh(): void {
    if (!this.running) return;
    if (!this.active) {
      this.dirtyWhileIdle = true;
      return;
    }
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.running && this.active) {
        void this.refresh();
      } else if (this.running) {
        this.dirtyWhileIdle = true;
      }
    }, this.debounceMs);
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running) {
        this.connectSocket();
      }
    }, this.reconnectMs);
  }

  private handleSocketData(chunk: Buffer | Uint8Array): void {
    this.buffer += Buffer.from(chunk).toString("utf8");
    let newlineIdx = this.buffer.indexOf("\n");
    let relevant = false;

    while (newlineIdx !== -1) {
      const line =
        newlineIdx <= MAX_SOCKET_BUFFER_BYTES
          ? this.buffer.slice(0, newlineIdx).trim()
          : "";
      this.buffer = this.buffer.slice(newlineIdx + 1);
      const sep = line.indexOf(">>");
      if (sep > 0) {
        const eventName = line.slice(0, sep);
        if (RELEVANT_EVENTS.has(eventName)) {
          relevant = true;
        }
      }
      newlineIdx = this.buffer.indexOf("\n");
    }

    if (this.buffer.length > MAX_SOCKET_BUFFER_BYTES) {
      this.buffer = "";
    }

    if (relevant) {
      this.scheduleRefresh();
    }
  }

  private connectSocket(): void {
    if (!this.running) return;

    const socketPath =
      this.explicitSocket2Path !== undefined
        ? this.explicitSocket2Path
        : resolveHyprlandSocketPaths().socket2;
    if (!socketPath || !existsSync(socketPath)) {
      this.applyState(structuredClone(DEFAULT_HYPRLAND_STATE));
      if (this.resolveInstanceSignature()) {
        this.scheduleReconnect();
      }
      return;
    }

    const self = this;
    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          if (!self.running) {
            socket.end();
            return;
          }
          self.socket = socket;
          self.buffer = "";
          if (self.active) {
            void self.refresh();
          } else {
            self.dirtyWhileIdle = true;
          }
        },
        data(_socket, data) {
          self.handleSocketData(data);
        },
        close() {
          self.socket = null;
          self.scheduleReconnect();
        },
        error() {
          self.socket = null;
          self.scheduleReconnect();
        },
        connectError() {
          self.socket = null;
          self.applyState(structuredClone(DEFAULT_HYPRLAND_STATE));
          self.scheduleReconnect();
        },
      },
    }).catch(() => {
      self.socket = null;
      self.applyState(structuredClone(DEFAULT_HYPRLAND_STATE));
      self.scheduleReconnect();
    });
  }
}
