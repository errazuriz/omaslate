/**
 * Shared domain contract for OmaSlate (Bridge <-> Board).
 * Uses canonical vocabulary from GLOSSARY.md.
 */

export type WidgetId = string;

export type WidgetType = string;

export type WidgetSurface = "grid" | "drawer";

export const VALID_WIDGET_SURFACES: readonly WidgetSurface[] = [
  "grid",
  "drawer",
] as const;

export type FaceId = "airport" | "omarchy";

export const VALID_FACES: readonly FaceId[] = ["airport", "omarchy"] as const;

export interface GridConfig {
  columns: number;
  rows?: number;
  gap?: number;
  rowWeights?: number[];
  colWeights?: number[];
}

export interface WidgetPlacement {
  col?: number;
  row?: number;
  colSpan?: number;
  rowSpan?: number;
}

export interface WidgetConfig {
  id: WidgetId;
  type?: WidgetType;
  title?: string;
  enabled?: boolean;
  surface?: WidgetSurface;
  placement?: WidgetPlacement;
  options?: Record<string, unknown>;
}

export function resolveWidgetType(
  widget: Pick<WidgetConfig, "id" | "type">,
): WidgetType {
  return widget.type ?? widget.id;
}

export type AtomicAction =
  | { kind: "hyprctl"; args: string[] }
  | { kind: "key"; keys: string | string[] }
  | { kind: "shell"; command: string }
  | { kind: "workspace.focus"; workspace: number | string }
  | { kind: "workspace.moveActive"; workspace: number | string };

export type MacroStep = AtomicAction & {
  delay?: number;
};

export type DesktopAction =
  | AtomicAction
  | {
      kind: "macro";
      steps: MacroStep[];
      continueOnError?: boolean;
    };

export type MacropadButtonProbe =
  | {
      kind: "shell";
      command: string;
      intervalMs?: number;
    }
  | {
      kind: "file";
      path: string;
      intervalMs?: number;
    };

export interface MacropadButtonStateStyle {
  label?: string;
  badge?: string;
  icon?: string;
  color?: string;
  active?: boolean;
}

export interface MacropadButtonConfig {
  id: string;
  label: string;
  badge?: string;
  icon?: string;
  color?: string;
  colSpan?: number;
  rowSpan?: number;
  action: DesktopAction;
  probe?: MacropadButtonProbe;
  states?: Record<string, MacropadButtonStateStyle>;
}

export interface MacropadConfig {
  columns?: number;
  buttons: MacropadButtonConfig[];
}

export interface DeckConfig {
  face: FaceId;
  grid: GridConfig;
  widgets: WidgetConfig[];
  macropad?: MacropadConfig;
}

export interface ConfigError {
  message: string;
  path?: string;
  details?: string[];
  timestamp: string;
}

export interface ThemeTokens {
  bg: string;
  surface: string;
  fg: string;
  muted: string;
  accent: string;
  border: string;
}

export interface OmarchyThemeState {
  name: string;
  tokens: ThemeTokens;
  ansi?: Record<string, string>;
  isFallback: boolean;
}

export const DEFAULT_DARK_THEME: OmarchyThemeState = {
  name: "default-dark",
  tokens: {
    bg: "#111214",
    surface: "#1a1c20",
    fg: "#f1f3f5",
    muted: "#949ba4",
    accent: "#f59e0b",
    border: "#2c3038",
  },
  isFallback: true,
};

export interface WorkspaceInfo {
  id: number;
  name: string;
  windows: number;
  active: boolean;
}

export interface ActiveWindowInfo {
  title: string;
  class: string;
  address?: string;
}

export interface HyprlandState {
  available: boolean;
  workspaces: WorkspaceInfo[];
  activeWorkspaceId: number | null;
  activeWindow: ActiveWindowInfo | null;
}

export const DEFAULT_HYPRLAND_STATE: HyprlandState = {
  available: false,
  workspaces: [],
  activeWorkspaceId: null,
  activeWindow: null,
};

export interface SystemClockState {
  timestamp: string;
  cpuPercent: number | null;
  memPercent: number | null;
  memUsedMb: number | null;
  memTotalMb: number | null;
}

export interface MacropadButtonView {
  id: string;
  label: string;
  badge?: string;
  icon?: string;
  color?: string;
  active?: boolean;
  colSpan?: number;
  rowSpan?: number;
}

export interface MacropadState {
  columns: number;
  buttons: MacropadButtonView[];
}

export interface NumpadState {
  available: boolean;
}

export interface SnippetItem {
  id: string;
  label: string;
  text: string;
  category?: string;
  autoEnter?: boolean;
}

export interface SnippetsConfig {
  snippets: SnippetItem[];
}

export interface SnippetsState {
  available: boolean;
  snippets: SnippetItem[];
  categories: string[];
  configError: ConfigError | null;
}

export type MediaPlaybackStatus = "Playing" | "Paused" | "Stopped" | "Idle";

export interface MediaNowPlayingState {
  available: boolean;
  status: MediaPlaybackStatus;
  title: string;
  artist: string;
  album?: string;
  player?: string;
  players?: string[];
  artUrl: string | null;
  trackId?: string | null;
  positionUs?: number | null;
  lengthUs?: number | null;
  rate?: number;
  sampledAtMs?: number | null;
}

export interface AudioOutputState {
  available: boolean;
  volumePercent: number;
  muted: boolean;
}

export interface MicInputState {
  available: boolean;
  muted: boolean;
  deviceName?: string;
}

export interface MediaAudioState {
  media: MediaNowPlayingState;
  audio: AudioOutputState;
  mic: MicInputState;
}

export type T3ThreadPhase =
  | "perm"
  | "input"
  | "failed"
  | "limited"
  | "working"
  | "starting"
  | "waiting"
  | "done";

export interface T3ThreadPrView {
  number: number;
  state: string;
  checks?: string;
}

export interface T3ThreadView {
  id: string;
  title: string;
  project: string;
  projectColor: string;
  phase: T3ThreadPhase;
  summary: string;
  since: string | null;
  ended: string | null;
  canResume: boolean;
  resetAt?: string | null;
  pr?: T3ThreadPrView | null;
  issue?: string | null;
}

export interface T3LiveState {
  available: boolean;
  environmentId: string | null;
  threads: T3ThreadView[];
  webBaseUrl: string | null;
  error?: string | null;
}

export type SuperwhisperPhase =
  | "idle"
  | "recording"
  | "working"
  | "complete"
  | "init"
  | "unavailable";

export interface SuperwhisperAudioDevice {
  name: string;
  label: string;
  selected: boolean;
  mute: boolean;
  volume?: string;
}

export interface SuperwhisperCloudUsage {
  usedWords: number;
  wordLimit: number;
  resetsAt: string | null;
}

export interface SuperwhisperState {
  available: boolean;
  phase: SuperwhisperPhase;
  ready: boolean;
  recordingSeconds: number | null;
  model?: string;
  backend?: string;
  activeDeviceName?: string;
  activeDeviceLabel?: string;
  activeMicMuted: boolean;
  devices: SuperwhisperAudioDevice[];
  cloudUsage: SuperwhisperCloudUsage | null;
  error?: string | null;
}

export type CanvasFormat = "mermaid" | "d2" | "svg";

export interface CanvasChoice {
  id: string;
  label: string;
  value?: string;
}

export interface CanvasFeedback {
  choiceId: string;
  label: string;
  text: string;
  autoEnter: boolean;
  sentAt: string;
}

export interface CanvasCue {
  seq: number;
  boardId: string;
  pageId: string;
  ids?: string[];
  caption?: string;
  highlight?: boolean;
  zoom?: "fit" | "ids";
  choices?: CanvasChoice[];
  durationMs: number;
  issuedAt: string;
}

export interface CanvasBoardSummary {
  id: string;
  title: string;
  pageCount: number;
  activePageId: string;
  rev: number;
  updatedAt: string;
}

export interface CanvasPageSummary {
  id: string;
  title?: string;
  format: CanvasFormat;
  rev: number;
  updatedAt: string;
}

export interface CanvasPageView {
  id: string;
  title?: string;
  format: CanvasFormat;
  width: number;
  height: number;
  rev: number;
  updatedAt: string;
  /** Inline sanitized SVG when <= 32 KB; omitted for larger SVGs (fetch svgUrl). */
  inlineSvg?: string;
  /** Read-only Bridge SVG endpoint: /api/canvas/<boardId>/<pageId>.svg?rev=<rev> */
  svgUrl: string;
  choices?: CanvasChoice[];
  lastFeedback?: CanvasFeedback | null;
}

export interface CanvasState {
  available: boolean;
  boards: CanvasBoardSummary[];
  activeBoardId: string | null;
  activePageId: string | null;
  activeBoardPages: CanvasPageSummary[];
  activePage: CanvasPageView | null;
  /** Monotonic counter incremented only when an agent explicitly requests focus. */
  focusSeq: number;
  /** Monotonic counter incremented on any content change (drives TopBar unread indicator). */
  contentSeq: number;
  cue: CanvasCue | null;
  d2Available: boolean;
}

export interface BoardState {
  config: DeckConfig;
  configError: ConfigError | null;
  locked: boolean;
  theme: OmarchyThemeState;
  hyprland: HyprlandState;
  widgets: Record<WidgetId, unknown>;
  serverTime: string;
  buildId?: string;
}

export type BoardStatePatch = Partial<Omit<BoardState, "widgets">> & {
  widgets?: Record<WidgetId, unknown>;
  removedWidgets?: WidgetId[];
};

export interface ActionTiming {
  bridgeMs: number;
  lockMs?: number;
  execMs?: number;
}

export interface ActionResult {
  ok: boolean;
  message?: string;
  code?:
    | "ok"
    | "locked"
    | "not_found"
    | "invalid_action"
    | "mic_muted"
    | "focus_lost"
    | "command_failed"
    | "error";
  data?: unknown;
  timing?: ActionTiming;
}

export type WidgetOptionValidator = (
  options: Record<string, unknown>,
  path: string,
) => string[];

export interface WidgetProvider<TState = unknown> {
  /** Instance identifier for this widget (matches WidgetConfig.id). */
  readonly id: WidgetId;
  /**
   * When true, BridgeServer keeps this registered provider started, includes
   * its live state in BoardState.widgets[id], streams its updates, and allows
   * action execution even when omitted from DeckConfig.widgets (e.g., on-touch
   * drawers like `numpad` and `snippets`).
   */
  readonly onDemand?: boolean;
  start(emit: (state: TState) => void, config: WidgetConfig): void;
  stop(): void;
  setActive?(active: boolean): void;
  snapshot(): TState;
  execute(action: string, payload?: unknown): Promise<ActionResult>;
}

export interface WidgetProviderFactory<TState = unknown> {
  readonly type: WidgetType;
  readonly onDemand?: boolean;
  readonly validateOptions?: WidgetOptionValidator;
  readonly sanitizeOptions?: (
    options: Record<string, unknown> | undefined,
  ) => Record<string, unknown> | undefined;
  create(instanceId: WidgetId): WidgetProvider<TState>;
}

export type ServerMessage =
  | { type: "snapshot"; state: BoardState }
  | { type: "patch"; patch: BoardStatePatch }
  | { type: "error"; error: ConfigError | { message: string; code?: string } }
  | {
      type: "action_ack";
      requestId?: string;
      target: string;
      action: string;
      result: ActionResult;
    }
  | {
      type: "pong";
      clientTime: number;
      serverTime: number;
    };

export type ClientMessage =
  | {
      type: "action";
      requestId?: string;
      target: string;
      action: string;
      payload?: unknown;
    }
  | {
      type: "ping";
      clientTime: number;
    };
