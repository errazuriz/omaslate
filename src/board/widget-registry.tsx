import type { ComponentChildren, ComponentType } from "preact";
import { useEffect } from "preact/hooks";
import {
  resolveWidgetType,
  type ActionResult,
  type DeckConfig,
  type NumpadState,
  type SnippetsState,
  type SuperwhisperState,
  type WidgetConfig,
  type WidgetId,
  type WidgetType,
} from "../shared/types.ts";
import { BoardIcon } from "./icons.tsx";
import { CanvasWidget } from "./widgets/canvas.tsx";
import { MacropadWidget } from "./widgets/macropad.tsx";
import { MediaAudioWidget } from "./widgets/media-audio.tsx";
import { NumpadDrawer, NumpadWidget } from "./widgets/numpad.tsx";
import { SnippetsDrawer, SnippetsWidget } from "./widgets/snippets.tsx";
import {
  buildSuperwhisperTopBarTooltip,
  resolveEffectivePhase,
  SuperwhisperDrawer,
  superwhisperPhaseTone,
  SuperwhisperWidget,
} from "./widgets/superwhisper.tsx";
import { SystemClockWidget } from "./widgets/system-clock.tsx";
import { T3LiveWidget } from "./widgets/t3-live.tsx";

export type WidgetSendActionFn = (
  action: string,
  payload?: unknown,
) => Promise<ActionResult>;

export interface WidgetViewProps<TState = unknown> {
  config: WidgetConfig;
  state: TState | undefined;
  locked: boolean;
  sendAction: WidgetSendActionFn;
}

export type WidgetDrawerSize = "full-right" | "two-row-right";

export interface WidgetDrawerViewProps<TState = unknown> {
  open: boolean;
  compact: boolean;
  locked: boolean;
  config: WidgetConfig;
  state: TState | undefined;
  sendAction: WidgetSendActionFn;
  onClose: () => void;
}

export interface WidgetDrawerSpec<TState = unknown> {
  pillLabel: string;
  title: string;
  badge?: string;
  size: WidgetDrawerSize;
  order: number;
  defaultOnDemand?: boolean;
  pillBaseClassName?: string;
  getPillClassName?: (state: TState | undefined, open: boolean) => string;
  getPillTooltip?: (state: TState | undefined, open: boolean) => string;
  renderPillIndicator?: (state: TState | undefined) => ComponentChildren;
  DrawerComponent?: ComponentType<WidgetDrawerViewProps<TState>>;
}

export interface BoardWidgetDefinition<TState = unknown> {
  type: WidgetType;
  View: ComponentType<WidgetViewProps<TState>>;
  selfHeadered?: boolean;
  drawer?: WidgetDrawerSpec<TState>;
}

export interface ResolvedDrawerEntry<TState = unknown> {
  id: WidgetId;
  type: WidgetType;
  config: WidgetConfig;
  definition: BoardWidgetDefinition<TState> | undefined;
  drawer: WidgetDrawerSpec<TState>;
}

function NumpadDrawerAdapter({
  open,
  compact,
  locked,
  sendAction,
  onClose,
}: WidgetDrawerViewProps<NumpadState>) {
  return (
    <NumpadDrawer
      open={open}
      locked={locked}
      isCompact={compact}
      onClose={onClose}
      sendAction={(_target, action, payload) => sendAction(action, payload)}
    />
  );
}

function SnippetsDrawerAdapter({
  open,
  compact,
  locked,
  state,
  sendAction,
  onClose,
}: WidgetDrawerViewProps<SnippetsState>) {
  return (
    <SnippetsDrawer
      open={open}
      state={state}
      locked={locked}
      isCompact={compact}
      onClose={onClose}
      sendAction={(_target, action, payload) => sendAction(action, payload)}
    />
  );
}

function SuperwhisperDrawerAdapter({
  open,
  compact,
  locked,
  state,
  sendAction,
  onClose,
}: WidgetDrawerViewProps<SuperwhisperState>) {
  return (
    <SuperwhisperDrawer
      open={open}
      state={state}
      locked={locked}
      isCompact={compact}
      onClose={onClose}
      sendAction={(_target, action, payload) => sendAction(action, payload)}
    />
  );
}

/**
 * Single Board registration point for all built-in Widget Types.
 * Adding a new built-in widget (grid or on-touch drawer) requires only
 * registering its BoardWidgetDefinition here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const WIDGET_DEFINITIONS: Record<WidgetType, BoardWidgetDefinition<any>> =
  {
    "system-clock": {
      type: "system-clock",
      View: SystemClockWidget,
      selfHeadered: true,
    },
    "media-audio": {
      type: "media-audio",
      View: MediaAudioWidget,
      selfHeadered: true,
    },
    macropad: {
      type: "macropad",
      View: MacropadWidget,
    },
    "t3-live": {
      type: "t3-live",
      View: T3LiveWidget,
      selfHeadered: true,
    },
    numpad: {
      type: "numpad",
      View: NumpadWidget,
      drawer: {
        pillLabel: "123",
        title: "Numpad",
        badge: "123",
        size: "full-right",
        order: 10,
        defaultOnDemand: true,
        pillBaseClassName: "numpad-toggle-btn",
        getPillClassName: (_state, open) =>
          open ? "numpad-toggle-btn-active" : "",
        getPillTooltip: (_state, open) =>
          open ? "Close Numpad" : "Open on-touch Numpad",
        DrawerComponent: NumpadDrawerAdapter,
      },
    },
    snippets: {
      type: "snippets",
      View: SnippetsWidget,
      drawer: {
        pillLabel: "TXT",
        title: "Snippets",
        badge: "TXT",
        size: "full-right",
        order: 20,
        defaultOnDemand: true,
        pillBaseClassName: "snippets-toggle-btn",
        getPillClassName: (_state, open) =>
          open ? "snippets-toggle-btn-active" : "",
        getPillTooltip: (_state, open) =>
          open ? "Close Snippets" : "Open Prompt Snippets",
        DrawerComponent: SnippetsDrawerAdapter,
      },
    },
    canvas: {
      type: "canvas",
      View: CanvasWidget,
    },
    superwhisper: {
      type: "superwhisper",
      View: SuperwhisperWidget,
      drawer: {
        pillLabel: "SW",
        title: "Superwhisper",
        badge: "SW",
        size: "two-row-right",
        order: 30,
        defaultOnDemand: true,
        pillBaseClassName: "sw-toggle-btn",
        getPillClassName: (state: SuperwhisperState | undefined, open: boolean) => {
          const available = Boolean(state?.available);
          const tone = superwhisperPhaseTone(
            resolveEffectivePhase(state?.phase, available),
          );
          return [
            open ? "sw-toggle-btn-active" : "",
            `sw-toggle-btn-${tone}`,
            available && state?.activeMicMuted ? "sw-toggle-btn-mic-muted" : "",
          ]
            .filter(Boolean)
            .join(" ");
        },
        getPillTooltip: (state: SuperwhisperState | undefined, open: boolean) =>
          buildSuperwhisperTopBarTooltip({
            phase: state?.phase,
            available: Boolean(state?.available),
            micMuted: Boolean(state?.activeMicMuted),
            open,
          }),
        renderPillIndicator: (state: SuperwhisperState | undefined) => {
          const tone = superwhisperPhaseTone(
            resolveEffectivePhase(state?.phase, Boolean(state?.available)),
          );
          return (
            <span
              class={`sw-toggle-dot sw-toggle-dot-${tone}`}
              aria-hidden="true"
            />
          );
        },
        DrawerComponent: SuperwhisperDrawerAdapter,
      },
    },
  };

/** Backward-compatible map of WidgetType -> View derived from WIDGET_DEFINITIONS. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const WIDGET_REGISTRY: Record<WidgetType, ComponentType<WidgetViewProps<any>>> =
  Object.fromEntries(
    Object.entries(WIDGET_DEFINITIONS).map(([type, def]) => [type, def.View]),
  );

export function PlaceholderWidget({ config }: WidgetViewProps) {
  return (
    <div class="widget-placeholder">
      <div class="widget-placeholder-id">{config.id}</div>
      <div class="widget-placeholder-note">
        Widget provider not registered yet
      </div>
    </div>
  );
}

export function resolveWidgetDefinition(
  widgetOrId: WidgetConfig | WidgetId,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): BoardWidgetDefinition<any> | undefined {
  const widgetType =
    typeof widgetOrId === "string"
      ? widgetOrId
      : resolveWidgetType(widgetOrId);
  return WIDGET_DEFINITIONS[widgetType];
}

export function isSelfHeaderedWidget(
  widgetOrId: WidgetConfig | WidgetId,
): boolean {
  return Boolean(resolveWidgetDefinition(widgetOrId)?.selfHeadered);
}

export function resolveWidgetView(
  widgetOrId: WidgetConfig | WidgetId,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ComponentType<WidgetViewProps<any>> {
  return resolveWidgetDefinition(widgetOrId)?.View ?? PlaceholderWidget;
}

export function resolveGridWidgets(config: DeckConfig): WidgetConfig[] {
  return config.widgets.filter(
    (widget) => widget.enabled !== false && widget.surface !== "drawer",
  );
}

function deriveDefaultDrawerPillLabel(widget: WidgetConfig): string {
  const raw = (widget.title ?? widget.id).trim();
  if (raw.length === 0) return "APP";
  if (raw.length <= 8) return raw.toUpperCase();
  const firstToken = raw.split(/[\s\-_/&]+/).find((part) => part.length > 0);
  if (firstToken && firstToken.length <= 8) {
    return firstToken.toUpperCase();
  }
  return raw.slice(0, 8).toUpperCase();
}

function buildFallbackDrawerSpec(
  widget: WidgetConfig,
  order: number,
): WidgetDrawerSpec {
  const title = widget.title ?? widget.id;
  const pillLabel = deriveDefaultDrawerPillLabel(widget);
  return {
    pillLabel,
    title,
    badge: pillLabel,
    size: "full-right",
    order,
    pillBaseClassName: "numpad-toggle-btn",
    getPillClassName: (_state, open) =>
      open ? "numpad-toggle-btn-active" : "",
    getPillTooltip: (_state, open) =>
      open ? `Close ${title}` : `Open ${title}`,
  };
}

export function resolveDrawerWidgets(
  config: DeckConfig,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): ResolvedDrawerEntry<any>[] {
  const configuredIds = new Set<WidgetId>();
  const configuredTypes = new Set<WidgetType>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const entries: ResolvedDrawerEntry<any>[] = [];

  for (let i = 0; i < config.widgets.length; i++) {
    const widget = config.widgets[i]!;
    const widgetType = resolveWidgetType(widget);
    configuredIds.add(widget.id);
    configuredTypes.add(widgetType);

    if (widget.enabled === false || widget.surface !== "drawer") {
      continue;
    }

    const definition = WIDGET_DEFINITIONS[widgetType];
    const drawer: WidgetDrawerSpec = definition?.drawer
      ? {
          ...definition.drawer,
          title: widget.title ?? definition.drawer.title,
        }
      : buildFallbackDrawerSpec(widget, 100 + i);

    entries.push({
      id: widget.id,
      type: widgetType,
      config: widget,
      definition,
      drawer,
    });
  }

  for (const definition of Object.values(WIDGET_DEFINITIONS)) {
    if (!definition.drawer?.defaultOnDemand) continue;
    if (
      configuredTypes.has(definition.type) ||
      configuredIds.has(definition.type)
    ) {
      continue;
    }

    entries.push({
      id: definition.type,
      type: definition.type,
      config: {
        id: definition.type,
        type: definition.type,
        title: definition.drawer.title,
        enabled: true,
        surface: "drawer",
      },
      definition,
      drawer: definition.drawer,
    });
  }

  entries.sort((a, b) => a.drawer.order - b.drawer.order);
  return entries;
}

export interface GenericWidgetDrawerProps<TState = unknown>
  extends WidgetDrawerViewProps<TState> {
  drawer: WidgetDrawerSpec<TState>;
}

export function GenericWidgetDrawer({
  open,
  compact,
  locked,
  config,
  state,
  drawer,
  sendAction,
  onClose,
}: GenericWidgetDrawerProps) {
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

  const prefix = drawer.size === "two-row-right" ? "sw" : "numpad";
  const isFullscreen = compact;
  const View = resolveWidgetView(config);
  const title = config.title ?? drawer.title ?? config.id;
  const badge = drawer.badge ?? drawer.pillLabel;

  return (
    <aside
      class={`${prefix}-drawer ${isFullscreen ? `${prefix}-drawer-fullscreen` : `${prefix}-drawer-side`} widget-drawer`}
      data-widget-id={config.id}
      data-widget-type={resolveWidgetType(config)}
      role="dialog"
      aria-label={title}
      aria-modal={isFullscreen}
    >
      <div class={`${prefix}-drawer-header`}>
        <div class={`${prefix}-drawer-title-group`}>
          <span class={`${prefix}-drawer-badge`}>{badge}</span>
          <span class={`${prefix}-drawer-title`}>{title.toUpperCase()}</span>
        </div>
        <button
          type="button"
          class={`${prefix}-drawer-close`}
          aria-label={`Close ${title}`}
          title={`Close ${title}`}
          onClick={onClose}
        >
          <BoardIcon name="close" size={18} />
        </button>
      </div>

      <div class={`${prefix}-drawer-body widget-drawer-body`}>
        <View
          config={config}
          state={state}
          locked={locked}
          sendAction={sendAction}
        />
      </div>
    </aside>
  );
}
