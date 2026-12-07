import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, normalize, resolve, sep } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { isValidCanvasSlug } from "../shared/canvas-protocol.ts";
import {
  DEFAULT_DARK_THEME,
  DEFAULT_HYPRLAND_STATE,
  resolveWidgetType,
  type ActionResult,
  type BoardState,
  type BoardStatePatch,
  type ClientMessage,
  type DeckConfig,
  type HyprlandState,
  type OmarchyThemeState,
  type ServerMessage,
  type WidgetConfig,
  type WidgetId,
  type WidgetProvider,
  type WidgetProviderFactory,
  type WidgetType,
} from "../shared/types.ts";
import { roundMs } from "./action-executor.ts";
import type { DeckConfigModule, DeckConfigSnapshot } from "./deck-config.ts";
import { redactHomePath } from "./path-redact.ts";

export interface BridgeServerOptions {
  hostname?: string;
  port?: number;
  publicDir?: string;
  deckConfig: DeckConfigModule;
  providers?: WidgetProvider[];
  factories?: WidgetProviderFactory[];
  actionHandler?: (
    target: string,
    action: string,
    payload?: unknown,
  ) => Promise<ActionResult>;
  initialTheme?: OmarchyThemeState;
  initialHyprland?: HyprlandState;
  idleGraceMs?: number;
  onClientActivityChange?: (active: boolean) => void;
  allowedHosts?: string[];
  getCanvasSvg?: (
    boardId: string,
    pageId: string,
  ) => { svg: string; rev: number } | null;
}

export interface BridgeServerInfo {
  hostname: string;
  port: number;
  url: string;
  wsUrl: string;
}

const DEFAULT_PUBLIC_DIR = resolve(import.meta.dir, "../../dist/public");
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const DEFAULT_IDLE_GRACE_MS = 10_000;
const TS_NET_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/;
const PORT_SUFFIX_RE = /^:\d{1,5}$/;

function parseAllowedHostsEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function isValidPortNumber(portStr: string): boolean {
  const num = Number(portStr);
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

export function isAllowedHostHeader(
  hostHeader: string | null,
  extraAllowedHosts?: string[],
): boolean {
  if (hostHeader === null) return false;
  const raw = hostHeader.trim().toLowerCase();
  if (raw.length === 0 || /[\s/\\@?#]/.test(raw)) {
    return false;
  }

  let hostname: string;
  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]");
    if (closeIdx <= 1) return false;
    hostname = raw.slice(1, closeIdx);
    const rest = raw.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!PORT_SUFFIX_RE.test(rest) || !isValidPortNumber(rest.slice(1))) {
        return false;
      }
    }
  } else if (raw === "::1") {
    hostname = "::1";
  } else {
    const firstColon = raw.indexOf(":");
    const lastColon = raw.lastIndexOf(":");
    if (firstColon !== lastColon) {
      // Unbracketed IPv6 other than bare ::1 is invalid in Host headers unless explicitly listed.
      hostname = raw;
    } else if (firstColon !== -1) {
      const portPart = raw.slice(firstColon + 1);
      if (!/^\d{1,5}$/.test(portPart) || !isValidPortNumber(portPart)) {
        return false;
      }
      hostname = raw.slice(0, firstColon);
    } else {
      hostname = raw;
    }
  }

  if (hostname.length === 0) return false;

  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1"
  ) {
    return true;
  }

  if (hostname.length <= 253 && TS_NET_HOST_RE.test(hostname)) {
    return true;
  }

  const extras =
    extraAllowedHosts !== undefined
      ? extraAllowedHosts
      : parseAllowedHostsEnv(process.env.OMASLATE_ALLOWED_HOSTS);

  for (const candidate of extras) {
    const normalized = candidate.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized === raw || normalized === hostname) {
      return true;
    }
    if (
      normalized.startsWith("[") &&
      normalized.endsWith("]") &&
      normalized.slice(1, -1) === hostname
    ) {
      return true;
    }
  }

  return false;
}

export function sanitizeConfigForBoard(
  config: DeckConfig,
  factories?:
    | ReadonlyMap<WidgetType, WidgetProviderFactory>
    | readonly WidgetProviderFactory[],
): DeckConfig {
  const { macropad: _macropad, ...rest } = config;
  const cloned = structuredClone(rest);
  if (!factories) {
    return cloned;
  }

  const factoryMap: ReadonlyMap<WidgetType, WidgetProviderFactory> =
    Array.isArray(factories)
      ? new Map(
          (factories as readonly WidgetProviderFactory[]).map((factory) => [
            factory.type,
            factory,
          ]),
        )
      : (factories as ReadonlyMap<WidgetType, WidgetProviderFactory>);

  cloned.widgets = cloned.widgets.map((widget) => {
    const factory = factoryMap.get(resolveWidgetType(widget));
    if (!factory?.sanitizeOptions) {
      return widget;
    }
    const sanitizedOptions = factory.sanitizeOptions(
      widget.options ? structuredClone(widget.options) : undefined,
    );
    const nextWidget: WidgetConfig = { ...widget };
    if (sanitizedOptions === undefined) {
      delete nextWidget.options;
    } else {
      nextWidget.options = structuredClone(sanitizedOptions);
    }
    return nextWidget;
  });

  return cloned;
}

function readBuildId(publicDir: string): string | undefined {
  try {
    const raw = readFileSync(resolve(publicDir, "build-id.txt"), "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function isAllowedWsOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (origin === null) {
    // Allow non-browser CLI/test clients that omit Origin.
    return true;
  }
  const host = req.headers.get("host")?.trim().toLowerCase();
  if (!host) {
    return false;
  }
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      return false;
    }
    return originUrl.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

interface ActiveProviderEntry {
  type: WidgetType;
  provider: WidgetProvider;
  optionsSignature: string;
}

export class BridgeServer {
  private readonly hostname: string;
  private readonly port: number;
  private readonly publicDir: string;
  private readonly deckConfig: DeckConfigModule;
  private readonly factories = new Map<WidgetType, WidgetProviderFactory>();
  private readonly activeProviders = new Map<WidgetId, ActiveProviderEntry>();
  private readonly clients = new Set<ServerWebSocket<undefined>>();
  private readonly actionHandler?: BridgeServerOptions["actionHandler"];
  private readonly idleGraceMs: number;
  private readonly onClientActivityChange?: (active: boolean) => void;
  private readonly allowedHosts: string[];
  private readonly getCanvasSvg?: BridgeServerOptions["getCanvasSvg"];

  private server: Server<undefined> | null = null;
  private state: BoardState;
  private clientsActive = true;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BridgeServerOptions) {
    this.hostname = options.hostname ?? "127.0.0.1";
    this.port = options.port ?? 8765;
    this.publicDir = resolve(options.publicDir ?? DEFAULT_PUBLIC_DIR);
    this.deckConfig = options.deckConfig;
    this.actionHandler = options.actionHandler;
    this.idleGraceMs =
      typeof options.idleGraceMs === "number" &&
      Number.isFinite(options.idleGraceMs) &&
      options.idleGraceMs >= 0
        ? Math.round(options.idleGraceMs)
        : DEFAULT_IDLE_GRACE_MS;
    this.onClientActivityChange = options.onClientActivityChange;
    this.getCanvasSvg = options.getCanvasSvg;
    this.allowedHosts = [
      ...parseAllowedHostsEnv(process.env.OMASLATE_ALLOWED_HOSTS),
      ...(options.allowedHosts ?? []),
    ];

    for (const provider of options.providers ?? []) {
      this.factories.set(provider.id, {
        type: provider.id,
        onDemand: provider.onDemand,
        create: () => provider,
      });
    }

    for (const factory of options.factories ?? []) {
      this.factories.set(factory.type, factory);
    }

    const initialConfigSnap = this.deckConfig.snapshot();
    const buildId = readBuildId(this.publicDir);
    this.state = {
      config: sanitizeConfigForBoard(initialConfigSnap.config, this.factories),
      configError: initialConfigSnap.error,
      locked: false,
      theme: options.initialTheme ?? structuredClone(DEFAULT_DARK_THEME),
      hyprland:
        options.initialHyprland ?? structuredClone(DEFAULT_HYPRLAND_STATE),
      widgets: {},
      serverTime: new Date().toISOString(),
      ...(buildId !== undefined ? { buildId } : {}),
    };
  }

  public start(): BridgeServerInfo {
    if (this.server) {
      return this.getInfo();
    }

    const buildId = readBuildId(this.publicDir);
    if (buildId !== undefined) {
      this.state.buildId = buildId;
    } else {
      delete this.state.buildId;
    }

    const wasActive = this.clientsActive;
    this.clientsActive = true;
    if (!wasActive) {
      try {
        this.onClientActivityChange?.(true);
      } catch {
        // Ignore callback errors during restart.
      }
    }
    this.clearIdleTimer();
    const currentSnap = this.deckConfig.snapshot();
    this.state.config = sanitizeConfigForBoard(currentSnap.config, this.factories);
    this.state.configError = currentSnap.error;
    this.syncProviders(currentSnap.config);
    this.deckConfig.start((snap) => this.handleDeckConfigChange(snap));

    const self = this;
    this.server = Bun.serve({
      hostname: this.hostname,
      port: this.port,
      fetch(req, srv) {
        if (!isAllowedHostHeader(req.headers.get("host"), self.allowedHosts)) {
          return new Response("Forbidden", {
            status: 403,
            headers: { "X-Content-Type-Options": "nosniff" },
          });
        }

        const url = new URL(req.url);

        if (url.pathname === "/ws") {
          if (!isAllowedWsOrigin(req)) {
            return new Response("Forbidden", {
              status: 403,
              headers: { "X-Content-Type-Options": "nosniff" },
            });
          }
          if (srv.upgrade(req)) {
            return undefined;
          }
          if (req.method !== "GET" && req.method !== "HEAD") {
            return new Response("Method Not Allowed", {
              status: 405,
              headers: {
                Allow: "GET, HEAD",
                "X-Content-Type-Options": "nosniff",
              },
            });
          }
          return new Response("WebSocket upgrade failed", {
            status: 400,
            headers: { "X-Content-Type-Options": "nosniff" },
          });
        }

        if (req.method !== "GET" && req.method !== "HEAD") {
          return new Response("Method Not Allowed", {
            status: 405,
            headers: {
              Allow: "GET, HEAD",
              "X-Content-Type-Options": "nosniff",
            },
          });
        }

        if (url.pathname === "/health") {
          return Response.json(
            {
              ok: true,
              clients: self.clients.size,
              widgets: Array.from(self.activeProviders.keys()),
              configError: self.state.configError !== null,
            },
            {
              headers: { "X-Content-Type-Options": "nosniff" },
            },
          );
        }

        if (url.pathname.startsWith("/api/canvas/")) {
          return self.serveCanvasSvg(url.pathname);
        }

        return self.serveStatic(url.pathname);
      },
      websocket: {
        maxPayloadLength: MAX_WS_PAYLOAD_BYTES,
        open(ws) {
          self.handleClientConnected();
          self.clients.add(ws);
          const msg: ServerMessage = {
            type: "snapshot",
            state: {
              ...self.state,
              serverTime: new Date().toISOString(),
            },
          };
          ws.send(JSON.stringify(msg));
        },
        close(ws) {
          self.clients.delete(ws);
          if (self.clients.size === 0) {
            self.scheduleIdleSuspend();
          }
        },
        async message(ws, raw) {
          await self.handleClientMessage(ws, raw);
        },
      },
    });

    if (this.clients.size === 0) {
      this.scheduleIdleSuspend();
    }

    return this.getInfo();
  }

  public stop(): void {
    this.clearIdleTimer();
    this.deckConfig.stop();

    for (const entry of this.activeProviders.values()) {
      try {
        entry.provider.stop();
      } catch {
        // Ignore provider teardown errors during shutdown.
      }
    }
    this.activeProviders.clear();
    this.state.widgets = {};

    for (const client of this.clients) {
      try {
        client.close();
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.clients.clear();

    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
  }

  public getClientCount(): number {
    return this.clients.size;
  }

  public getState(): BoardState {
    return structuredClone({
      ...this.state,
      serverTime: new Date().toISOString(),
    });
  }

  public updateTheme(theme: OmarchyThemeState): void {
    this.state.theme = structuredClone(theme);
    this.broadcast({ theme: this.state.theme });
  }

  public updateHyprland(hyprland: HyprlandState): void {
    this.state.hyprland = structuredClone(hyprland);
    this.broadcast({ hyprland: this.state.hyprland });
  }

  public updateLocked(locked: boolean): void {
    if (this.state.locked === locked) return;
    this.state.locked = locked;
    this.broadcast({ locked });
  }

  public broadcast(patch: BoardStatePatch): void {
    const serverTime = new Date().toISOString();
    this.state.serverTime = serverTime;
    if (this.clients.size === 0) {
      return;
    }
    const envelope: ServerMessage = {
      type: "patch",
      patch: {
        ...patch,
        serverTime,
      },
    };
    const encoded = JSON.stringify(envelope);
    for (const client of this.clients) {
      try {
        client.send(encoded);
      } catch {
        this.clients.delete(client);
      }
    }
    if (this.clients.size === 0) {
      this.scheduleIdleSuspend();
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private handleClientConnected(): void {
    this.clearIdleTimer();
    if (!this.clientsActive) {
      this.clientsActive = true;
      for (const entry of this.activeProviders.values()) {
        try {
          entry.provider.setActive?.(true);
        } catch {
          // Ignore provider resume errors.
        }
      }
      try {
        this.onClientActivityChange?.(true);
      } catch {
        // Ignore callback errors.
      }
    }
  }

  private scheduleIdleSuspend(): void {
    this.clearIdleTimer();
    if (!this.server || !this.clientsActive) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.server || this.clients.size > 0 || !this.clientsActive) {
        return;
      }
      this.clientsActive = false;
      for (const entry of this.activeProviders.values()) {
        try {
          entry.provider.setActive?.(false);
        } catch {
          // Ignore provider suspend errors.
        }
      }
      try {
        this.onClientActivityChange?.(false);
      } catch {
        // Ignore callback errors.
      }
    }, this.idleGraceMs);
  }

  private getInfo(): BridgeServerInfo {
    const actualPort = this.server?.port ?? this.port;
    const host = this.hostname;
    return {
      hostname: host,
      port: actualPort,
      url: `http://${host}:${actualPort}`,
      wsUrl: `ws://${host}:${actualPort}/ws`,
    };
  }

  private handleDeckConfigChange(snap: DeckConfigSnapshot): void {
    const sanitizedConfig = sanitizeConfigForBoard(snap.config, this.factories);
    this.state.config = sanitizedConfig;
    this.state.configError = snap.error;
    const { addedOrUpdated, removed } = this.syncProviders(snap.config);

    const patch: BoardStatePatch = {
      config: sanitizedConfig,
      configError: snap.error,
    };
    if (Object.keys(addedOrUpdated).length > 0) {
      patch.widgets = addedOrUpdated;
    }
    if (removed.length > 0) {
      patch.removedWidgets = removed;
    }
    this.broadcast(patch);
  }

  private syncProviders(config: DeckConfig): {
    addedOrUpdated: Record<WidgetId, unknown>;
    removed: WidgetId[];
  } {
    const configuredTypes = new Set<WidgetType>(
      config.widgets.map((w) => resolveWidgetType(w)),
    );
    const disabledIds = new Set<WidgetId>();
    const disabledTypes = new Set<WidgetType>();
    for (const widget of config.widgets) {
      if (widget.enabled === false) {
        disabledIds.add(widget.id);
        disabledTypes.add(resolveWidgetType(widget));
      }
    }

    const enabledConfigs = new Map<WidgetId, WidgetConfig>();
    for (const widget of config.widgets) {
      if (widget.enabled !== false) {
        enabledConfigs.set(widget.id, widget);
      }
    }

    // Keep onDemand factories started so on-touch drawers (e.g. `snippets`,
    // `numpad`, `superwhisper`) always have live state in BoardState.widgets
    // and broadcast updates even when omitted from DeckConfig.widgets, unless
    // explicitly configured or disabled (`enabled: false`) by id or type.
    for (const factory of this.factories.values()) {
      if (
        factory.onDemand &&
        !configuredTypes.has(factory.type) &&
        !enabledConfigs.has(factory.type) &&
        !disabledIds.has(factory.type) &&
        !disabledTypes.has(factory.type)
      ) {
        enabledConfigs.set(factory.type, {
          id: factory.type,
          type: factory.type,
          enabled: true,
        });
      }
    }

    const removed: WidgetId[] = [];
    const addedOrUpdated: Record<WidgetId, unknown> = {};

    // Stop providers that are no longer enabled
    for (const [id, entry] of this.activeProviders.entries()) {
      if (!enabledConfigs.has(id)) {
        try {
          entry.provider.stop();
        } catch {
          // Ignore provider stop errors during config sync.
        }
        this.activeProviders.delete(id);
        delete this.state.widgets[id];
        removed.push(id);
      }
    }

    // Start newly enabled factory instances or restart those whose type or options changed
    for (const [id, widgetConfig] of enabledConfigs.entries()) {
      const widgetType = resolveWidgetType(widgetConfig);
      const factory = this.factories.get(widgetType);
      const existing = this.activeProviders.get(id);

      if (!factory) {
        if (existing) {
          try {
            existing.provider.stop();
          } catch {
            // Ignore provider stop errors during removal.
          }
          this.activeProviders.delete(id);
          delete this.state.widgets[id];
          removed.push(id);
        }
        continue;
      }

      const optionsSignature = JSON.stringify(widgetConfig.options ?? null);
      if (
        existing &&
        existing.type === widgetType &&
        existing.optionsSignature === optionsSignature
      ) {
        continue;
      }

      if (existing) {
        try {
          existing.provider.stop();
        } catch {
          // Ignore provider stop errors during restart.
        }
        this.activeProviders.delete(id);
        delete this.state.widgets[id];
      }

      let provider: WidgetProvider | undefined;
      let initialWidgetState: unknown;
      try {
        provider = factory.create(id);
        const activeInstance = provider;
        activeInstance.start((nextWidgetState) => {
          this.handleWidgetEmit(id, activeInstance, nextWidgetState);
        }, structuredClone(widgetConfig));
        initialWidgetState = activeInstance.snapshot();
      } catch {
        try {
          provider?.stop();
        } catch {
          // Ignore cleanup errors after failed provider start.
        }
        if (existing) {
          removed.push(id);
        }
        continue;
      }

      this.activeProviders.set(id, {
        type: widgetType,
        provider,
        optionsSignature,
      });
      if (!this.clientsActive) {
        try {
          provider.setActive?.(false);
        } catch {
          // Ignore provider suspend errors.
        }
      }
      this.state.widgets[id] = initialWidgetState;
      addedOrUpdated[id] = initialWidgetState;
    }

    return { addedOrUpdated, removed };
  }

  private handleWidgetEmit(
    id: WidgetId,
    provider: WidgetProvider,
    widgetState: unknown,
  ): void {
    const active = this.activeProviders.get(id);
    if (!active || active.provider !== provider) return;
    this.state.widgets[id] = widgetState;
    this.broadcast({
      widgets: { [id]: widgetState },
    });
  }

  private async handleClientMessage(
    ws: ServerWebSocket<undefined>,
    raw: string | Buffer,
  ): Promise<void> {
    let parsed: unknown;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      parsed = JSON.parse(text);
    } catch {
      this.sendToClient(ws, {
        type: "error",
        error: { message: "Invalid JSON payload", code: "invalid_json" },
      });
      return;
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.sendToClient(ws, {
        type: "error",
        error: { message: "Unsupported client message type", code: "invalid_message" },
      });
      return;
    }

    const rawType = (parsed as { type?: unknown }).type;
    if (rawType === "ping") {
      const clientTime = (parsed as { clientTime?: unknown }).clientTime;
      if (typeof clientTime !== "number" || !Number.isFinite(clientTime)) {
        this.sendToClient(ws, {
          type: "error",
          error: {
            message: "Ping message requires a finite numeric clientTime",
            code: "invalid_message",
          },
        });
        return;
      }
      this.sendToClient(ws, {
        type: "pong",
        clientTime,
        serverTime: Date.now(),
      });
      return;
    }

    if (rawType !== "action") {
      this.sendToClient(ws, {
        type: "error",
        error: { message: "Unsupported client message type", code: "invalid_message" },
      });
      return;
    }

    const msg = parsed as Partial<Extract<ClientMessage, { type: "action" }>>;
    if (msg.requestId !== undefined && typeof msg.requestId !== "string") {
      this.sendToClient(ws, {
        type: "error",
        error: {
          message: "Action message requestId must be a string",
          code: "invalid_message",
        },
      });
      return;
    }

    if (
      typeof msg.target !== "string" ||
      msg.target.length === 0 ||
      typeof msg.action !== "string" ||
      msg.action.length === 0
    ) {
      this.sendToClient(ws, {
        type: "error",
        error: {
          message: "Action message requires non-empty target and action",
          code: "invalid_action",
        },
      });
      return;
    }

    const actionStart = performance.now();
    let result: ActionResult;
    try {
      if (msg.target === "core") {
        if (this.actionHandler) {
          result = await this.actionHandler(msg.target, msg.action, msg.payload);
        } else {
          result = {
            ok: false,
            code: "not_found",
            message: "No core action handler registered",
          };
        }
      } else {
        const entry = this.activeProviders.get(msg.target);
        if (entry) {
          result = await entry.provider.execute(msg.action, msg.payload);
        } else {
          result = {
            ok: false,
            code: "not_found",
            message: `Widget "${msg.target}" is not active`,
          };
        }
      }
    } catch (err) {
      result = {
        ok: false,
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const bridgeMs = roundMs(performance.now() - actionStart);
    const sanitizedData =
      result.data &&
      typeof result.data === "object" &&
      !Array.isArray(result.data) &&
      typeof (result.data as Record<string, unknown>).stdout === "string"
        ? {
            ...(result.data as Record<string, unknown>),
            stdout: redactHomePath(
              (result.data as Record<string, unknown>).stdout as string,
            ),
          }
        : result.data;
    const resultWithTiming: ActionResult = {
      ...result,
      ...(typeof result.message === "string"
        ? { message: redactHomePath(result.message) }
        : {}),
      ...(result.data !== undefined ? { data: sanitizedData } : {}),
      timing: {
        ...result.timing,
        bridgeMs,
      },
    };

    this.sendToClient(ws, {
      type: "action_ack",
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      target: msg.target,
      action: msg.action,
      result: resultWithTiming,
    });
  }

  private sendToClient(ws: ServerWebSocket<undefined>, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      this.clients.delete(ws);
      if (this.clients.size === 0) {
        this.scheduleIdleSuspend();
      }
    }
  }

  private serveCanvasSvg(pathname: string): Response {
    const match = /^\/api\/canvas\/([^/]+)\/([^/]+)\.svg$/.exec(pathname);
    if (!match) {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    let boardId: string;
    let pageId: string;
    try {
      boardId = decodeURIComponent(match[1]!);
      pageId = decodeURIComponent(match[2]!);
    } catch {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    if (!isValidCanvasSlug(boardId) || !isValidCanvasSlug(pageId)) {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    let found = this.getCanvasSvg?.(boardId, pageId) ?? null;
    if (!found) {
      for (const entry of this.activeProviders.values()) {
        if (entry.type !== "canvas") continue;
        const candidate = entry.provider as WidgetProvider & {
          getPageSvg?: (
            bId: string,
            pId: string,
          ) => { svg: string; rev: number } | null;
        };
        if (typeof candidate.getPageSvg === "function") {
          found = candidate.getPageSvg(boardId, pageId);
          if (found) break;
        }
      }
    }

    if (!found) {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    return new Response(found.svg, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      },
    });
  }

  private serveStatic(pathname: string): Response {
    let decodedPathname: string;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch {
      return new Response("Bad Request", {
        status: 400,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    if (
      decodedPathname.includes("\0") ||
      decodedPathname.split(/[\\/]/).includes("..")
    ) {
      return new Response("Forbidden", {
        status: 403,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    const requested = decodedPathname === "/" ? "/index.html" : decodedPathname;
    const safeRel = normalize(requested).replace(/^(\.\.(\/|\\|$))+/, "");
    const fullPath = resolve(
      this.publicDir,
      `.${safeRel.startsWith("/") ? safeRel : `/${safeRel}`}`,
    );

    if (
      fullPath !== this.publicDir &&
      !fullPath.startsWith(`${this.publicDir}${sep}`)
    ) {
      return new Response("Forbidden", {
        status: 403,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    let realPublicDir: string;
    let realTarget: string;
    try {
      if (!statSync(fullPath).isFile()) {
        return new Response("Not Found", {
          status: 404,
          headers: { "X-Content-Type-Options": "nosniff" },
        });
      }
      realPublicDir = realpathSync(this.publicDir);
      realTarget = realpathSync(fullPath);
    } catch {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    if (!realTarget.startsWith(`${realPublicDir}${sep}`)) {
      return new Response("Not Found", {
        status: 404,
        headers: { "X-Content-Type-Options": "nosniff" },
      });
    }

    const ext = extname(realTarget).toLowerCase();
    const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
    const isImmutableFont =
      ext === ".woff2" || ext === ".woff" || decodedPathname.startsWith("/fonts/");
    const cacheControl = isImmutableFont
      ? "public, max-age=31536000, immutable"
      : ext === ".html"
        ? "no-store"
        : "public, max-age=300";

    return new Response(Bun.file(realTarget), {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
}
