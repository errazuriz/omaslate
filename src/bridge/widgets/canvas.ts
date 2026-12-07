import {
  buildCanvasSvgUrl,
  CANVAS_INLINE_SVG_MAX_BYTES,
  CANVAS_MAX_CHOICE_LABEL_LEN,
  CANVAS_MAX_CHOICE_VALUE_LEN,
  clampCueDurationMs,
  isValidCanvasSlug,
} from "../../shared/canvas-protocol.ts";
import type {
  ActionResult,
  CanvasChoice,
  CanvasCue,
  CanvasFeedback,
  CanvasPageSummary,
  CanvasPageView,
  CanvasState,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import type { ActionExecutor } from "../action-executor.ts";
import type { CanvasCompiler } from "../canvas/compiler.ts";
import type {
  CanvasStore,
  CanvasStoreChangeEvent,
  CanvasStoreErrorCode,
} from "../canvas/store.ts";
import type { PasteEngine } from "../paste-engine.ts";

export interface CanvasProviderOptions {
  store: CanvasStore;
  compiler: CanvasCompiler;
  actionExecutor: ActionExecutor;
  pasteEngine?: Pick<PasteEngine, "paste">;
  id?: string;
  now?: () => Date;
}

export interface EmitCueInput {
  boardId: string;
  pageId: string;
  ids?: string[];
  caption?: string;
  highlight?: boolean;
  zoom?: "fit" | "ids";
  choices?: CanvasChoice[];
  durationMs?: number;
  open?: boolean;
}

function mapStoreErrorToActionResult(
  code: CanvasStoreErrorCode,
  message: string,
): ActionResult {
  if (code === "not_found") {
    return { ok: false, code: "not_found", message };
  }
  if (code === "invalid_slug") {
    return { ok: false, code: "invalid_action", message };
  }
  return { ok: false, code: "error", message };
}

export class CanvasProvider implements WidgetProvider<CanvasState> {
  public readonly id: string;
  public readonly onDemand = true;

  private readonly store: CanvasStore;
  private readonly compiler: CanvasCompiler;
  private readonly actionExecutor: ActionExecutor;
  private readonly pasteEngine?: Pick<PasteEngine, "paste">;
  private readonly now: () => Date;

  private emitFn: ((state: CanvasState) => void) | null = null;
  private unsubscribeStore: (() => void) | null = null;
  private active = true;

  private focusSeq = 0;
  private contentSeq = 0;
  private cueSeq = 0;
  private cue: CanvasCue | null = null;

  private batchDepth = 0;
  private batchDirty = false;

  constructor(options: CanvasProviderOptions) {
    this.id = options.id ?? "canvas";
    this.store = options.store;
    this.compiler = options.compiler;
    this.actionExecutor = options.actionExecutor;
    this.pasteEngine = options.pasteEngine;
    this.now = options.now ?? (() => new Date());
    this.ensureStoreSubscription();
  }

  public start(
    emit: (state: CanvasState) => void,
    _config: WidgetConfig,
  ): void {
    this.emitFn = emit;
    this.ensureStoreSubscription();
  }

  public stop(): void {
    if (this.unsubscribeStore) {
      this.unsubscribeStore();
      this.unsubscribeStore = null;
    }
    this.emitFn = null;
  }

  public setActive(active: boolean): void {
    // Push-driven only: zero timers or background watchers to suspend/resume.
    this.active = active;
  }

  public isActive(): boolean {
    return this.active;
  }

  public getPageSvg(
    boardId: string,
    pageId: string,
  ): { svg: string; rev: number } | null {
    return this.store.getPageSvg(boardId, pageId);
  }

  public batch<T>(fn: () => T): T {
    this.batchDepth += 1;
    try {
      return fn();
    } finally {
      this.batchDepth = Math.max(0, this.batchDepth - 1);
      if (this.batchDepth === 0 && this.batchDirty) {
        this.batchDirty = false;
        this.emitCurrentSnapshot();
      }
    }
  }

  public requestFocus(): void {
    this.focusSeq += 1;
    this.scheduleEmit();
  }

  public emitCue(input: EmitCueInput): CanvasCue {
    this.cueSeq += 1;
    const nextCue: CanvasCue = {
      seq: this.cueSeq,
      boardId: input.boardId,
      pageId: input.pageId,
      ...(input.ids && input.ids.length > 0 ? { ids: [...input.ids] } : {}),
      ...(input.caption !== undefined ? { caption: input.caption } : {}),
      ...(input.highlight !== undefined ? { highlight: input.highlight } : {}),
      ...(input.zoom !== undefined ? { zoom: input.zoom } : {}),
      ...(input.choices && input.choices.length > 0
        ? { choices: input.choices.map((c) => ({ ...c })) }
        : {}),
      durationMs: clampCueDurationMs(input.durationMs),
      issuedAt: this.now().toISOString(),
    };
    this.cue = nextCue;
    if (input.open === true) {
      this.focusSeq += 1;
    }
    this.scheduleEmit();
    return structuredClone(nextCue);
  }

  public snapshot(): CanvasState {
    const boards = this.store.listBoards();
    const activeBoardId = this.store.getActiveBoardId();
    const activePageId = this.store.getActivePageId();
    const activeBoard = activeBoardId
      ? this.store.getBoard(activeBoardId)
      : null;

    const activeBoardPages: CanvasPageSummary[] = activeBoard
      ? Object.values(activeBoard.pages).map((p) => ({
          id: p.id,
          ...(p.title !== undefined ? { title: p.title } : {}),
          format: p.format,
          rev: p.rev,
          updatedAt: p.updatedAt,
        }))
      : [];

    let activePage: CanvasPageView | null = null;
    if (activeBoard && activePageId && activeBoard.pages[activePageId]) {
      const page = activeBoard.pages[activePageId]!;
      const includeInline =
        Buffer.byteLength(page.svg, "utf8") <= CANVAS_INLINE_SVG_MAX_BYTES;
      activePage = {
        id: page.id,
        ...(page.title !== undefined ? { title: page.title } : {}),
        format: page.format,
        width: page.width,
        height: page.height,
        rev: page.rev,
        updatedAt: page.updatedAt,
        ...(includeInline ? { inlineSvg: page.svg } : {}),
        svgUrl: buildCanvasSvgUrl(activeBoard.id, page.id, page.rev),
        ...(page.choices && page.choices.length > 0
          ? { choices: page.choices.map((c) => ({ ...c })) }
          : {}),
        lastFeedback: page.lastFeedback ? { ...page.lastFeedback } : null,
      };
    }

    return {
      available: true,
      boards,
      activeBoardId,
      activePageId,
      activeBoardPages,
      activePage,
      focusSeq: this.focusSeq,
      contentSeq: this.contentSeq,
      cue: this.cue ? structuredClone(this.cue) : null,
      d2Available: this.compiler.isD2Available(),
    };
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    if (action === "selectBoard") {
      const boardId = this.extractStringField(payload, "boardId");
      if (!boardId) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "selectBoard" requires a non-empty boardId',
        };
      }
      const res = this.store.selectBoard(boardId);
      if (!res.ok) {
        return mapStoreErrorToActionResult(res.code, res.message);
      }
      return { ok: true, code: "ok" };
    }

    if (action === "selectPage") {
      const pageId = this.extractStringField(payload, "pageId");
      if (!pageId) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "selectPage" requires a non-empty pageId',
        };
      }
      const explicitBoardId = this.extractOptionalStringField(
        payload,
        "boardId",
      );
      const boardId = explicitBoardId ?? this.store.getActiveBoardId();
      if (!boardId) {
        return {
          ok: false,
          code: "not_found",
          message: "No active board to select a page from",
        };
      }
      const res = this.store.selectPage(boardId, pageId);
      if (!res.ok) {
        return mapStoreErrorToActionResult(res.code, res.message);
      }
      return { ok: true, code: "ok" };
    }

    if (action === "clear") {
      const locked = await this.actionExecutor.guardLocked();
      if (locked) return locked;

      const explicitBoardId = this.extractOptionalStringField(
        payload,
        "boardId",
      );
      const boardId = explicitBoardId ?? this.store.getActiveBoardId();
      if (!boardId) {
        return {
          ok: false,
          code: "not_found",
          message: "No active board to clear",
        };
      }
      const res = this.store.clearBoard(boardId);
      if (!res.ok) {
        return mapStoreErrorToActionResult(res.code, res.message);
      }
      return { ok: true, code: "ok" };
    }

    if (action === "deleteBoard") {
      const locked = await this.actionExecutor.guardLocked();
      if (locked) return locked;

      const boardId = this.extractStringField(payload, "boardId");
      if (!boardId) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "deleteBoard" requires a non-empty boardId',
        };
      }
      const res = this.store.deleteBoard(boardId);
      if (!res.ok) {
        return mapStoreErrorToActionResult(res.code, res.message);
      }
      return { ok: true, code: "ok" };
    }

    if (action === "reply") {
      return this.executeReply(payload);
    }

    return {
      ok: false,
      code: "invalid_action",
      message: `canvas does not support action "${action}"`,
    };
  }

  private async executeReply(payload: unknown): Promise<ActionResult> {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return {
        ok: false,
        code: "invalid_action",
        message: 'canvas "reply" requires a JSON object payload',
      };
    }

    const obj = payload as Record<string, unknown>;
    if (obj.autoEnter !== undefined && typeof obj.autoEnter !== "boolean") {
      return {
        ok: false,
        code: "invalid_action",
        message: 'canvas "reply" autoEnter must be a boolean',
      };
    }
    const autoEnter = obj.autoEnter === true;

    let explicitBoardId: string | undefined;
    if (obj.boardId !== undefined) {
      if (typeof obj.boardId !== "string" || !isValidCanvasSlug(obj.boardId.trim())) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "reply" boardId must be a valid slug',
        };
      }
      explicitBoardId = obj.boardId.trim();
    }

    let explicitPageId: string | undefined;
    if (obj.pageId !== undefined) {
      if (typeof obj.pageId !== "string" || !isValidCanvasSlug(obj.pageId.trim())) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "reply" pageId must be a valid slug',
        };
      }
      explicitPageId = obj.pageId.trim();
    }

    let choiceId: string | undefined;
    if (obj.choiceId !== undefined) {
      if (typeof obj.choiceId !== "string" || obj.choiceId.trim().length === 0) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "reply" choiceId must be a non-empty string',
        };
      }
      choiceId = obj.choiceId.trim();
    }

    let explicitLabel: string | undefined;
    if (obj.label !== undefined) {
      if (typeof obj.label !== "string") {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "reply" label must be a string',
        };
      }
      const trimmed = obj.label.trim();
      if (trimmed.length > 0) {
        explicitLabel = trimmed;
      }
    }

    let explicitText: string | undefined;
    if (obj.text !== undefined) {
      if (typeof obj.text !== "string") {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "reply" text must be a string',
        };
      }
      const trimmed = obj.text.trim();
      if (trimmed.length === 0) {
        return {
          ok: false,
          code: "invalid_action",
          message: 'canvas "reply" text must not be empty',
        };
      }
      explicitText = trimmed;
    }

    const targetBoardId = explicitBoardId ?? this.store.getActiveBoardId();
    const targetBoard = targetBoardId ? this.store.getBoard(targetBoardId) : null;
    if (explicitBoardId && !targetBoard) {
      return {
        ok: false,
        code: "not_found",
        message: `Board "${explicitBoardId}" not found`,
      };
    }

    const targetPageId =
      explicitPageId ??
      (targetBoard
        ? targetBoard.id === this.store.getActiveBoardId() &&
          this.store.getActivePageId()
          ? this.store.getActivePageId()
          : targetBoard.activePageId
        : null);
    const targetPage =
      targetBoard && targetPageId
        ? (targetBoard.pages[targetPageId] ?? null)
        : null;
    if (explicitPageId && !targetPage) {
      return {
        ok: false,
        code: "not_found",
        message: `Page "${explicitPageId}" not found`,
      };
    }

    const matchedChoice =
      choiceId && targetPage?.choices
        ? targetPage.choices.find((c) => c.id === choiceId)
        : undefined;

    let pasteText: string;
    let resolvedChoiceId: string;
    let resolvedLabel: string;

    if (explicitText !== undefined) {
      pasteText = explicitText;
      resolvedChoiceId = choiceId ?? "custom";
      resolvedLabel =
        explicitLabel ??
        matchedChoice?.label ??
        pasteText.slice(0, CANVAS_MAX_CHOICE_LABEL_LEN);
    } else if (choiceId !== undefined) {
      if (!matchedChoice) {
        return {
          ok: false,
          code: "not_found",
          message: `Choice "${choiceId}" not found on canvas page`,
        };
      }
      pasteText = (matchedChoice.value ?? matchedChoice.label).trim();
      resolvedChoiceId = matchedChoice.id;
      resolvedLabel = explicitLabel ?? matchedChoice.label;
    } else {
      return {
        ok: false,
        code: "invalid_action",
        message: 'canvas "reply" requires either text or choiceId',
      };
    }

    if (
      pasteText.length === 0 ||
      pasteText.length > CANVAS_MAX_CHOICE_VALUE_LEN
    ) {
      return {
        ok: false,
        code: "invalid_action",
        message: `canvas "reply" text must be 1..${CANVAS_MAX_CHOICE_VALUE_LEN} characters`,
      };
    }

    const locked = await this.actionExecutor.guardLocked();
    if (locked) {
      return locked;
    }

    if (!this.pasteEngine) {
      return {
        ok: false,
        code: "error",
        message: "PasteEngine is not configured for canvas replies",
      };
    }

    const pasteResult = await this.pasteEngine.paste(pasteText, { autoEnter });
    if (!pasteResult.ok) {
      return pasteResult;
    }

    const feedback: CanvasFeedback = {
      choiceId: resolvedChoiceId,
      label: resolvedLabel,
      text: pasteText,
      autoEnter,
      sentAt: this.now().toISOString(),
    };

    if (targetBoardId && targetPageId && targetPage) {
      this.store.recordFeedback(targetBoardId, targetPageId, feedback);
    }

    return {
      ok: true,
      code: "ok",
      message: autoEnter
        ? `Sent "${resolvedLabel}"`
        : `Pasted "${resolvedLabel}"`,
      data: feedback,
    };
  }

  private ensureStoreSubscription(): void {
    if (this.unsubscribeStore) return;
    this.unsubscribeStore = this.store.subscribe((ev) =>
      this.handleStoreChange(ev),
    );
  }

  private handleStoreChange(event: CanvasStoreChangeEvent): void {
    if (
      event.kind === "upsert" ||
      event.kind === "clear" ||
      event.kind === "delete"
    ) {
      this.contentSeq += 1;
      this.cue = null;
    } else if (
      this.cue &&
      (this.cue.boardId !== event.boardId || this.cue.pageId !== event.pageId)
    ) {
      this.cue = null;
    }
    this.scheduleEmit();
  }

  private scheduleEmit(): void {
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      return;
    }
    this.emitCurrentSnapshot();
  }

  private emitCurrentSnapshot(): void {
    this.emitFn?.(this.snapshot());
  }

  private extractStringField(payload: unknown, key: string): string | null {
    if (typeof payload === "string") {
      const trimmed = payload.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return this.extractOptionalStringField(payload, key);
  }

  private extractOptionalStringField(
    payload: unknown,
    key: string,
  ): string | null {
    if (typeof payload !== "object" || payload === null) return null;
    const raw = (payload as Record<string, unknown>)[key];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
}

export function createCanvasProvider(
  options: CanvasProviderOptions,
): CanvasProvider {
  return new CanvasProvider(options);
}
