import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  ActionResult,
  ConfigError,
  SnippetItem,
  SnippetsState,
} from "../../shared/types.ts";
import { BoardIcon } from "../icons.tsx";
import type { WidgetViewProps } from "../widget-registry.tsx";

const PASTED_FLASH_MS = 650;

export function normalizeSnippetPreview(text: string): string {
  return text.replace(/\r?\n\s*/g, " ").trim();
}

export function resolveActiveCategory(
  selected: string | null,
  categories: readonly string[],
): string | null {
  if (!selected) return null;
  return categories.includes(selected) ? selected : null;
}

export function filterSnippetsByCategory(
  snippets: readonly SnippetItem[],
  category: string | null,
): SnippetItem[] {
  if (!category) return [...snippets];
  return snippets.filter((item) => item.category === category);
}

export function buildPastePayload(
  id: string,
  autoEnterOverride?: boolean,
): { id: string; autoEnter?: boolean } {
  if (autoEnterOverride === undefined) {
    return { id };
  }
  return { id, autoEnter: autoEnterOverride };
}

interface SnippetsErrorNoticeProps {
  error: ConfigError;
}

function SnippetsErrorNotice({ error }: SnippetsErrorNoticeProps) {
  return (
    <div class="snippets-error-notice" role="alert">
      <div class="snippets-error-title">
        Snippets Config Error — showing last valid list
      </div>
      <div class="snippets-error-message">{error.message}</div>
      {error.details && error.details.length > 0 && (
        <ul class="snippets-error-details">
          {error.details.slice(0, 2).map((detail, idx) => (
            <li key={idx}>{detail}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface SnippetsSurfaceProps {
  state: SnippetsState | undefined;
  locked: boolean;
  onPaste: (id: string, autoEnter?: boolean) => void;
}

function SnippetsSurface({ state, locked, onPaste }: SnippetsSurfaceProps) {
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [pastedFeedback, setPastedFeedback] = useState<{
    id: string;
    withEnter: boolean;
  } | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const snippets = state?.snippets ?? [];
  const categories = state?.categories ?? [];
  const configError = state?.configError ?? null;

  const activeCategory = useMemo(
    () => resolveActiveCategory(selectedCategory, categories),
    [selectedCategory, categories],
  );

  // Sync state if the previously selected category disappears after hot-reload
  useEffect(() => {
    if (selectedCategory !== null && activeCategory === null) {
      setSelectedCategory(null);
    }
  }, [selectedCategory, activeCategory]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const visibleSnippets = useMemo(
    () => filterSnippetsByCategory(snippets, activeCategory),
    [snippets, activeCategory],
  );

  const triggerPaste = (snippet: SnippetItem, autoEnterOverride?: boolean) => {
    const withEnter = autoEnterOverride ?? snippet.autoEnter === true;
    if (!locked) {
      setPastedFeedback({ id: snippet.id, withEnter });
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      flashTimerRef.current = setTimeout(() => {
        setPastedFeedback((current) =>
          current?.id === snippet.id ? null : current,
        );
      }, PASTED_FLASH_MS);
    }
    onPaste(snippet.id, autoEnterOverride);
  };

  const handleSecondaryEnter = (
    e: JSX.TargetedMouseEvent<HTMLButtonElement>,
    snippet: SnippetItem,
  ) => {
    e.stopPropagation();
    triggerPaste(snippet, true);
  };

  return (
    <div
      class={`snippets-surface ${locked ? "snippets-surface-locked" : ""}`}
    >
      {locked && (
        <div class="snippets-locked-hint" role="status">
          <BoardIcon name="lock" size={13} />
          <span>Session locked (hyprlock)</span>
        </div>
      )}

      {configError && <SnippetsErrorNotice error={configError} />}

      {categories.length > 0 && (
        <div
          class="snippets-categories"
          role="group"
          aria-label="Snippet categories"
        >
          <button
            type="button"
            class={`snippets-cat-pill ${activeCategory === null ? "snippets-cat-pill-active" : ""}`}
            aria-pressed={activeCategory === null}
            onClick={() => setSelectedCategory(null)}
          >
            All
          </button>
          {categories.map((cat) => {
            const isActive = activeCategory === cat;
            return (
              <button
                key={cat}
                type="button"
                class={`snippets-cat-pill ${isActive ? "snippets-cat-pill-active" : ""}`}
                aria-pressed={isActive}
                onClick={() => setSelectedCategory(cat)}
              >
                {cat}
              </button>
            );
          })}
        </div>
      )}

      {snippets.length === 0 ? (
        <div class="snippets-empty">
          <BoardIcon name="clipboard" size={24} class="snippets-empty-icon" />
          <div class="snippets-empty-title">No prompt snippets yet</div>
          <div class="snippets-empty-note">
            Add entries to <code>~/.config/omaslate/snippets.yaml</code> —
            changes reload automatically on save.
          </div>
        </div>
      ) : visibleSnippets.length === 0 ? (
        <div class="snippets-empty">
          <div class="snippets-empty-title">
            No snippets in "{activeCategory}"
          </div>
          <button
            type="button"
            class="snippets-cat-pill snippets-cat-pill-active"
            onClick={() => setSelectedCategory(null)}
          >
            Show All
          </button>
        </div>
      ) : (
        <div class="snippets-list" role="list" aria-label="Prompt snippets">
          {visibleSnippets.map((snippet) => {
            const isPasted = pastedFeedback?.id === snippet.id;
            const pastedWithEnter = isPasted && pastedFeedback.withEnter;
            const isAutoEnter = snippet.autoEnter === true;
            const preview = normalizeSnippetPreview(snippet.text);

            const cardClasses = [
              "snippet-card",
              isAutoEnter ? "snippet-card-autoenter" : "",
              isPasted ? "snippet-card-pasted" : "",
            ]
              .filter(Boolean)
              .join(" ");

            return (
              <div key={snippet.id} class={cardClasses} role="listitem">
                <button
                  type="button"
                  class="snippet-card-main"
                  aria-label={
                    isAutoEnter
                      ? `Paste and send ${snippet.label}`
                      : `Paste ${snippet.label}`
                  }
                  title={snippet.text}
                  onClick={() => triggerPaste(snippet, undefined)}
                >
                  <div class="snippet-card-head">
                    <span class="snippet-card-label">{snippet.label}</span>
                    <span class="snippet-card-badges">
                      {isPasted ? (
                        <span class="snippet-pasted-badge" role="status">
                          {pastedWithEnter ? "SENT ↵" : "PASTED"}
                        </span>
                      ) : (
                        <>
                          {activeCategory === null && snippet.category && (
                            <span class="snippet-cat-tag">
                              {snippet.category}
                            </span>
                          )}
                          {isAutoEnter && (
                            <span
                              class="snippet-autoenter-badge"
                              title="Pastes and presses Enter"
                              aria-label="Auto-enter"
                            >
                              ↵
                            </span>
                          )}
                        </>
                      )}
                    </span>
                  </div>
                  <span class="snippet-card-preview">{preview}</span>
                </button>

                {!isAutoEnter && (
                  <button
                    type="button"
                    class="snippet-enter-btn"
                    aria-label={`Paste ${snippet.label} and press Enter`}
                    title="Paste + Enter"
                    onClick={(e) => handleSecondaryEnter(e, snippet)}
                  >
                    ↵
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SnippetsWidget({
  state,
  locked,
  sendAction,
}: WidgetViewProps<SnippetsState>) {
  return (
    <SnippetsSurface
      state={state}
      locked={locked}
      onPaste={(id, autoEnter) =>
        sendAction("paste", buildPastePayload(id, autoEnter))
      }
    />
  );
}

export interface SnippetsDrawerProps {
  open: boolean;
  state: SnippetsState | undefined;
  locked: boolean;
  isCompact: boolean;
  onClose: () => void;
  sendAction: (
    target: string,
    action: string,
    payload?: unknown,
  ) => Promise<ActionResult> | void;
}

export function SnippetsDrawer({
  open,
  state,
  locked,
  isCompact,
  onClose,
  sendAction,
}: SnippetsDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const totalCount = state?.snippets.length ?? 0;

  return (
    <aside
      class={`snippets-drawer ${isCompact ? "snippets-drawer-fullscreen" : "snippets-drawer-side"}`}
      role="dialog"
      aria-label="Prompt Snippets"
      aria-modal={isCompact}
    >
      <div class="snippets-drawer-header">
        <div class="snippets-drawer-title-group">
          <span class="snippets-drawer-badge">TXT</span>
          <span class="snippets-drawer-title">SNIPPETS</span>
          {totalCount > 0 && (
            <span class="snippets-drawer-count">{totalCount}</span>
          )}
        </div>
        <button
          type="button"
          class="snippets-drawer-close"
          aria-label="Close Snippets"
          title="Close Snippets"
          onClick={onClose}
        >
          <BoardIcon name="close" size={18} />
        </button>
      </div>

      <div class="snippets-drawer-body">
        <SnippetsSurface
          state={state}
          locked={locked}
          onPaste={(id, autoEnter) =>
            sendAction("snippets", "paste", buildPastePayload(id, autoEnter))
          }
        />
      </div>
    </aside>
  );
}
