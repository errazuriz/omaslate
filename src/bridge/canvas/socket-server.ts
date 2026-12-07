import {
  chmodSync,
  existsSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import type { Server } from "bun";
import {
  CANVAS_DEFAULT_BOARD_ID,
  CANVAS_DEFAULT_CUE_DURATION_MS,
  CANVAS_DEFAULT_PAGE_ID,
  CANVAS_MAX_SVG_BYTES,
  clampCueDurationMs,
  isValidCanvasSlug,
  normalizeCanvasChoices,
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
  type CanvasStatePageDetail,
  type CanvasStateResponse,
} from "../../shared/canvas-protocol.ts";
import type { CanvasChoice, CanvasCue, CanvasFormat } from "../../shared/types.ts";
import { redactHomePath } from "../path-redact.ts";
import type { CanvasProvider } from "../widgets/canvas.ts";
import type { CanvasCompiler } from "./compiler.ts";
import type {
  CanvasStore,
  StoredCanvasBoard,
  StoredCanvasPage,
} from "./store.ts";

export interface CanvasSocketServerOptions {
  socketPath?: string;
  store: CanvasStore;
  compiler: CanvasCompiler;
  provider?: CanvasProvider;
  getClientCount?: () => number;
  now?: () => Date;
}

const VALID_BOARD_ACTIONS = new Set<string>(["list", "open", "clear", "delete"]);
const VALID_FORMATS = new Set<string>(["mermaid", "d2", "svg"]);
const MAX_JSON_BODY_BYTES = CANVAS_MAX_SVG_BYTES + 64 * 1024;
const LIVE_SOCKET_PROBE_TIMEOUT_MS = 300;

function statusForErrorCode(code: CanvasErrorCode): number {
  switch (code) {
    case "invalid_request":
    case "invalid_slug":
      return 400;
    case "not_found":
      return 404;
    case "limit_exceeded":
      return 409;
    case "payload_too_large":
      return 413;
    case "compile_failed":
    case "sanitize_failed":
      return 422;
    case "engine_unavailable":
      return 503;
    case "internal_error":
    default:
      return 500;
  }
}

function errorResponse(
  code: CanvasErrorCode,
  message: string,
  extra?: { warnings?: string[]; hints?: string[] },
): Response {
  const body: CanvasSocketErrorResponse = {
    ok: false,
    code,
    message: redactHomePath(message),
    ...(extra?.warnings && extra.warnings.length > 0
      ? { warnings: extra.warnings }
      : {}),
    ...(extra?.hints && extra.hints.length > 0 ? { hints: extra.hints } : {}),
  };
  return Response.json(body, { status: statusForErrorCode(code) });
}

function toPageDetail(
  page: StoredCanvasPage,
  includeSource: boolean,
): CanvasStatePageDetail {
  return {
    id: page.id,
    ...(page.title !== undefined ? { title: page.title } : {}),
    format: page.format,
    rev: page.rev,
    updatedAt: page.updatedAt,
    width: page.width,
    height: page.height,
    svgBytes: page.svgBytes,
    nodeIds: [...page.nodeIds],
    ...(includeSource ? { source: page.source } : {}),
    ...(page.choices && page.choices.length > 0
      ? { choices: page.choices.map((c) => ({ ...c })) }
      : {}),
    ...(page.lastFeedback !== undefined
      ? {
          lastFeedback: page.lastFeedback ? { ...page.lastFeedback } : null,
        }
      : {}),
  };
}

function buildSummaryText(
  state: Omit<CanvasStateResponse, "summaryText">,
): string {
  const lines: string[] = [
    `Canvas: ${state.boards.length} board(s), ${state.viewers} viewer(s), d2=${state.d2Available ? "available" : "unavailable"}`,
  ];
  if (state.activeBoardId) {
    lines.push(
      `Active: ${state.activeBoardId}/${state.activePageId ?? "(empty)"}`,
    );
  } else {
    lines.push("Active: none");
  }
  if (state.board) {
    lines.push(
      `Board "${state.board.id}" (${state.board.title}, rev ${state.board.rev}): ${state.board.pages.length} page(s)`,
    );
  }
  if (state.page) {
    lines.push(
      `Page "${state.page.id}" [${state.page.format}] ${state.page.width}x${state.page.height} (${state.page.svgBytes}B, rev ${state.page.rev}, ${state.page.nodeIds.length} nodeIds)`,
    );
    if (state.page.nodeIds.length > 0) {
      const preview = state.page.nodeIds.slice(0, 20).join(", ");
      const more =
        state.page.nodeIds.length > 20
          ? ` (+${state.page.nodeIds.length - 20} more)`
          : "";
      lines.push(`Nodes: ${preview}${more}`);
    }
    if (state.page.choices && state.page.choices.length > 0) {
      const list = state.page.choices
        .map((c) => `${c.id}:${c.label}`)
        .join(", ");
      lines.push(`Choices: ${list}`);
    }
    if (state.page.lastFeedback) {
      const fb = state.page.lastFeedback;
      lines.push(
        `Last feedback: [${fb.choiceId}] "${fb.label}" -> "${fb.text}" (autoEnter=${fb.autoEnter}, at ${fb.sentAt})`,
      );
    }
  }
  return lines.join("\n");
}

async function isUnixSocketLive(socketPath: string): Promise<boolean> {
  try {
    const res = await fetch("http://localhost/health", {
      unix: socketPath,
      signal: AbortSignal.timeout(LIVE_SOCKET_PROBE_TIMEOUT_MS),
    });
    return res.status > 0;
  } catch {
    return false;
  }
}

export class CanvasSocketServer {
  public readonly socketPath: string;
  private readonly store: CanvasStore;
  private readonly compiler: CanvasCompiler;
  private readonly provider?: CanvasProvider;
  private readonly getClientCount: () => number;
  private readonly now: () => Date;

  private server: Server<undefined> | null = null;
  private fallbackCueSeq = 0;

  constructor(options: CanvasSocketServerOptions) {
    this.socketPath = options.socketPath ?? resolveCanvasSocketPath();
    this.store = options.store;
    this.compiler = options.compiler;
    this.provider = options.provider;
    this.getClientCount = options.getClientCount ?? (() => 0);
    this.now = options.now ?? (() => new Date());
  }

  public async start(): Promise<void> {
    if (this.server) return;

    const parentDir = dirname(this.socketPath);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });

    if (existsSync(this.socketPath)) {
      const live = await isUnixSocketLive(this.socketPath);
      if (live) {
        throw new Error(
          `Canvas socket ${redactHomePath(this.socketPath)} is already in use by a live server`,
        );
      }
      try {
        unlinkSync(this.socketPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw err;
        }
      }
    }

    this.server = Bun.serve({
      unix: this.socketPath,
      fetch: (req) => this.handleRequest(req),
    });

    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // Ignore chmod errors on unsupported filesystems.
    }
  }

  public stop(): void {
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    try {
      unlinkSync(this.socketPath);
    } catch {
      // Ignore ENOENT or already-unlinked socket.
    }
  }

  private async handleRequest(req: Request): Promise<Response> {
    try {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/health") {
        const body: CanvasSocketHealth = {
          ok: true,
          pid: process.pid,
          boards: this.store.listBoards().length,
          viewers: this.getClientCount(),
          d2Available: this.compiler.isD2Available(),
          socketPath: redactHomePath(this.socketPath),
        };
        return Response.json(body);
      }

      if (req.method === "GET" && url.pathname === "/v1/state") {
        return this.handleGetState(url);
      }

      if (req.method === "POST" && url.pathname === "/v1/board") {
        return await this.handlePostBoard(req);
      }

      if (req.method === "POST" && url.pathname === "/v1/set") {
        return await this.handlePostSet(req);
      }

      if (req.method === "POST" && url.pathname === "/v1/focus") {
        return await this.handlePostFocus(req);
      }

      return errorResponse(
        "not_found",
        `Unknown endpoint ${req.method} ${url.pathname}`,
      );
    } catch (err) {
      return errorResponse(
        "internal_error",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async readJsonBody(
    req: Request,
  ): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
        return {
          ok: false,
          response: errorResponse(
            "payload_too_large",
            `Request payload exceeds maximum size of ${MAX_JSON_BODY_BYTES} bytes`,
          ),
        };
      }
    }

    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > MAX_JSON_BODY_BYTES) {
      return {
        ok: false,
        response: errorResponse(
          "payload_too_large",
          `Request payload exceeds maximum size of ${MAX_JSON_BODY_BYTES} bytes`,
        ),
      };
    }

    let parsed: unknown;
    try {
      parsed = rawText.trim().length === 0 ? {} : JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        response: errorResponse("invalid_request", "Request body must be valid JSON"),
      };
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {
        ok: false,
        response: errorResponse(
          "invalid_request",
          "Request body must be a JSON object",
        ),
      };
    }

    return { ok: true, data: parsed as Record<string, unknown> };
  }

  private async handlePostBoard(req: Request): Promise<Response> {
    const parsed = await this.readJsonBody(req);
    if (!parsed.ok) return parsed.response;

    const body = parsed.data as Partial<CanvasBoardRequest>;
    if (typeof body.action !== "string" || !VALID_BOARD_ACTIONS.has(body.action)) {
      return errorResponse(
        "invalid_request",
        'Board action must be one of "list", "open", "clear", or "delete"',
      );
    }
    const action = body.action as CanvasBoardAction;
    const viewers = this.getClientCount();

    if (action === "list") {
      const res: CanvasBoardResponse = {
        ok: true,
        action: "list",
        boardId: this.store.getActiveBoardId(),
        pageId: this.store.getActivePageId(),
        boards: this.store.listBoards(),
        viewers,
      };
      return Response.json(res);
    }

    if (action === "open") {
      const boardId =
        body.boardId !== undefined ? body.boardId : CANVAS_DEFAULT_BOARD_ID;
      if (!isValidCanvasSlug(boardId)) {
        return errorResponse(
          "invalid_slug",
          `Invalid boardId slug "${String(boardId)}"`,
        );
      }
      if (body.pageId !== undefined && !isValidCanvasSlug(body.pageId)) {
        return errorResponse(
          "invalid_slug",
          `Invalid pageId slug "${String(body.pageId)}"`,
        );
      }

      const openResult = this.runBatched(() => {
        const opened = this.store.openBoard({
          boardId,
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(body.pageId !== undefined ? { pageId: body.pageId } : {}),
        });
        if (opened.ok && body.focus === true) {
          this.provider?.requestFocus();
        }
        return opened;
      });

      if (!openResult.ok) {
        return errorResponse(openResult.code, openResult.message);
      }

      const res: CanvasBoardResponse = {
        ok: true,
        action: "open",
        boardId: openResult.data.board.id,
        pageId: this.store.getActivePageId(),
        rev: openResult.data.board.rev,
        boards: this.store.listBoards(),
        viewers,
      };
      return Response.json(res);
    }

    if (action === "clear") {
      const boardId =
        body.boardId !== undefined
          ? body.boardId
          : (this.store.getActiveBoardId() ?? CANVAS_DEFAULT_BOARD_ID);
      if (!isValidCanvasSlug(boardId)) {
        return errorResponse(
          "invalid_slug",
          `Invalid boardId slug "${String(boardId)}"`,
        );
      }
      const cleared = this.store.clearBoard(boardId);
      if (!cleared.ok) {
        return errorResponse(cleared.code, cleared.message);
      }
      const res: CanvasBoardResponse = {
        ok: true,
        action: "clear",
        boardId: cleared.data.board.id,
        pageId: this.store.getActivePageId(),
        rev: cleared.data.board.rev,
        boards: this.store.listBoards(),
        viewers,
      };
      return Response.json(res);
    }

    // action === "delete"
    const boardId =
      body.boardId !== undefined ? body.boardId : this.store.getActiveBoardId();
    if (!boardId) {
      return errorResponse(
        "invalid_request",
        'Board action "delete" requires boardId when no board is active',
      );
    }
    if (!isValidCanvasSlug(boardId)) {
      return errorResponse(
        "invalid_slug",
        `Invalid boardId slug "${String(boardId)}"`,
      );
    }
    const deleted = this.store.deleteBoard(boardId);
    if (!deleted.ok) {
      return errorResponse(deleted.code, deleted.message);
    }
    const res: CanvasBoardResponse = {
      ok: true,
      action: "delete",
      boardId: this.store.getActiveBoardId(),
      pageId: this.store.getActivePageId(),
      boards: this.store.listBoards(),
      viewers,
    };
    return Response.json(res);
  }

  private async handlePostSet(req: Request): Promise<Response> {
    const parsed = await this.readJsonBody(req);
    if (!parsed.ok) return parsed.response;

    const body = parsed.data as Partial<CanvasSetRequest>;
    if (typeof body.format !== "string" || !VALID_FORMATS.has(body.format)) {
      return errorResponse(
        "invalid_request",
        'format must be one of "mermaid", "d2", or "svg"',
      );
    }
    if (typeof body.source !== "string") {
      return errorResponse("invalid_request", "source must be a string");
    }

    const boardId =
      body.boardId !== undefined
        ? body.boardId
        : (this.store.getActiveBoardId() ?? CANVAS_DEFAULT_BOARD_ID);
    const pageId =
      body.pageId !== undefined ? body.pageId : CANVAS_DEFAULT_PAGE_ID;

    if (!isValidCanvasSlug(boardId)) {
      return errorResponse(
        "invalid_slug",
        `Invalid boardId slug "${String(boardId)}"`,
      );
    }
    if (!isValidCanvasSlug(pageId)) {
      return errorResponse(
        "invalid_slug",
        `Invalid pageId slug "${String(pageId)}"`,
      );
    }

    if (
      body.highlight !== undefined &&
      (!Array.isArray(body.highlight) ||
        !body.highlight.every((id) => typeof id === "string"))
    ) {
      return errorResponse(
        "invalid_request",
        "highlight must be an array of strings",
      );
    }
    if (
      body.zoom !== undefined &&
      body.zoom !== "fit" &&
      body.zoom !== "ids"
    ) {
      return errorResponse(
        "invalid_request",
        'zoom must be either "fit" or "ids"',
      );
    }

    let normalizedChoices: CanvasChoice[] | undefined;
    if (body.choices !== undefined) {
      const checked = normalizeCanvasChoices(body.choices);
      if (!checked.ok) {
        return errorResponse("invalid_request", checked.message);
      }
      normalizedChoices = checked.choices;
    }

    const compiled = await this.compiler.compile({
      format: body.format as CanvasFormat,
      source: body.source,
      ...(typeof body.sketch === "boolean" ? { sketch: body.sketch } : {}),
    });
    if (!compiled.ok) {
      return errorResponse(compiled.code, compiled.message, {
        ...(compiled.hints ? { hints: compiled.hints } : {}),
      });
    }

    const warnings = [...compiled.warnings];
    const knownIds = new Set(compiled.nodeIds);
    const highlightIds = body.highlight?.map((id) => id.trim()).filter(Boolean);
    if (highlightIds) {
      for (const id of highlightIds) {
        if (!knownIds.has(id)) {
          warnings.push(`Unknown node id "${id}" on ${boardId}/${pageId}`);
        }
      }
    }

    const hasCue =
      body.caption !== undefined ||
      (highlightIds !== undefined && highlightIds.length > 0) ||
      body.zoom !== undefined;

    const upserted = this.runBatched(() => {
      const storeRes = this.store.upsertPage({
        boardId,
        pageId,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.boardTitle === "string"
          ? { boardTitle: body.boardTitle }
          : {}),
        format: compiled.format,
        source: body.source!,
        svg: compiled.svg,
        width: compiled.width,
        height: compiled.height,
        nodeIds: compiled.nodeIds,
        ...(normalizedChoices && normalizedChoices.length > 0
          ? { choices: normalizedChoices }
          : {}),
      });
      if (!storeRes.ok) return storeRes;

      if (hasCue) {
        this.provider?.emitCue({
          boardId,
          pageId,
          ...(highlightIds && highlightIds.length > 0
            ? { ids: highlightIds, highlight: true }
            : {}),
          ...(typeof body.caption === "string" ? { caption: body.caption } : {}),
          ...(body.zoom !== undefined ? { zoom: body.zoom } : {}),
          ...(normalizedChoices && normalizedChoices.length > 0
            ? { choices: normalizedChoices }
            : {}),
          durationMs: CANVAS_DEFAULT_CUE_DURATION_MS,
          open: body.focus === true,
        });
      } else if (body.focus === true) {
        this.provider?.requestFocus();
      }

      return storeRes;
    });

    if (!upserted.ok) {
      return errorResponse(upserted.code, upserted.message);
    }

    const viewers = this.getClientCount();
    const hints: string[] = [];
    if (viewers === 0) {
      hints.push("No Board clients currently connected");
    }

    const res: CanvasSetResponse = {
      ok: true,
      boardId,
      pageId,
      format: compiled.format,
      rev: upserted.data.page.rev,
      width: compiled.width,
      height: compiled.height,
      svgBytes: compiled.svgBytes,
      nodeIdsCount: compiled.nodeIds.length,
      viewers,
      warnings,
      hints,
    };
    return Response.json(res);
  }

  private async handlePostFocus(req: Request): Promise<Response> {
    const parsed = await this.readJsonBody(req);
    if (!parsed.ok) return parsed.response;

    const body = parsed.data as Partial<CanvasFocusRequest>;
    const boardId =
      body.boardId !== undefined ? body.boardId : this.store.getActiveBoardId();
    if (!boardId) {
      return errorResponse("not_found", "No active board to focus");
    }
    if (!isValidCanvasSlug(boardId)) {
      return errorResponse(
        "invalid_slug",
        `Invalid boardId slug "${String(boardId)}"`,
      );
    }

    const board = this.store.getBoard(boardId);
    if (!board) {
      return errorResponse("not_found", `Board "${boardId}" not found`);
    }

    const pageId =
      body.pageId !== undefined
        ? body.pageId
        : this.store.getActiveBoardId() === boardId &&
            this.store.getActivePageId()
          ? this.store.getActivePageId()!
          : board.activePageId;

    if (!isValidCanvasSlug(pageId)) {
      return errorResponse(
        "invalid_slug",
        `Invalid pageId slug "${String(pageId)}"`,
      );
    }

    const page = board.pages[pageId];
    if (!page) {
      return errorResponse(
        "not_found",
        `Page "${pageId}" not found in board "${boardId}"`,
      );
    }

    if (
      body.ids !== undefined &&
      (!Array.isArray(body.ids) ||
        !body.ids.every((id) => typeof id === "string"))
    ) {
      return errorResponse("invalid_request", "ids must be an array of strings");
    }
    if (
      body.zoom !== undefined &&
      body.zoom !== "fit" &&
      body.zoom !== "ids"
    ) {
      return errorResponse(
        "invalid_request",
        'zoom must be either "fit" or "ids"',
      );
    }

    let normalizedChoices: CanvasChoice[] | undefined;
    if (body.choices !== undefined) {
      const checked = normalizeCanvasChoices(body.choices);
      if (!checked.ok) {
        return errorResponse("invalid_request", checked.message);
      }
      normalizedChoices = checked.choices;
    }

    const warnings: string[] = [];
    const requestedIds = body.ids?.map((id) => id.trim()).filter(Boolean);
    if (requestedIds) {
      const known = new Set(page.nodeIds);
      for (const id of requestedIds) {
        if (!known.has(id)) {
          warnings.push(`Unknown node id "${id}" on ${boardId}/${pageId}`);
        }
      }
    }

    const durationMs = clampCueDurationMs(body.durationMs);
    const cue = this.runBatched(() => {
      if (
        this.store.getActiveBoardId() !== boardId ||
        this.store.getActivePageId() !== pageId
      ) {
        this.store.selectPage(boardId, pageId);
      }

      if (normalizedChoices !== undefined) {
        this.store.setPageChoices(boardId, pageId, normalizedChoices);
      }

      if (this.provider) {
        return this.provider.emitCue({
          boardId,
          pageId,
          ...(requestedIds && requestedIds.length > 0
            ? { ids: requestedIds }
            : {}),
          ...(typeof body.caption === "string" ? { caption: body.caption } : {}),
          ...(typeof body.highlight === "boolean"
            ? { highlight: body.highlight }
            : {}),
          ...(body.zoom !== undefined ? { zoom: body.zoom } : {}),
          ...(normalizedChoices && normalizedChoices.length > 0
            ? { choices: normalizedChoices }
            : {}),
          durationMs,
          open: body.open === true,
        });
      }

      this.fallbackCueSeq += 1;
      const fallback: CanvasCue = {
        seq: this.fallbackCueSeq,
        boardId,
        pageId,
        ...(requestedIds && requestedIds.length > 0 ? { ids: requestedIds } : {}),
        ...(typeof body.caption === "string" ? { caption: body.caption } : {}),
        ...(typeof body.highlight === "boolean"
          ? { highlight: body.highlight }
          : {}),
        ...(body.zoom !== undefined ? { zoom: body.zoom } : {}),
        ...(normalizedChoices && normalizedChoices.length > 0
          ? { choices: normalizedChoices }
          : {}),
        durationMs,
        issuedAt: this.now().toISOString(),
      };
      return fallback;
    });

    const viewers = this.getClientCount();
    const hints: string[] = [];
    if (viewers === 0) {
      hints.push("No Board clients currently connected");
    }

    const res: CanvasFocusResponse = {
      ok: true,
      boardId,
      pageId,
      cue,
      viewers,
      warnings,
      hints,
    };
    return Response.json(res);
  }

  private handleGetState(url: URL): Response {
    const rawFormat = url.searchParams.get("format") ?? "summary";
    if (rawFormat !== "summary" && rawFormat !== "json") {
      return errorResponse(
        "invalid_request",
        'format query parameter must be "summary" or "json"',
      );
    }

    const boardIdParam = url.searchParams.get("boardId")?.trim() || undefined;
    const pageIdParam = url.searchParams.get("pageId")?.trim() || undefined;

    if (boardIdParam !== undefined && !isValidCanvasSlug(boardIdParam)) {
      return errorResponse(
        "invalid_slug",
        `Invalid boardId slug "${boardIdParam}"`,
      );
    }
    if (pageIdParam !== undefined && !isValidCanvasSlug(pageIdParam)) {
      return errorResponse(
        "invalid_slug",
        `Invalid pageId slug "${pageIdParam}"`,
      );
    }

    const targetBoardId = boardIdParam ?? this.store.getActiveBoardId();
    let targetBoard: StoredCanvasBoard | null = null;
    if (targetBoardId) {
      targetBoard = this.store.getBoard(targetBoardId);
      if (boardIdParam !== undefined && !targetBoard) {
        return errorResponse("not_found", `Board "${boardIdParam}" not found`);
      }
    }

    let targetPage: StoredCanvasPage | null = null;
    if (pageIdParam !== undefined) {
      if (!targetBoard) {
        return errorResponse(
          "not_found",
          `Page "${pageIdParam}" requested without an existing board`,
        );
      }
      targetPage = targetBoard.pages[pageIdParam] ?? null;
      if (!targetPage) {
        return errorResponse(
          "not_found",
          `Page "${pageIdParam}" not found in board "${targetBoard.id}"`,
        );
      }
    } else if (targetBoard) {
      const candidatePageId =
        targetBoard.id === this.store.getActiveBoardId() &&
        this.store.getActivePageId()
          ? this.store.getActivePageId()!
          : targetBoard.activePageId;
      targetPage =
        targetBoard.pages[candidatePageId] ??
        Object.values(targetBoard.pages)[0] ??
        null;
    }

    const includeSource = rawFormat === "json";
    const baseState: Omit<CanvasStateResponse, "summaryText"> = {
      ok: true,
      format: rawFormat,
      d2Available: this.compiler.isD2Available(),
      viewers: this.getClientCount(),
      activeBoardId: this.store.getActiveBoardId(),
      activePageId: this.store.getActivePageId(),
      boards: this.store.listBoards(),
      ...(targetBoard
        ? {
            board: {
              id: targetBoard.id,
              title: targetBoard.title,
              activePageId: targetBoard.activePageId,
              rev: targetBoard.rev,
              updatedAt: targetBoard.updatedAt,
              pages: Object.values(targetBoard.pages).map((p) =>
                toPageDetail(p, includeSource),
              ),
            },
          }
        : {}),
      ...(targetPage
        ? { page: toPageDetail(targetPage, includeSource) }
        : {}),
    };

    const res: CanvasStateResponse = {
      ...baseState,
      ...(rawFormat === "summary"
        ? { summaryText: buildSummaryText(baseState) }
        : {}),
    };
    return Response.json(res);
  }

  private runBatched<T>(fn: () => T): T {
    return this.provider ? this.provider.batch(fn) : fn();
  }
}
