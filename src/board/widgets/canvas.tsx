import type { JSX } from "preact";
import { memo } from "preact/compat";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import type {
  CanvasChoice,
  CanvasCue,
  CanvasState,
} from "../../shared/types.ts";
import {
  useCanvasPanZoom,
  type CanvasTransform,
} from "../canvas-pan-zoom.ts";
import {
  addClassToken,
  clearElementChildren,
  computeCombinedTargetsBBox,
  findCanvasCueTargets,
  parseSafeSvgElement,
  readCachedCanvasSvg,
  readCanvasAutoOpenMuted,
  readCanvasTheme,
  removeClassToken,
  resetCanvasPrefsForTest,
  writeCachedCanvasSvg,
  writeCanvasAutoOpenMuted,
  writeCanvasTheme,
  type CanvasTheme,
  type ParseSvgResult,
} from "../canvas-dom.ts";
import { BoardIcon } from "../icons.tsx";
import type { WidgetSendActionFn, WidgetViewProps } from "../widget-registry.tsx";

export {
  findCanvasCueTargets,
  parseSafeSvgElement,
  readCanvasAutoOpenMuted,
  readCanvasTheme,
  resetCanvasPrefsForTest,
  writeCanvasAutoOpenMuted,
  writeCanvasTheme,
  type CanvasTheme,
  type ParseSvgResult,
};

const CLEAR_CONFIRM_MS = 4000;

export interface CanvasViewProps {
  compact: boolean;
  locked: boolean;
  state: CanvasState | undefined;
  sendAction: WidgetSendActionFn;
  onExit?: () => void;
  escapeDisabled?: boolean;
}

export const CanvasView = memo(function CanvasView({
  compact,
  locked,
  state,
  sendAction,
  onExit,
  escapeDisabled = false,
}: CanvasViewProps) {
  const [canvasTheme, setCanvasTheme] = useState<CanvasTheme>(() =>
    readCanvasTheme(),
  );
  const [autoOpenMuted, setAutoOpenMuted] = useState<boolean>(() =>
    readCanvasAutoOpenMuted(),
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [clearArmed, setClearArmed] = useState(false);
  const [fetchedSvg, setFetchedSvg] = useState<{
    key: string;
    svgText: string;
  } | null>(null);
  const [loadingSvg, setLoadingSvg] = useState(false);
  const [svgError, setSvgError] = useState<string | null>(null);
  const [mountVersion, setMountVersion] = useState(0);
  const [activeCaption, setActiveCaption] = useState<{
    seq: number;
    text: string;
  } | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const svgHostRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightedNodesRef = useRef<Element[]>([]);
  const lastHandledCueSeqRef = useRef<number>(0);

  const boards = state?.boards ?? [];
  const activeBoardId = state?.activeBoardId ?? null;
  const activePageId = state?.activePageId ?? null;
  const activeBoardPages = state?.activeBoardPages ?? [];
  const activePage = state?.activePage ?? null;
  const activeBoard = useMemo(
    () => boards.find((b) => b.id === activeBoardId) ?? null,
    [boards, activeBoardId],
  );

  const pageKey =
    activeBoardId && activePageId ? `${activeBoardId}:${activePageId}` : null;
  const pageRevKey = activePage
    ? `${pageKey ?? "none"}:${activePage.rev}:${activePage.svgUrl}`
    : null;

  const panZoom = useCanvasPanZoom({
    viewportRef: stageRef,
    contentWidth: activePage?.width ?? 0,
    contentHeight: activePage?.height ?? 0,
    pageKey,
  });

  const transformRef = useRef<CanvasTransform>(panZoom.transform);
  transformRef.current = panZoom.transform;

  // Disarm 2-tap Clear when locked, switching boards, or closing the popover
  const disarmClear = useCallback(() => {
    if (clearTimerRef.current !== null) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setClearArmed(false);
  }, []);

  useEffect(() => {
    disarmClear();
  }, [locked, activeBoardId, menuOpen, disarmClear]);

  useEffect(() => {
    return () => {
      if (clearTimerRef.current !== null) {
        clearTimeout(clearTimerRef.current);
      }
    };
  }, []);

  // Dismiss ⋯ overflow popover on outside tap
  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (moreBtnRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [menuOpen]);

  // Escape closes ⋯ popover first; when closed (and no overlay drawer open), exits to Board
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || escapeDisabled) return;
      if (menuOpen) {
        e.preventDefault();
        setMenuOpen(false);
        return;
      }
      if (!e.defaultPrevented) {
        onExit?.();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [menuOpen, escapeDisabled, onExit]);

  const inlineSvgText =
    activePage && typeof activePage.inlineSvg === "string"
      ? activePage.inlineSvg
      : null;

  const activeSvgPayload = useMemo(() => {
    if (!activePage || !pageRevKey) return null;
    if (inlineSvgText !== null) {
      return { key: pageRevKey, svgText: inlineSvgText };
    }
    const cached = readCachedCanvasSvg(pageRevKey);
    if (cached !== null) {
      return { key: pageRevKey, svgText: cached };
    }
    if (fetchedSvg && fetchedSvg.key === pageRevKey) {
      return fetchedSvg;
    }
    return null;
  }, [activePage, pageRevKey, inlineSvgText, fetchedSvg]);

  // Fetch svgUrl only when activePage omits inlineSvg (> 32 KB) and isn't already cached for this rev
  useEffect(() => {
    if (!activePage || !pageRevKey) {
      setFetchedSvg(null);
      setLoadingSvg(false);
      setSvgError(null);
      return;
    }

    if (inlineSvgText !== null) {
      setLoadingSvg(false);
      setSvgError(null);
      return;
    }

    const cached = readCachedCanvasSvg(pageRevKey);
    if (cached !== null) {
      setLoadingSvg(false);
      setSvgError(null);
      return;
    }

    if (!activePage.svgUrl) {
      setFetchedSvg(null);
      setLoadingSvg(false);
      setSvgError("Canvas page is missing both inlineSvg and svgUrl.");
      return;
    }

    const controller = new AbortController();
    setLoadingSvg(true);
    setSvgError(null);

    void fetch(activePage.svgUrl, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} loading canvas SVG`);
        }
        return res.text();
      })
      .then((text) => {
        if (controller.signal.aborted) return;
        writeCachedCanvasSvg(pageRevKey, text);
        setLoadingSvg(false);
        setFetchedSvg({ key: pageRevKey, svgText: text });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoadingSvg(false);
        setFetchedSvg(null);
        setSvgError(
          err instanceof Error ? err.message : "Failed to load canvas SVG",
        );
      });

    return () => {
      controller.abort();
    };
  }, [inlineSvgText, activePage?.svgUrl, pageRevKey]);

  // Mount parsed SVG synchronously BEFORE paint via useLayoutEffect + DOMParser + importNode (NEVER innerHTML).
  // Deliberately independent of canvasTheme so Paper <-> Face switches trigger 0 re-mounts!
  useLayoutEffect(() => {
    const host = svgHostRef.current;
    if (!host) return;

    if (!activeSvgPayload) {
      clearElementChildren(host);
      return;
    }

    const parsed = parseSafeSvgElement(activeSvgPayload.svgText, document);
    clearElementChildren(host);
    if (!parsed.ok) {
      setSvgError(parsed.error);
      return;
    }

    setSvgError(null);
    host.appendChild(parsed.element as unknown as Node);
    setMountVersion((v) => v + 1);
  }, [activeSvgPayload, pageKey]);

  // Clear cue highlights helper
  const clearCueHighlights = useCallback(() => {
    for (const el of highlightedNodesRef.current) {
      removeClassToken(el, "canvas-cue-highlight");
    }
    highlightedNodesRef.current = [];
  }, []);

  // Ephemeral Cue overlay (highlight, zoom-to-ids, floating caption)
  useEffect(() => {
    const cue: CanvasCue | null | undefined = state?.cue;
    if (!cue || !activeBoardId || !activePageId) return;
    if (cue.boardId !== activeBoardId || cue.pageId !== activePageId) return;
    if (cue.seq === lastHandledCueSeqRef.current) return;

    const host = svgHostRef.current;
    const svgRoot = host?.firstChild as Element | null;
    if (!svgRoot) return;

    lastHandledCueSeqRef.current = cue.seq;

    const totalDurationMs =
      Number.isFinite(cue.durationMs) && cue.durationMs > 0
        ? cue.durationMs
        : 0;
    const issuedAtMs = Date.parse(cue.issuedAt);
    let remainingMs = totalDurationMs;
    if (totalDurationMs > 0 && Number.isFinite(issuedAtMs)) {
      const elapsedMs = Date.now() - issuedAtMs;
      if (elapsedMs >= totalDurationMs) {
        return;
      }
      if (elapsedMs > 0) {
        remainingMs = Math.max(250, totalDurationMs - elapsedMs);
      }
    }

    if (cueTimerRef.current !== null) {
      clearTimeout(cueTimerRef.current);
      cueTimerRef.current = null;
    }
    clearCueHighlights();

    const targets =
      cue.ids && cue.ids.length > 0
        ? findCanvasCueTargets(svgRoot, cue.ids)
        : [];

    if (cue.highlight !== false && targets.length > 0) {
      for (const el of targets) {
        addClassToken(el, "canvas-cue-highlight");
      }
      highlightedNodesRef.current = targets;
    }

    if (cue.zoom === "ids" && targets.length > 0) {
      const bbox = computeCombinedTargetsBBox(
        targets,
        stageRef.current,
        transformRef.current,
      );
      if (bbox) {
        panZoom.zoomToRect(bbox);
      }
    } else if (cue.zoom === "fit") {
      panZoom.fit();
    }

    if (cue.caption && cue.caption.trim().length > 0) {
      setActiveCaption({ seq: cue.seq, text: cue.caption.trim() });
    } else {
      setActiveCaption(null);
    }

    if (remainingMs > 0) {
      cueTimerRef.current = setTimeout(() => {
        cueTimerRef.current = null;
        clearCueHighlights();
        setActiveCaption((prev) => (prev?.seq === cue.seq ? null : prev));
      }, remainingMs);
    }
  }, [
    state?.cue,
    activeBoardId,
    activePageId,
    mountVersion,
    clearCueHighlights,
    panZoom.zoomToRect,
    panZoom.fit,
  ]);

  // Clear cue highlights & caption on page change or unmount
  useEffect(() => {
    return () => {
      if (cueTimerRef.current !== null) {
        clearTimeout(cueTimerRef.current);
        cueTimerRef.current = null;
      }
      clearCueHighlights();
      setActiveCaption(null);
    };
  }, [pageKey, clearCueHighlights]);

  const currentPageIndex = activeBoardPages.findIndex(
    (p) => p.id === activePageId,
  );
  const canPrevPage = currentPageIndex > 0;
  const canNextPage =
    currentPageIndex >= 0 && currentPageIndex < activeBoardPages.length - 1;

  const displayTitle =
    activePage?.title || activeBoard?.title || activePage?.id || "Agent Canvas";
  const showBoardBadge = Boolean(
    activeBoardId && (boards.length > 1 || activeBoardId !== "default"),
  );
  const hasContent = Boolean(activeBoardId && boards.length > 0);
  const clearDisabled = locked || !hasContent;

  const handleToggleTheme = () => {
    const next: CanvasTheme = canvasTheme === "paper" ? "face" : "paper";
    setCanvasTheme(next);
    writeCanvasTheme(next);
  };

  const handleToggleAutoOpenMute = () => {
    const next = !autoOpenMuted;
    setAutoOpenMuted(next);
    writeCanvasAutoOpenMuted(next);
  };

  const handleSelectBoard = (e: JSX.TargetedEvent<HTMLSelectElement>) => {
    const boardId = e.currentTarget.value;
    if (boardId) {
      setMenuOpen(false);
      void sendAction("selectBoard", { boardId });
    }
  };

  const handleResetOneToOne = () => {
    panZoom.resetOneToOne();
    setMenuOpen(false);
  };

  const handleClearClick = () => {
    if (clearDisabled || !activeBoardId) return;
    if (!clearArmed) {
      setClearArmed(true);
      if (clearTimerRef.current !== null) clearTimeout(clearTimerRef.current);
      clearTimerRef.current = setTimeout(() => {
        clearTimerRef.current = null;
        setClearArmed(false);
      }, CLEAR_CONFIRM_MS);
      return;
    }
    disarmClear();
    setMenuOpen(false);
    void sendAction("clear", { boardId: activeBoardId });
  };

  const handleStepPage = (delta: -1 | 1) => {
    if (!activeBoardId) return;
    const nextIndex = currentPageIndex + delta;
    const targetPage = activeBoardPages[nextIndex];
    if (!targetPage) return;
    void sendAction("selectPage", {
      boardId: activeBoardId,
      pageId: targetPage.id,
    });
  };

  const choices = activePage?.choices ?? [];
  const lastFeedbackChoiceId = activePage?.lastFeedback?.choiceId ?? null;

  const handleChoiceReply = (choice: CanvasChoice, autoEnter: boolean) => {
    if (locked || !activeBoardId || !activePage) return;
    const text = choice.value ?? choice.label;
    void sendAction("reply", {
      boardId: activeBoardId,
      pageId: activePage.id,
      choiceId: choice.id,
      label: choice.label,
      text,
      autoEnter,
    });
  };

  const transformStyle = `translate3d(${panZoom.transform.tx}px, ${panZoom.transform.ty}px, 0) scale(${panZoom.transform.scale})`;

  return (
    <div
      class={`canvas-view ${compact ? "canvas-view-compact" : ""}`}
      data-widget-id="canvas"
      data-widget-type="canvas"
      data-canvas-theme={canvasTheme}
    >
      <div
        ref={stageRef}
        class="canvas-stage"
        data-canvas-theme={canvasTheme}
      >
        {!activePage ? (
          <div class="canvas-empty-sheet">
            <div class="canvas-empty-icon">
              <BoardIcon name="layers" size={28} />
            </div>
            <div class="canvas-empty-title">Agent Canvas is Ready</div>
            <div class="canvas-empty-desc">
              Push Mermaid, D2, or SVG architecture diagrams directly to this
              sheet from any terminal or coding agent:
            </div>
            <code class="canvas-empty-cmd">
              omaslate-canvas set diagram.mmd --board arch --title &quot;Flow&quot; --focus
            </code>
          </div>
        ) : (
          <>
            <div
              key={pageKey ?? "empty"}
              class={`canvas-transform-layer ${panZoom.isAnimating ? "canvas-transform-layer-animating" : ""}`}
              style={{ transform: transformStyle }}
            >
              <div
                ref={svgHostRef}
                class="canvas-svg-host"
                style={{
                  width: `${activePage.width}px`,
                  height: `${activePage.height}px`,
                }}
              />
            </div>

            {loadingSvg && (
              <div class="canvas-status-overlay" role="status">
                Loading diagram…
              </div>
            )}

            {svgError && (
              <div class="canvas-error-card" role="alert">
                <div class="canvas-error-title">Unable to display SVG</div>
                <div class="canvas-error-detail">{svgError}</div>
              </div>
            )}
          </>
        )}
      </div>

      {activePage && (
        <div class="canvas-paper-title">
          {showBoardBadge && (
            <span class="canvas-paper-board-badge">
              {activeBoard?.title || activeBoardId}
            </span>
          )}
          <span class="canvas-paper-title-text" title={displayTitle}>
            {displayTitle}
          </span>
        </div>
      )}

      <div class="canvas-bottom-stack">
        {activeCaption && (
          <div class="canvas-cue-caption" role="status" aria-live="polite">
            <span class="canvas-cue-caption-text">{activeCaption.text}</span>
            <button
              type="button"
              class="canvas-cue-caption-dismiss"
              aria-label="Dismiss caption"
              onClick={() => setActiveCaption(null)}
            >
              <BoardIcon name="close" size={14} />
            </button>
          </div>
        )}

        {choices.length > 0 && (
          <div
            class="canvas-choices-bar"
            role="group"
            aria-label="Quick replies"
          >
            {choices.map((choice) => {
              const isSent = lastFeedbackChoiceId === choice.id;
              const pasteText = choice.value ?? choice.label;
              return (
                <div
                  key={choice.id}
                  class={`canvas-choice-chip ${isSent ? "canvas-choice-chip-sent" : ""}`}
                  data-choice-id={choice.id}
                  data-sent={isSent ? "true" : "false"}
                >
                  <button
                    type="button"
                    class="canvas-choice-body"
                    disabled={locked}
                    title={
                      locked
                        ? "Quick replies disabled while host is locked"
                        : `Paste "${pasteText}" without Enter`
                    }
                    onClick={() => handleChoiceReply(choice, false)}
                  >
                    {isSent && (
                      <span class="canvas-choice-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                    <span class="canvas-choice-label">{choice.label}</span>
                  </button>
                  <button
                    type="button"
                    class="canvas-choice-enter"
                    disabled={locked}
                    aria-label={`Send ${choice.label} with Enter`}
                    title={
                      locked
                        ? "Quick replies disabled while host is locked"
                        : `Paste "${pasteText}" and press Enter`
                    }
                    onClick={() => handleChoiceReply(choice, true)}
                  >
                    ↵
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div class="canvas-hud-anchor">
          {menuOpen && (
            <div
              ref={popoverRef}
              class="canvas-more-popover"
              role="menu"
              aria-label="Canvas options"
            >
              {boards.length > 1 && (
                <div class="canvas-more-field">
                  <label class="canvas-more-field-label" for="canvas-board-select">
                    Board
                  </label>
                  <select
                    id="canvas-board-select"
                    class="canvas-board-select"
                    aria-label="Select canvas board"
                    value={activeBoardId ?? ""}
                    onChange={handleSelectBoard}
                  >
                    {boards.map((board) => (
                      <option key={board.id} value={board.id}>
                        {board.title}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <button
                type="button"
                role="menuitem"
                class="canvas-more-item"
                disabled={!activePage}
                onClick={handleResetOneToOne}
              >
                <span class="canvas-more-item-label">Actual size (1:1)</span>
                <span class="canvas-more-item-meta">100%</span>
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={!autoOpenMuted}
                class={`canvas-more-item canvas-mute-btn ${autoOpenMuted ? "canvas-mute-btn-muted" : ""}`}
                title={
                  autoOpenMuted
                    ? "Agent auto-open is muted — tap to enable"
                    : "Agent auto-open on focus is active — tap to mute"
                }
                onClick={handleToggleAutoOpenMute}
              >
                <span class="canvas-more-item-icon-label">
                  <BoardIcon
                    name={autoOpenMuted ? "bell-off" : "bell"}
                    size={15}
                  />
                  <span>Auto-open on focus</span>
                </span>
                <span class="canvas-more-item-state">
                  {autoOpenMuted ? "OFF" : "ON"}
                </span>
              </button>

              <div class="canvas-more-separator" aria-hidden="true" />

              <button
                type="button"
                role="menuitem"
                class={`canvas-more-item canvas-clear-btn ${clearArmed ? "canvas-clear-btn-armed" : ""}`}
                aria-label={
                  clearArmed
                    ? "Confirm clearing current board"
                    : locked
                      ? "Clear board (locked)"
                      : "Clear board"
                }
                title={
                  locked
                    ? "Clear disabled while host is locked"
                    : !hasContent
                      ? "No board to clear"
                      : clearArmed
                        ? "Tap again to clear board"
                        : "Clear current board"
                }
                disabled={clearDisabled}
                onClick={handleClearClick}
              >
                <span class="canvas-more-item-label">
                  {clearArmed
                    ? "Confirm?"
                    : locked
                      ? "Clear board (locked)"
                      : "Clear board"}
                </span>
              </button>
            </div>
          )}

          <div class="canvas-hud-pill" role="toolbar" aria-label="Canvas controls">
            {activeBoardPages.length > 1 && (
              <>
                <button
                  type="button"
                  class="canvas-hud-btn canvas-hud-page-btn"
                  aria-label="Previous page"
                  title="Previous page"
                  disabled={!canPrevPage}
                  onClick={() => handleStepPage(-1)}
                >
                  ←
                </button>
                <span class="canvas-hud-page-counter">
                  {Math.max(1, currentPageIndex + 1)}/{activeBoardPages.length}
                </span>
                <button
                  type="button"
                  class="canvas-hud-btn canvas-hud-page-btn"
                  aria-label="Next page"
                  title="Next page"
                  disabled={!canNextPage}
                  onClick={() => handleStepPage(1)}
                >
                  →
                </button>
                <span class="canvas-hud-divider" aria-hidden="true" />
              </>
            )}

            <button
              type="button"
              class="canvas-hud-btn"
              aria-label="Fit diagram to screen"
              title="Fit diagram to screen (or double-tap canvas)"
              disabled={!activePage}
              onClick={() => panZoom.fit()}
            >
              Fit
            </button>

            <button
              type="button"
              class={`canvas-hud-btn canvas-theme-btn ${canvasTheme === "paper" ? "canvas-theme-btn-paper" : "canvas-theme-btn-face"}`}
              aria-label={`Canvas theme: ${canvasTheme === "paper" ? "Paper" : "Face"} — tap to switch`}
              aria-pressed={canvasTheme === "paper"}
              title={
                canvasTheme === "paper"
                  ? "Switch to active OmaSlate Face theme"
                  : "Switch to Paper White sheet"
              }
              onClick={handleToggleTheme}
            >
              <BoardIcon
                name={canvasTheme === "paper" ? "sun" : "moon"}
                size={14}
              />
              <span>{canvasTheme === "paper" ? "Paper" : "Face"}</span>
            </button>

            <button
              ref={moreBtnRef}
              type="button"
              class={`canvas-hud-btn canvas-more-btn ${menuOpen ? "canvas-more-btn-open" : ""}`}
              aria-label="More canvas options"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              title="More options"
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              ⋯
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

/**
 * Compact grid-surface summary card if `canvas` is explicitly placed in the Board grid.
 */
export const CanvasWidget = memo(function CanvasWidget({
  state,
  sendAction,
}: WidgetViewProps<CanvasState>) {
  const boards = state?.boards ?? [];
  const activePage = state?.activePage ?? null;
  const pages = state?.activeBoardPages ?? [];
  const activeBoard =
    boards.find((b) => b.id === state?.activeBoardId) ?? null;
  const pageIdx = pages.findIndex((p) => p.id === state?.activePageId);

  if (!activePage) {
    return (
      <div class="canvas-grid-card canvas-grid-card-empty">
        <div class="canvas-grid-title">No active diagram</div>
        <div class="canvas-grid-meta">
          Push diagrams via <code>omaslate-canvas</code> or switch to the
          CANVAS view.
        </div>
      </div>
    );
  }

  return (
    <div class="canvas-grid-card">
      <div class="canvas-grid-head">
        <span class="canvas-grid-format">{activePage.format.toUpperCase()}</span>
        <span class="canvas-grid-count">
          {boards.length} {boards.length === 1 ? "board" : "boards"}
        </span>
      </div>
      <div class="canvas-grid-title">
        {activePage.title ?? activeBoard?.title ?? activePage.id}
      </div>
      <div class="canvas-grid-meta">
        {activeBoard?.title ? `${activeBoard.title} • ` : ""}
        {activePage.width}×{activePage.height} • rev {activePage.rev}
      </div>
      {pages.length > 1 && state?.activeBoardId && (
        <div class="canvas-grid-pager">
          <button
            type="button"
            class="canvas-tool-btn"
            disabled={pageIdx <= 0}
            onClick={() => {
              const prev = pages[pageIdx - 1];
              if (prev && state.activeBoardId) {
                void sendAction("selectPage", {
                  boardId: state.activeBoardId,
                  pageId: prev.id,
                });
              }
            }}
          >
            ← Prev
          </button>
          <span class="canvas-page-counter">
            {Math.max(1, pageIdx + 1)}/{pages.length}
          </span>
          <button
            type="button"
            class="canvas-tool-btn"
            disabled={pageIdx < 0 || pageIdx >= pages.length - 1}
            onClick={() => {
              const next = pages[pageIdx + 1];
              if (next && state.activeBoardId) {
                void sendAction("selectPage", {
                  boardId: state.activeBoardId,
                  pageId: next.id,
                });
              }
            }}
          >
            Next →
          </button>
        </div>
      )}
    </div>
  );
});
