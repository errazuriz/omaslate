/**
 * Unix-socket HTTP client and format inference for OmaSlate Agent Canvas.
 */

import { extname } from "node:path";
import {
  resolveCanvasSocketPath,
  type CanvasBoardAction,
  type CanvasBoardRequest,
  type CanvasBoardResponse,
  type CanvasErrorCode,
  type CanvasFocusRequest,
  type CanvasFocusResponse,
  type CanvasSetRequest,
  type CanvasSetResponse,
  type CanvasSocketErrorResponse,
  type CanvasSocketHealth,
  type CanvasStateResponse,
} from "../../src/shared/canvas-protocol.ts";
import type { CanvasFormat } from "../../src/shared/types.ts";

export const VALID_FORMATS: readonly CanvasFormat[] = ["mermaid", "d2", "svg"];
export const VALID_BOARD_ACTIONS: readonly CanvasBoardAction[] = [
  "list",
  "open",
  "clear",
  "delete",
];
export const VALID_ZOOMS = ["fit", "ids"] as const;

export type CanvasClientErrorCode = CanvasErrorCode | "socket_unreachable";

export class CanvasSocketError extends Error {
  readonly code: CanvasClientErrorCode;
  readonly status?: number;
  readonly warnings?: string[];
  readonly hints?: string[];
  readonly socketPath?: string;

  constructor(options: {
    code: CanvasClientErrorCode;
    message: string;
    status?: number;
    warnings?: string[];
    hints?: string[];
    socketPath?: string;
  }) {
    super(options.message);
    this.name = "CanvasSocketError";
    this.code = options.code;
    this.status = options.status;
    this.warnings = options.warnings;
    this.hints = options.hints;
    this.socketPath = options.socketPath;
  }
}

export interface CanvasSocketClientOptions {
  socketPath?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

type UnixFetchInit = RequestInit & { unix?: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isSocketErrorBody(value: unknown): value is CanvasSocketErrorResponse {
  return (
    isRecord(value) &&
    value.ok === false &&
    typeof value.code === "string" &&
    typeof value.message === "string"
  );
}

export class CanvasSocketClient {
  readonly socketPath: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: CanvasSocketClientOptions = {}) {
    this.socketPath =
      options.socketPath ?? resolveCanvasSocketPath(options.env ?? process.env);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const init: UnixFetchInit = {
      method,
      unix: this.socketPath,
      headers: {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    };

    let response: Response;
    try {
      response = await this.fetchFn(`http://localhost${path}`, init);
    } catch {
      throw new CanvasSocketError({
        code: "socket_unreachable",
        message: `OmaSlate Bridge canvas socket not reachable at ${this.socketPath}. Is omaslate.service running?`,
        hints: ["Check Bridge status: systemctl --user status omaslate.service"],
        socketPath: this.socketPath,
      });
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new CanvasSocketError({
        code: "internal_error",
        message: `Invalid JSON response from OmaSlate Bridge (HTTP ${response.status})`,
        status: response.status,
      });
    }

    if (!response.ok || isSocketErrorBody(parsed)) {
      if (isSocketErrorBody(parsed)) {
        throw new CanvasSocketError({
          code: parsed.code,
          message: parsed.message,
          status: response.status,
          warnings: parsed.warnings,
          hints: parsed.hints,
        });
      }
      throw new CanvasSocketError({
        code: "internal_error",
        message: `OmaSlate Bridge request failed (HTTP ${response.status})`,
        status: response.status,
      });
    }

    return parsed as T;
  }

  health(): Promise<CanvasSocketHealth> {
    return this.requestJson<CanvasSocketHealth>("GET", "/health");
  }

  board(req: CanvasBoardRequest): Promise<CanvasBoardResponse> {
    return this.requestJson<CanvasBoardResponse>("POST", "/v1/board", req);
  }

  set(req: CanvasSetRequest): Promise<CanvasSetResponse> {
    return this.requestJson<CanvasSetResponse>("POST", "/v1/set", req);
  }

  focus(req: CanvasFocusRequest): Promise<CanvasFocusResponse> {
    return this.requestJson<CanvasFocusResponse>("POST", "/v1/focus", req);
  }

  state(
    params: { boardId?: string; pageId?: string; format?: "summary" | "json" } = {},
  ): Promise<CanvasStateResponse> {
    const query = new URLSearchParams();
    if (params.boardId !== undefined) query.set("boardId", params.boardId);
    if (params.pageId !== undefined) query.set("pageId", params.pageId);
    if (params.format !== undefined) query.set("format", params.format);
    const qs = query.toString();
    return this.requestJson<CanvasStateResponse>(
      "GET",
      qs ? `/v1/state?${qs}` : "/v1/state",
    );
  }
}

export function inferCanvasFormat(
  filePath: string | null,
  source?: string,
): CanvasFormat | null {
  if (filePath && filePath !== "-") {
    const ext = extname(filePath).toLowerCase();
    if (ext === ".mmd" || ext === ".mermaid") return "mermaid";
    if (ext === ".d2") return "d2";
    if (ext === ".svg") return "svg";
  }

  if (typeof source === "string") {
    const trimmed = source
      .replace(/^\uFEFF/, "")
      .replace(/^(?:\s*<\?xml[\s\S]*?\?>|\s*<!--[\s\S]*?-->)*/i, "")
      .trimStart();
    if (/^<svg(?:\s|>|\/)/i.test(trimmed)) {
      return "svg";
    }
  }

  return null;
}

