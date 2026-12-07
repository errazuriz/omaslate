/**
 * Shared local Unix-socket wire protocol and constants for OmaSlate Agent Canvas.
 * Frozen boundary shared by:
 *   - Bridge Unix Socket Server (`src/bridge/canvas/socket-server.ts`)
 *   - Dual-mode Agent Binary (`scripts/omaslate-canvas.ts` — MCP stdio + CLI)
 */

import type {
  CanvasBoardSummary,
  CanvasChoice,
  CanvasCue,
  CanvasFeedback,
  CanvasFormat,
  CanvasPageSummary,
} from "./types.ts";

export const CANVAS_DEFAULT_BOARD_ID = "default";
export const CANVAS_DEFAULT_PAGE_ID = "main";
export const CANVAS_MAX_BOARDS = 20;
export const CANVAS_MAX_PAGES_PER_BOARD = 20;
export const CANVAS_MAX_SVG_BYTES = 256 * 1024;
export const CANVAS_INLINE_SVG_MAX_BYTES = 32 * 1024;
export const CANVAS_MAX_NODE_IDS = 200;
export const CANVAS_DEFAULT_CUE_DURATION_MS = 4000;
export const CANVAS_MIN_CUE_DURATION_MS = 500;
export const CANVAS_MAX_CUE_DURATION_MS = 30_000;
export const CANVAS_MAX_CHOICES = 4;
export const CANVAS_MAX_CHOICE_LABEL_LEN = 48;
export const CANVAS_MAX_CHOICE_VALUE_LEN = 500;

export type CanvasChoiceInput =
  | string
  | {
      id?: string;
      label: string;
      value?: string;
    };

export function normalizeCanvasChoices(
  input: unknown,
): { ok: true; choices: CanvasChoice[] } | { ok: false; message: string } {
  if (!Array.isArray(input)) {
    return { ok: false, message: "choices must be an array" };
  }
  if (input.length > CANVAS_MAX_CHOICES) {
    return {
      ok: false,
      message: `choices must contain at most ${CANVAS_MAX_CHOICES} items (got ${input.length})`,
    };
  }

  const parsed: Array<{ explicitId?: string; label: string; value?: string }> = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < input.length; i += 1) {
    const item = input[i];
    if (typeof item === "string") {
      const label = item.trim();
      if (label.length === 0) {
        return {
          ok: false,
          message: `choices[${i}] must be a non-empty string`,
        };
      }
      if (label.length > CANVAS_MAX_CHOICE_LABEL_LEN) {
        return {
          ok: false,
          message: `choices[${i}] label exceeds maximum length of ${CANVAS_MAX_CHOICE_LABEL_LEN} characters`,
        };
      }
      parsed.push({ label });
      continue;
    }

    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return {
        ok: false,
        message: `choices[${i}] must be a string or { label, value?, id? } object`,
      };
    }

    const record = item as Record<string, unknown>;
    if (typeof record.label !== "string") {
      return {
        ok: false,
        message: `choices[${i}].label must be a string`,
      };
    }
    const label = record.label.trim();
    if (label.length === 0) {
      return {
        ok: false,
        message: `choices[${i}].label must not be empty`,
      };
    }
    if (label.length > CANVAS_MAX_CHOICE_LABEL_LEN) {
      return {
        ok: false,
        message: `choices[${i}].label exceeds maximum length of ${CANVAS_MAX_CHOICE_LABEL_LEN} characters`,
      };
    }

    let explicitId: string | undefined;
    if (record.id !== undefined) {
      if (typeof record.id !== "string") {
        return {
          ok: false,
          message: `choices[${i}].id must be a string`,
        };
      }
      const trimmedId = record.id.trim();
      if (trimmedId.length === 0) {
        return {
          ok: false,
          message: `choices[${i}].id must not be empty`,
        };
      }
      if (usedIds.has(trimmedId)) {
        return {
          ok: false,
          message: `Duplicate choice id "${trimmedId}"`,
        };
      }
      usedIds.add(trimmedId);
      explicitId = trimmedId;
    }

    let value: string | undefined;
    if (record.value !== undefined) {
      if (typeof record.value !== "string") {
        return {
          ok: false,
          message: `choices[${i}].value must be a string`,
        };
      }
      const trimmedValue = record.value.trim();
      if (trimmedValue.length > CANVAS_MAX_CHOICE_VALUE_LEN) {
        return {
          ok: false,
          message: `choices[${i}].value exceeds maximum length of ${CANVAS_MAX_CHOICE_VALUE_LEN} characters`,
        };
      }
      if (trimmedValue.length > 0 && trimmedValue !== label) {
        value = trimmedValue;
      }
    }

    parsed.push({
      ...(explicitId !== undefined ? { explicitId } : {}),
      label,
      ...(value !== undefined ? { value } : {}),
    });
  }

  let nextAuto = 1;
  const choices: CanvasChoice[] = parsed.map((entry) => {
    let id = entry.explicitId;
    if (!id) {
      while (usedIds.has(`c${nextAuto}`)) {
        nextAuto += 1;
      }
      id = `c${nextAuto}`;
      usedIds.add(id);
      nextAuto += 1;
    }
    return {
      id,
      label: entry.label,
      ...(entry.value !== undefined ? { value: entry.value } : {}),
    };
  });

  return { ok: true, choices };
}

export const CANVAS_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isValidCanvasSlug(value: unknown): value is string {
  return typeof value === "string" && CANVAS_SLUG_RE.test(value);
}

export function clampCueDurationMs(durationMs: unknown): number {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
    return CANVAS_DEFAULT_CUE_DURATION_MS;
  }
  const rounded = Math.round(durationMs);
  if (rounded < CANVAS_MIN_CUE_DURATION_MS) return CANVAS_MIN_CUE_DURATION_MS;
  if (rounded > CANVAS_MAX_CUE_DURATION_MS) return CANVAS_MAX_CUE_DURATION_MS;
  return rounded;
}

export function buildCanvasSvgUrl(
  boardId: string,
  pageId: string,
  rev: number,
): string {
  return `/api/canvas/${encodeURIComponent(boardId)}/${encodeURIComponent(pageId)}.svg?rev=${rev}`;
}

export function resolveCanvasSocketPath(
  env: Record<string, string | undefined> = process.env,
  uid?: number,
): string {
  const override = env.OMASLATE_CANVAS_SOCKET?.trim();
  if (override) return override;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) {
    return `${runtimeDir.replace(/\/+$/, "")}/omaslate-canvas.sock`;
  }
  const effectiveUid =
    uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  return `/tmp/omaslate-canvas-${effectiveUid}.sock`;
}

export interface CanvasSocketHealth {
  ok: true;
  pid: number;
  boards: number;
  viewers: number;
  d2Available: boolean;
  socketPath: string;
}

export type CanvasBoardAction = "list" | "open" | "clear" | "delete";

export interface CanvasBoardRequest {
  action: CanvasBoardAction;
  boardId?: string;
  title?: string;
  pageId?: string;
  focus?: boolean;
}

export interface CanvasBoardResponse {
  ok: true;
  action: CanvasBoardAction;
  boardId: string | null;
  pageId: string | null;
  rev?: number;
  boards: CanvasBoardSummary[];
  viewers: number;
  warnings?: string[];
  hints?: string[];
}

export interface CanvasSetRequest {
  boardId?: string;
  pageId?: string;
  title?: string;
  boardTitle?: string;
  format: CanvasFormat;
  source: string;
  sketch?: boolean;
  caption?: string;
  highlight?: string[];
  zoom?: "fit" | "ids";
  focus?: boolean;
  choices?: CanvasChoiceInput[];
}

export interface CanvasSetResponse {
  ok: true;
  boardId: string;
  pageId: string;
  format: CanvasFormat;
  rev: number;
  width: number;
  height: number;
  svgBytes: number;
  nodeIdsCount: number;
  viewers: number;
  warnings: string[];
  hints: string[];
}

export interface CanvasFocusRequest {
  boardId?: string;
  pageId?: string;
  ids?: string[];
  caption?: string;
  highlight?: boolean;
  zoom?: "fit" | "ids";
  durationMs?: number;
  open?: boolean;
  choices?: CanvasChoiceInput[];
}

export interface CanvasFocusResponse {
  ok: true;
  boardId: string;
  pageId: string;
  cue: CanvasCue;
  viewers: number;
  warnings: string[];
  hints: string[];
}

export interface CanvasStatePageDetail extends CanvasPageSummary {
  width: number;
  height: number;
  svgBytes: number;
  nodeIds: string[];
  source?: string;
  choices?: CanvasChoice[];
  lastFeedback?: CanvasFeedback | null;
}

export interface CanvasStateResponse {
  ok: true;
  format: "summary" | "json";
  d2Available: boolean;
  viewers: number;
  activeBoardId: string | null;
  activePageId: string | null;
  boards: CanvasBoardSummary[];
  board?: {
    id: string;
    title: string;
    activePageId: string;
    rev: number;
    updatedAt: string;
    pages: CanvasStatePageDetail[];
  };
  page?: CanvasStatePageDetail;
  summaryText?: string;
}

export type CanvasErrorCode =
  | "invalid_request"
  | "invalid_slug"
  | "not_found"
  | "limit_exceeded"
  | "payload_too_large"
  | "compile_failed"
  | "sanitize_failed"
  | "engine_unavailable"
  | "internal_error";

export interface CanvasSocketErrorResponse {
  ok: false;
  code: CanvasErrorCode;
  message: string;
  warnings?: string[];
  hints?: string[];
}
