import type { JSX } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  resolveWidgetType,
  type ActionResult,
  type ConfigError,
  type DeckConfig,
  type WidgetConfig,
  type WidgetId,
} from "../shared/types.ts";
import { FaceSwitcher, useFacePreference } from "./face-switcher.tsx";
import { TopBar, type TopBarDrawerItem } from "./top-bar.tsx";
import { useBoardState } from "./use-board-state.ts";
import {
  GenericWidgetDrawer,
  isSelfHeaderedWidget,
  resolveDrawerWidgets,
  resolveGridWidgets,
  resolveWidgetView,
} from "./widget-registry.tsx";

const TABLET_BREAKPOINT_PX = 900;

function useWakeLock(): void {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("wakeLock" in navigator) || !navigator.wakeLock) {
      return;
    }

    let sentinel: WakeLockSentinel | null = null;
    let cancelled = false;

    const acquire = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      try {
        sentinel = await navigator.wakeLock.request("screen");
        if (cancelled) {
          await sentinel.release();
          return;
        }
      } catch {
        // Ignore wake lock rejection on unsupported or backgrounded tabs.
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void acquire();
      }
    };

    void acquire();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      if (sentinel && !sentinel.released) {
        void sentinel.release().catch(() => {});
      }
    };
  }, []);
}

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState(
    () => typeof window !== "undefined" && window.innerWidth < TABLET_BREAKPOINT_PX,
  );

  useEffect(() => {
    const media = window.matchMedia(`(max-width: ${TABLET_BREAKPOINT_PX - 1}px)`);
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return compact;
}

export function widgetGridStyle(widget: WidgetConfig): JSX.CSSProperties {
  const p = widget.placement;
  if (!p) return {};

  const style: JSX.CSSProperties = {};
  if (p.col !== undefined && p.colSpan !== undefined) {
    style.gridColumn = `${p.col} / span ${p.colSpan}`;
  } else if (p.col !== undefined) {
    style.gridColumn = `${p.col}`;
  } else if (p.colSpan !== undefined) {
    style.gridColumn = `span ${p.colSpan}`;
  }

  if (p.row !== undefined && p.rowSpan !== undefined) {
    style.gridRow = `${p.row} / span ${p.rowSpan}`;
  } else if (p.row !== undefined) {
    style.gridRow = `${p.row}`;
  } else if (p.rowSpan !== undefined) {
    style.gridRow = `span ${p.rowSpan}`;
  }

  return style;
}

const BALANCED_3_ROW_TEMPLATE =
  "minmax(0, 0.78fr) minmax(0, 1.24fr) minmax(0, 0.98fr)";

export function boardGridStyle(config: DeckConfig): JSX.CSSProperties {
  const gridWidgets = resolveGridWidgets(config);
  let maxRow = config.grid.rows ?? 0;
  for (const widget of gridWidgets) {
    const row = widget.placement?.row;
    if (row !== undefined) {
      const endRow = row + (widget.placement?.rowSpan ?? 1) - 1;
      if (endRow > maxRow) maxRow = endRow;
    }
  }

  const hasClockRow1 = gridWidgets.some(
    (w) =>
      resolveWidgetType(w) === "system-clock" &&
      w.placement?.row === 1 &&
      (w.placement.rowSpan ?? 1) === 1,
  );
  const hasMediaRow2 = gridWidgets.some(
    (w) =>
      resolveWidgetType(w) === "media-audio" &&
      w.placement?.row === 2 &&
      (w.placement.rowSpan ?? 1) === 1,
  );

  const gridTemplateColumns =
    config.grid.colWeights && config.grid.colWeights.length > 0
      ? config.grid.colWeights.map((w) => `minmax(0, ${w}fr)`).join(" ")
      : `repeat(${config.grid.columns}, minmax(0, 1fr))`;

  const gridTemplateRows =
    config.grid.rowWeights && config.grid.rowWeights.length > 0
      ? config.grid.rowWeights.map((w) => `minmax(0, ${w}fr)`).join(" ")
      : maxRow === 3 && hasClockRow1 && hasMediaRow2
        ? BALANCED_3_ROW_TEMPLATE
        : config.grid.rows
          ? `repeat(${config.grid.rows}, minmax(0, 1fr))`
          : undefined;

  return {
    gridTemplateColumns,
    ...(gridTemplateRows ? { gridTemplateRows } : {}),
    gap: `${config.grid.gap ?? 12}px`,
  };
}

function ConfigErrorBanner({ error }: { error: ConfigError }) {
  return (
    <aside class="config-error-banner" role="alert">
      <div class="config-error-title">
        Deck Config Error — serving last valid layout
      </div>
      <div class="config-error-message">{error.message}</div>
      {error.details && error.details.length > 0 && (
        <ul class="config-error-details">
          {error.details.slice(0, 4).map((detail, idx) => (
            <li key={idx}>{detail}</li>
          ))}
        </ul>
      )}
    </aside>
  );
}

export function App() {
  const { state, status, reconnectAttempt, toast, latency, sendAction, sendPing } =
    useBoardState();
  useWakeLock();
  const isCompact = useIsCompactViewport();
  const [activeTabId, setActiveTabId] = useState<WidgetId | null>(null);
  const [activeDrawerId, setActiveDrawerId] = useState<WidgetId | null>(null);

  const gridWidgets = useMemo(
    () => (state ? resolveGridWidgets(state.config) : []),
    [state?.config],
  );
  const drawerEntries = useMemo(
    () => (state ? resolveDrawerWidgets(state.config) : []),
    [state?.config],
  );

  // Keep active phone tab synced when DeckConfig changes
  useEffect(() => {
    if (gridWidgets.length === 0) {
      setActiveTabId(null);
      return;
    }
    if (!activeTabId || !gridWidgets.some((w) => w.id === activeTabId)) {
      setActiveTabId(gridWidgets[0]!.id);
    }
  }, [gridWidgets, activeTabId]);

  // Auto-clear activeDrawerId if that drawer disappears on a live config reload
  useEffect(() => {
    if (
      activeDrawerId !== null &&
      !drawerEntries.some((entry) => entry.id === activeDrawerId)
    ) {
      setActiveDrawerId(null);
    }
  }, [drawerEntries, activeDrawerId]);

  // Apply Omarchy theme tokens to :root CSS custom properties
  useEffect(() => {
    const tokens = state?.theme.tokens;
    if (!tokens) return;
    const root = document.documentElement.style;
    root.setProperty("--bg", tokens.bg);
    root.setProperty("--surface", tokens.surface);
    root.setProperty("--fg", tokens.fg);
    root.setProperty("--muted", tokens.muted);
    root.setProperty("--accent", tokens.accent);
    root.setProperty("--border", tokens.border);
  }, [state?.theme]);

  const { face, isOverridden, selectFace } = useFacePreference(
    state?.config.face ?? "airport",
    state?.theme.tokens.bg,
  );

  // Stabilize per-widget sendAction dispatchers so memoized widgets skip re-renders
  // when unrelated widgets emit updates.
  const widgetSendActionCacheRef = useRef<{
    base: typeof sendAction | null;
    map: Map<WidgetId, (action: string, payload?: unknown) => Promise<ActionResult>>;
  }>({ base: null, map: new Map() });

  const getWidgetSendAction = useCallback(
    (widgetId: WidgetId) => {
      const cache = widgetSendActionCacheRef.current;
      if (cache.base !== sendAction) {
        cache.base = sendAction;
        cache.map.clear();
      }
      let fn = cache.map.get(widgetId);
      if (!fn) {
        fn = (action: string, payload?: unknown) =>
          sendAction(widgetId, action, payload);
        cache.map.set(widgetId, fn);
      }
      return fn;
    },
    [sendAction],
  );

  const handleToggleDrawer = useCallback((id: WidgetId) => {
    setActiveDrawerId((prev) => (prev === id ? null : id));
  }, []);

  const handleCloseActiveDrawer = useCallback(() => {
    setActiveDrawerId(null);
  }, []);

  const faceSwitcherSlot = useMemo(
    () => (
      <FaceSwitcher
        face={face}
        isOverridden={isOverridden}
        themeName={state?.theme.name}
        onSelect={selectFace}
      />
    ),
    [face, isOverridden, state?.theme.name, selectFace],
  );

  const topBarDrawers = useMemo<TopBarDrawerItem[]>(() => {
    return drawerEntries.map((entry) => {
      const widgetState = state?.widgets[entry.id];
      const open = activeDrawerId === entry.id;
      const baseClassName = entry.drawer.pillBaseClassName ?? "numpad-toggle-btn";
      const className = entry.drawer.getPillClassName
        ? entry.drawer.getPillClassName(widgetState, open)
        : open
          ? `${baseClassName}-active`
          : "";
      const tooltip = entry.drawer.getPillTooltip
        ? entry.drawer.getPillTooltip(widgetState, open)
        : open
          ? `Close ${entry.drawer.title}`
          : `Open ${entry.drawer.title}`;
      const indicator = entry.drawer.renderPillIndicator
        ? entry.drawer.renderPillIndicator(widgetState)
        : undefined;
      return {
        id: entry.id,
        label: entry.drawer.pillLabel,
        baseClassName,
        className,
        tooltip,
        indicator,
      };
    });
  }, [drawerEntries, state?.widgets, activeDrawerId]);

  const selectedWidget =
    gridWidgets.find((w) => w.id === activeTabId) ?? gridWidgets[0];
  const activeDrawerEntry =
    activeDrawerId !== null
      ? drawerEntries.find((entry) => entry.id === activeDrawerId) ?? null
      : null;

  return (
    <div class="board-shell" data-face={face} data-compact={isCompact ? "true" : "false"} data-locked={state?.locked ? "true" : "false"}>
      <TopBar
        hyprland={state?.hyprland}
        locked={Boolean(state?.locked)}
        status={status}
        reconnectAttempt={reconnectAttempt}
        drawers={topBarDrawers}
        activeDrawerId={activeDrawerId}
        onToggleDrawer={handleToggleDrawer}
        rightSlot={faceSwitcherSlot}
        latency={latency}
        onPing={sendPing}
        sendAction={sendAction}
      />

      {state?.configError && <ConfigErrorBanner error={state.configError} />}

      {toast && (
        <div class={`toast toast-${toast.kind}`} role="status">
          {toast.message}
        </div>
      )}

      <main class="board-main">
        {!state ? (
          <div class="board-loading">
            <div class="board-loading-title">Connecting to OmaSlate Bridge…</div>
            <div class="board-loading-sub">
              Waiting for Board State snapshot over WebSocket
            </div>
          </div>
        ) : gridWidgets.length === 0 ? (
          <div class="board-loading">
            <div class="board-loading-title">No enabled widgets</div>
            <div class="board-loading-sub">
              Enable at least one widget in Deck Config to populate the Board.
            </div>
          </div>
        ) : isCompact ? (
          selectedWidget && (
            <section
              class="widget-card widget-card-compact"
              data-widget-id={selectedWidget.id}
              data-widget-type={resolveWidgetType(selectedWidget)}
            >
              {(() => {
                const View = resolveWidgetView(selectedWidget);
                const viewEl = (
                  <View
                    config={selectedWidget}
                    state={state.widgets[selectedWidget.id]}
                    locked={state.locked}
                    sendAction={getWidgetSendAction(selectedWidget.id)}
                  />
                );
                if (isSelfHeaderedWidget(selectedWidget)) {
                  return viewEl;
                }
                return (
                  <>
                    <div class="widget-card-header">
                      <span class="widget-card-title">
                        {selectedWidget.title ?? selectedWidget.id}
                      </span>
                    </div>
                    <div class="widget-card-body">{viewEl}</div>
                  </>
                );
              })()}
            </section>
          )
        ) : (
          <div class="widget-grid" style={boardGridStyle(state.config)}>
            {gridWidgets.map((widget) => {
              const widgetType = resolveWidgetType(widget);
              const View = resolveWidgetView(widget);
              const viewEl = (
                <View
                  config={widget}
                  state={state.widgets[widget.id]}
                  locked={state.locked}
                  sendAction={getWidgetSendAction(widget.id)}
                />
              );
              return (
                <section
                  key={widget.id}
                  class="widget-card"
                  data-widget-id={widget.id}
                  data-widget-type={widgetType}
                  style={widgetGridStyle(widget)}
                >
                  {isSelfHeaderedWidget(widget) ? (
                    viewEl
                  ) : (
                    <>
                      <div class="widget-card-header">
                        <span class="widget-card-title">
                          {widget.title ?? widget.id}
                        </span>
                      </div>
                      <div class="widget-card-body">{viewEl}</div>
                    </>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </main>

      {isCompact && gridWidgets.length > 0 && (
        <nav class="bottom-tabs" aria-label="Widgets">
          {gridWidgets.map((widget) => {
            const isSelected = widget.id === selectedWidget?.id;
            return (
              <button
                key={widget.id}
                type="button"
                class={`bottom-tab ${isSelected ? "bottom-tab-active" : ""}`}
                onClick={() => setActiveTabId(widget.id)}
              >
                <span class="bottom-tab-label">
                  {widget.title ?? widget.id}
                </span>
              </button>
            );
          })}
        </nav>
      )}

      {activeDrawerEntry &&
        (() => {
          const DrawerComponent = activeDrawerEntry.drawer.DrawerComponent;
          const widgetState = state?.widgets[activeDrawerEntry.id];
          const widgetSendAction = getWidgetSendAction(activeDrawerEntry.id);
          if (DrawerComponent) {
            return (
              <DrawerComponent
                key={activeDrawerEntry.id}
                open={true}
                compact={isCompact}
                locked={Boolean(state?.locked)}
                config={activeDrawerEntry.config}
                state={widgetState}
                sendAction={widgetSendAction}
                onClose={handleCloseActiveDrawer}
              />
            );
          }
          return (
            <GenericWidgetDrawer
              key={activeDrawerEntry.id}
              open={true}
              compact={isCompact}
              locked={Boolean(state?.locked)}
              config={activeDrawerEntry.config}
              state={widgetState}
              drawer={activeDrawerEntry.drawer}
              sendAction={widgetSendAction}
              onClose={handleCloseActiveDrawer}
            />
          );
        })()}
    </div>
  );
}
