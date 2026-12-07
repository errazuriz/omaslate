import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CANVAS_DEFAULT_PAGE_ID,
  CANVAS_MAX_BOARDS,
  CANVAS_MAX_CHOICE_LABEL_LEN,
  CANVAS_MAX_CHOICE_VALUE_LEN,
  CANVAS_MAX_CHOICES,
  CANVAS_MAX_NODE_IDS,
  CANVAS_MAX_PAGES_PER_BOARD,
  CANVAS_MAX_SVG_BYTES,
  isValidCanvasSlug,
} from "../../shared/canvas-protocol.ts";
import type {
  CanvasBoardSummary,
  CanvasChoice,
  CanvasFeedback,
  CanvasFormat,
} from "../../shared/types.ts";

export interface StoredCanvasPage {
  id: string;
  title?: string;
  format: CanvasFormat;
  source: string;
  svg: string;
  width: number;
  height: number;
  svgBytes: number;
  nodeIds: string[];
  rev: number;
  updatedAt: string;
  choices?: CanvasChoice[];
  lastFeedback?: CanvasFeedback | null;
}

export interface StoredCanvasBoard {
  id: string;
  title: string;
  activePageId: string;
  rev: number;
  updatedAt: string;
  pages: Record<string, StoredCanvasPage>;
}

export type CanvasStoreErrorCode =
  | "invalid_slug"
  | "not_found"
  | "limit_exceeded"
  | "payload_too_large";

export type CanvasStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: CanvasStoreErrorCode; message: string };

export interface CanvasStoreChangeEvent {
  kind: "open" | "select" | "upsert" | "choices" | "feedback" | "clear" | "delete";
  boardId: string | null;
  pageId: string | null;
}

export interface CanvasStoreOptions {
  dir?: string;
  now?: () => Date;
}

export interface OpenBoardInput {
  boardId: string;
  title?: string;
  pageId?: string;
}

export interface UpsertPageInput {
  boardId: string;
  pageId: string;
  title?: string;
  boardTitle?: string;
  format: CanvasFormat;
  source: string;
  svg: string;
  width: number;
  height: number;
  nodeIds: string[];
  choices?: CanvasChoice[];
}

const VALID_FORMATS = new Set<string>(["mermaid", "d2", "svg"]);
const CORRUPT_FILE_RE = /\.corrupt-\d+\.json$/;

export function resolveCanvasStateDir(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
): string {
  const override = env.OMASLATE_CANVAS_DIR?.trim();
  if (override) return override;
  const xdgState = env.XDG_STATE_HOME?.trim();
  const base = xdgState || join(homeDir, ".local", "state");
  return join(base, "omaslate", "canvas");
}

function isValidStoredChoices(raw: unknown): raw is CanvasChoice[] {
  if (!Array.isArray(raw) || raw.length > CANVAS_MAX_CHOICES) return false;
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return false;
    }
    const c = item as Record<string, unknown>;
    if (typeof c.id !== "string" || c.id.trim().length === 0 || seen.has(c.id)) {
      return false;
    }
    seen.add(c.id);
    if (
      typeof c.label !== "string" ||
      c.label.trim().length === 0 ||
      c.label.length > CANVAS_MAX_CHOICE_LABEL_LEN
    ) {
      return false;
    }
    if (
      c.value !== undefined &&
      (typeof c.value !== "string" || c.value.length > CANVAS_MAX_CHOICE_VALUE_LEN)
    ) {
      return false;
    }
  }
  return true;
}

function isValidStoredFeedback(raw: unknown): raw is CanvasFeedback | null {
  if (raw === null) return true;
  if (typeof raw !== "object" || Array.isArray(raw)) return false;
  const f = raw as Record<string, unknown>;
  return (
    typeof f.choiceId === "string" &&
    f.choiceId.length > 0 &&
    typeof f.label === "string" &&
    typeof f.text === "string" &&
    f.text.length > 0 &&
    f.text.length <= CANVAS_MAX_CHOICE_VALUE_LEN &&
    typeof f.autoEnter === "boolean" &&
    typeof f.sentAt === "string" &&
    f.sentAt.length > 0
  );
}

function choicesEqual(
  a: readonly CanvasChoice[] | undefined,
  b: readonly CanvasChoice[] | undefined,
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const ca = listA[i]!;
    const cb = listB[i]!;
    if (ca.id !== cb.id || ca.label !== cb.label || ca.value !== cb.value) {
      return false;
    }
  }
  return true;
}

function isValidStoredPage(raw: unknown): raw is StoredCanvasPage {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const p = raw as Record<string, unknown>;
  if (!isValidCanvasSlug(p.id)) return false;
  if (p.title !== undefined && typeof p.title !== "string") return false;
  if (typeof p.format !== "string" || !VALID_FORMATS.has(p.format)) return false;
  if (typeof p.source !== "string" || typeof p.svg !== "string") return false;
  if (
    typeof p.width !== "number" ||
    !Number.isFinite(p.width) ||
    p.width <= 0 ||
    typeof p.height !== "number" ||
    !Number.isFinite(p.height) ||
    p.height <= 0
  ) {
    return false;
  }
  const actualSvgBytes = Buffer.byteLength(p.svg, "utf8");
  if (actualSvgBytes > CANVAS_MAX_SVG_BYTES) return false;
  if (
    typeof p.rev !== "number" ||
    !Number.isInteger(p.rev) ||
    p.rev < 1
  ) {
    return false;
  }
  if (typeof p.updatedAt !== "string" || p.updatedAt.length === 0) return false;
  if (
    !Array.isArray(p.nodeIds) ||
    p.nodeIds.length > CANVAS_MAX_NODE_IDS ||
    !p.nodeIds.every((id) => typeof id === "string")
  ) {
    return false;
  }
  if (p.choices !== undefined && !isValidStoredChoices(p.choices)) return false;
  if (p.lastFeedback !== undefined && !isValidStoredFeedback(p.lastFeedback)) {
    return false;
  }
  return true;
}

function parseStoredBoard(raw: unknown, expectedBoardId: string): StoredCanvasBoard | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  if (b.schemaVersion !== 1) return null;
  if (b.id !== expectedBoardId || !isValidCanvasSlug(b.id)) return null;
  if (typeof b.title !== "string" || b.title.trim().length === 0) return null;
  if (!isValidCanvasSlug(b.activePageId)) return null;
  if (typeof b.rev !== "number" || !Number.isInteger(b.rev) || b.rev < 1) {
    return null;
  }
  if (typeof b.updatedAt !== "string" || b.updatedAt.length === 0) return null;
  if (!Array.isArray(b.pages)) {
    return null;
  }
  if (b.pages.length > CANVAS_MAX_PAGES_PER_BOARD) return null;

  const pages: Record<string, StoredCanvasPage> = {};
  for (const candidate of b.pages) {
    if (!isValidStoredPage(candidate)) return null;
    if (pages[candidate.id]) return null;
    pages[candidate.id] = {
      id: candidate.id,
      ...(candidate.title !== undefined ? { title: candidate.title } : {}),
      format: candidate.format,
      source: candidate.source,
      svg: candidate.svg,
      width: candidate.width,
      height: candidate.height,
      svgBytes: Buffer.byteLength(candidate.svg, "utf8"),
      nodeIds: [...candidate.nodeIds],
      rev: candidate.rev,
      updatedAt: candidate.updatedAt,
      ...(candidate.choices && candidate.choices.length > 0
        ? { choices: candidate.choices.map((c) => ({ ...c })) }
        : {}),
      ...(candidate.lastFeedback !== undefined
        ? {
            lastFeedback: candidate.lastFeedback
              ? { ...candidate.lastFeedback }
              : null,
          }
        : {}),
    };
  }

  return {
    id: b.id,
    title: b.title,
    activePageId: b.activePageId,
    rev: b.rev,
    updatedAt: b.updatedAt,
    pages,
  };
}

function sortBoardsDesc(a: StoredCanvasBoard, b: StoredCanvasBoard): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt < b.updatedAt ? 1 : -1;
  }
  return a.id.localeCompare(b.id);
}

export class CanvasStore {
  public readonly dir: string;
  private readonly now: () => Date;
  private readonly boards = new Map<string, StoredCanvasBoard>();
  private readonly listeners = new Set<(event: CanvasStoreChangeEvent) => void>();

  private activeBoardId: string | null = null;
  private activePageId: string | null = null;

  constructor(options?: CanvasStoreOptions) {
    this.dir = options?.dir ?? resolveCanvasStateDir();
    this.now = options?.now ?? (() => new Date());
    this.loadFromDisk();
  }

  public subscribe(
    listener: (event: CanvasStoreChangeEvent) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public listBoards(): CanvasBoardSummary[] {
    return Array.from(this.boards.values())
      .sort(sortBoardsDesc)
      .map((board) => ({
        id: board.id,
        title: board.title,
        pageCount: Object.keys(board.pages).length,
        activePageId: board.activePageId,
        rev: board.rev,
        updatedAt: board.updatedAt,
      }));
  }

  public getBoard(boardId: string): StoredCanvasBoard | null {
    if (!isValidCanvasSlug(boardId)) return null;
    const board = this.boards.get(boardId);
    return board ? structuredClone(board) : null;
  }

  public getPage(boardId: string, pageId: string): StoredCanvasPage | null {
    if (!isValidCanvasSlug(boardId) || !isValidCanvasSlug(pageId)) return null;
    const page = this.boards.get(boardId)?.pages[pageId];
    return page ? structuredClone(page) : null;
  }

  public getPageSvg(
    boardId: string,
    pageId: string,
  ): { svg: string; rev: number } | null {
    if (!isValidCanvasSlug(boardId) || !isValidCanvasSlug(pageId)) return null;
    const page = this.boards.get(boardId)?.pages[pageId];
    if (!page) return null;
    return { svg: page.svg, rev: page.rev };
  }

  public getActiveBoardId(): string | null {
    return this.activeBoardId;
  }

  public getActivePageId(): string | null {
    return this.activePageId;
  }

  public openBoard(
    input: OpenBoardInput,
  ): CanvasStoreResult<{ board: StoredCanvasBoard; created: boolean }> {
    if (!isValidCanvasSlug(input.boardId)) {
      return {
        ok: false,
        code: "invalid_slug",
        message: `Invalid boardId slug "${String(input.boardId)}"`,
      };
    }
    if (input.pageId !== undefined && !isValidCanvasSlug(input.pageId)) {
      return {
        ok: false,
        code: "invalid_slug",
        message: `Invalid pageId slug "${String(input.pageId)}"`,
      };
    }

    const existing = this.boards.get(input.boardId);
    const nowIso = this.now().toISOString();

    if (!existing) {
      if (this.boards.size >= CANVAS_MAX_BOARDS) {
        return {
          ok: false,
          code: "limit_exceeded",
          message: `Maximum board limit (${CANVAS_MAX_BOARDS}) reached`,
        };
      }
      const nextBoard: StoredCanvasBoard = {
        id: input.boardId,
        title: input.title?.trim() || input.boardId,
        activePageId: input.pageId ?? CANVAS_DEFAULT_PAGE_ID,
        rev: 1,
        updatedAt: nowIso,
        pages: {},
      };
      this.persistBoard(nextBoard);
      this.boards.set(nextBoard.id, nextBoard);
      this.activeBoardId = nextBoard.id;
      this.activePageId = null;
      this.emit({ kind: "open", boardId: nextBoard.id, pageId: null });
      return {
        ok: true,
        data: { board: structuredClone(nextBoard), created: true },
      };
    }

    const pageKeys = Object.keys(existing.pages);
    if (
      input.pageId !== undefined &&
      pageKeys.length > 0 &&
      !existing.pages[input.pageId]
    ) {
      return {
        ok: false,
        code: "not_found",
        message: `Page "${input.pageId}" not found in board "${input.boardId}"`,
      };
    }

    let changed = false;
    if (input.title !== undefined && input.title.trim().length > 0) {
      const nextTitle = input.title.trim();
      if (existing.title !== nextTitle) {
        existing.title = nextTitle;
        changed = true;
      }
    }
    if (input.pageId !== undefined && existing.activePageId !== input.pageId) {
      existing.activePageId = input.pageId;
      changed = true;
    }

    if (changed) {
      existing.rev += 1;
      existing.updatedAt = nowIso;
      this.persistBoard(existing);
    }

    this.activeBoardId = existing.id;
    this.activePageId = this.resolveBoardActivePageId(existing);
    this.emit({
      kind: "open",
      boardId: this.activeBoardId,
      pageId: this.activePageId,
    });

    return {
      ok: true,
      data: { board: structuredClone(existing), created: false },
    };
  }

  public selectBoard(
    boardId: string,
  ): CanvasStoreResult<{ board: StoredCanvasBoard; pageId: string | null }> {
    const lookup = this.resolveBoard(boardId);
    if (!lookup.ok) return lookup;
    const board = lookup.data;
    this.activeBoardId = board.id;
    this.activePageId = this.resolveBoardActivePageId(board);
    this.emit({
      kind: "select",
      boardId: this.activeBoardId,
      pageId: this.activePageId,
    });
    return {
      ok: true,
      data: { board: structuredClone(board), pageId: this.activePageId },
    };
  }

  public selectPage(
    boardId: string,
    pageId: string,
  ): CanvasStoreResult<{ board: StoredCanvasBoard; page: StoredCanvasPage }> {
    const lookup = this.resolvePage(boardId, pageId);
    if (!lookup.ok) return lookup;
    const { board, page } = lookup.data;
    if (board.activePageId !== pageId) {
      board.activePageId = pageId;
      this.persistBoard(board);
    }
    this.activeBoardId = board.id;
    this.activePageId = page.id;
    this.emit({
      kind: "select",
      boardId: board.id,
      pageId: page.id,
    });
    return {
      ok: true,
      data: { board: structuredClone(board), page: structuredClone(page) },
    };
  }

  public upsertPage(
    input: UpsertPageInput,
  ): CanvasStoreResult<{ board: StoredCanvasBoard; page: StoredCanvasPage }> {
    if (!isValidCanvasSlug(input.boardId)) {
      return {
        ok: false,
        code: "invalid_slug",
        message: `Invalid boardId slug "${String(input.boardId)}"`,
      };
    }
    if (!isValidCanvasSlug(input.pageId)) {
      return {
        ok: false,
        code: "invalid_slug",
        message: `Invalid pageId slug "${String(input.pageId)}"`,
      };
    }

    const svgBytes = Buffer.byteLength(input.svg, "utf8");
    if (svgBytes > CANVAS_MAX_SVG_BYTES) {
      return {
        ok: false,
        code: "payload_too_large",
        message: `SVG payload exceeds maximum size of ${CANVAS_MAX_SVG_BYTES} bytes (${svgBytes} bytes)`,
      };
    }

    const existingBoard = this.boards.get(input.boardId);
    if (!existingBoard && this.boards.size >= CANVAS_MAX_BOARDS) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `Maximum board limit (${CANVAS_MAX_BOARDS}) reached`,
      };
    }

    if (
      existingBoard &&
      !existingBoard.pages[input.pageId] &&
      Object.keys(existingBoard.pages).length >= CANVAS_MAX_PAGES_PER_BOARD
    ) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `Maximum page limit (${CANVAS_MAX_PAGES_PER_BOARD}) reached for board "${input.boardId}"`,
      };
    }

    const nowIso = this.now().toISOString();
    const prevPage = existingBoard?.pages[input.pageId];
    const nextChoices =
      input.choices && input.choices.length > 0
        ? input.choices.map((c) => ({ ...c }))
        : undefined;
    const preserveFeedback =
      prevPage !== undefined &&
      prevPage.source === input.source &&
      choicesEqual(prevPage.choices, nextChoices) &&
      prevPage.lastFeedback !== undefined &&
      prevPage.lastFeedback !== null;

    const nextPage: StoredCanvasPage = {
      id: input.pageId,
      ...(input.title !== undefined && input.title.trim().length > 0
        ? { title: input.title.trim() }
        : {}),
      format: input.format,
      source: input.source,
      svg: input.svg,
      width: input.width,
      height: input.height,
      svgBytes,
      nodeIds: input.nodeIds.slice(0, CANVAS_MAX_NODE_IDS),
      rev: prevPage ? prevPage.rev + 1 : 1,
      updatedAt: nowIso,
      ...(nextChoices ? { choices: nextChoices } : {}),
      ...(preserveFeedback && prevPage.lastFeedback
        ? { lastFeedback: { ...prevPage.lastFeedback } }
        : {}),
    };

    const nextBoard: StoredCanvasBoard = existingBoard
      ? {
          ...existingBoard,
          title:
            input.boardTitle?.trim() && input.boardTitle.trim().length > 0
              ? input.boardTitle.trim()
              : existingBoard.title,
          activePageId: input.pageId,
          rev: existingBoard.rev + 1,
          updatedAt: nowIso,
          pages: {
            ...existingBoard.pages,
            [input.pageId]: nextPage,
          },
        }
      : {
          id: input.boardId,
          title: input.boardTitle?.trim() || input.boardId,
          activePageId: input.pageId,
          rev: 1,
          updatedAt: nowIso,
          pages: {
            [input.pageId]: nextPage,
          },
        };

    this.persistBoard(nextBoard);
    this.boards.set(nextBoard.id, nextBoard);
    this.activeBoardId = nextBoard.id;
    this.activePageId = nextPage.id;
    this.emit({
      kind: "upsert",
      boardId: nextBoard.id,
      pageId: nextPage.id,
    });

    return {
      ok: true,
      data: {
        board: structuredClone(nextBoard),
        page: structuredClone(nextPage),
      },
    };
  }

  public setPageChoices(
    boardId: string,
    pageId: string,
    choices: CanvasChoice[],
  ): CanvasStoreResult<{ board: StoredCanvasBoard; page: StoredCanvasPage }> {
    const lookup = this.resolvePage(boardId, pageId);
    if (!lookup.ok) return lookup;
    const { board, page } = lookup.data;

    const nextChoices =
      choices.length > 0 ? choices.map((c) => ({ ...c })) : undefined;
    if (nextChoices) {
      page.choices = nextChoices;
    } else {
      delete page.choices;
    }
    delete page.lastFeedback;
    const nowIso = this.now().toISOString();
    page.updatedAt = nowIso;
    board.updatedAt = nowIso;

    this.persistBoard(board);
    this.emit({ kind: "choices", boardId: board.id, pageId: page.id });

    return {
      ok: true,
      data: {
        board: structuredClone(board),
        page: structuredClone(page),
      },
    };
  }

  public recordFeedback(
    boardId: string,
    pageId: string,
    feedback: CanvasFeedback,
  ): CanvasStoreResult<{ board: StoredCanvasBoard; page: StoredCanvasPage }> {
    const lookup = this.resolvePage(boardId, pageId);
    if (!lookup.ok) return lookup;
    const { board, page } = lookup.data;

    page.lastFeedback = { ...feedback };
    this.persistBoard(board);
    this.emit({ kind: "feedback", boardId: board.id, pageId: page.id });

    return {
      ok: true,
      data: {
        board: structuredClone(board),
        page: structuredClone(page),
      },
    };
  }

  public clearBoard(
    boardId: string,
  ): CanvasStoreResult<{ board: StoredCanvasBoard }> {
    const lookup = this.resolveBoard(boardId);
    if (!lookup.ok) return lookup;
    const existing = lookup.data;

    const cleared: StoredCanvasBoard = {
      ...existing,
      activePageId: CANVAS_DEFAULT_PAGE_ID,
      rev: existing.rev + 1,
      updatedAt: this.now().toISOString(),
      pages: {},
    };
    this.persistBoard(cleared);
    this.boards.set(cleared.id, cleared);
    if (this.activeBoardId === cleared.id) {
      this.activePageId = null;
    }
    this.emit({ kind: "clear", boardId: cleared.id, pageId: null });

    return {
      ok: true,
      data: { board: structuredClone(cleared) },
    };
  }

  public deleteBoard(
    boardId: string,
  ): CanvasStoreResult<{ deletedBoardId: string }> {
    const lookup = this.resolveBoard(boardId);
    if (!lookup.ok) return lookup;

    const filePath = join(this.dir, `${boardId}.json`);
    try {
      unlinkSync(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    this.boards.delete(boardId);

    if (this.activeBoardId === boardId) {
      const next = Array.from(this.boards.values()).sort(sortBoardsDesc)[0];
      if (next) {
        this.activeBoardId = next.id;
        this.activePageId = this.resolveBoardActivePageId(next);
      } else {
        this.activeBoardId = null;
        this.activePageId = null;
      }
    }

    this.emit({
      kind: "delete",
      boardId: this.activeBoardId,
      pageId: this.activePageId,
    });

    return {
      ok: true,
      data: { deletedBoardId: boardId },
    };
  }

  private resolveBoard(boardId: string): CanvasStoreResult<StoredCanvasBoard> {
    if (!isValidCanvasSlug(boardId)) {
      return {
        ok: false,
        code: "invalid_slug",
        message: `Invalid boardId slug "${String(boardId)}"`,
      };
    }
    const board = this.boards.get(boardId);
    if (!board) {
      return {
        ok: false,
        code: "not_found",
        message: `Board "${boardId}" not found`,
      };
    }
    return { ok: true, data: board };
  }

  private resolvePage(
    boardId: string,
    pageId: string,
  ): CanvasStoreResult<{ board: StoredCanvasBoard; page: StoredCanvasPage }> {
    const boardRes = this.resolveBoard(boardId);
    if (!boardRes.ok) return boardRes;
    if (!isValidCanvasSlug(pageId)) {
      return {
        ok: false,
        code: "invalid_slug",
        message: `Invalid pageId slug "${String(pageId)}"`,
      };
    }
    const page = boardRes.data.pages[pageId];
    if (!page) {
      return {
        ok: false,
        code: "not_found",
        message: `Page "${pageId}" not found in board "${boardId}"`,
      };
    }
    return { ok: true, data: { board: boardRes.data, page } };
  }

  private resolveBoardActivePageId(board: StoredCanvasBoard): string | null {
    if (board.pages[board.activePageId]) {
      return board.activePageId;
    }
    const firstKey = Object.keys(board.pages)[0];
    return firstKey ?? null;
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
  }

  private persistBoard(board: StoredCanvasBoard): void {
    this.ensureDir();
    const finalPath = join(this.dir, `${board.id}.json`);
    const rand = randomBytes(6).toString("hex");
    const tmpPath = join(
      this.dir,
      `${board.id}.json.${process.pid}.${rand}.tmp`,
    );
    const diskRecord = {
      schemaVersion: 1 as const,
      id: board.id,
      title: board.title,
      activePageId: board.activePageId,
      rev: board.rev,
      updatedAt: board.updatedAt,
      pages: Object.values(board.pages),
    };
    const payload = JSON.stringify(diskRecord, null, 2);
    writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
    renameSync(tmpPath, finalPath);
  }

  private loadFromDisk(): void {
    if (!existsSync(this.dir)) return;

    let entries: string[];
    try {
      entries = readdirSync(this.dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.endsWith(".json") || CORRUPT_FILE_RE.test(entry)) {
        continue;
      }
      const stem = entry.slice(0, -".json".length);
      if (!isValidCanvasSlug(stem)) {
        continue;
      }
      const fullPath = join(this.dir, entry);
      try {
        if (!statSync(fullPath).isFile()) continue;
      } catch {
        continue;
      }

      try {
        const rawText = readFileSync(fullPath, "utf8");
        const parsed: unknown = JSON.parse(rawText);
        const board = parseStoredBoard(parsed, stem);
        if (!board) {
          this.quarantineCorruptFile(fullPath, stem);
          continue;
        }
        if (this.boards.size < CANVAS_MAX_BOARDS) {
          this.boards.set(board.id, board);
        }
      } catch {
        this.quarantineCorruptFile(fullPath, stem);
      }
    }

    const initial = Array.from(this.boards.values()).sort(sortBoardsDesc)[0];
    if (initial) {
      this.activeBoardId = initial.id;
      this.activePageId = this.resolveBoardActivePageId(initial);
    }
  }

  private quarantineCorruptFile(fullPath: string, stem: string): void {
    const ts = this.now().getTime();
    const target = join(this.dir, `${stem}.corrupt-${ts}.json`);
    try {
      renameSync(fullPath, target);
    } catch {
      // Ignore if file disappeared or cannot be renamed.
    }
  }

  private emit(event: CanvasStoreChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener exceptions from store state.
      }
    }
  }
}
