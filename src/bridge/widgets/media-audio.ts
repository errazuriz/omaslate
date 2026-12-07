import type {
  ActionResult,
  MediaAudioState,
  MediaPlaybackStatus,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import {
  ActionExecutor,
  createBunCommandRunner,
  type CommandResult,
  type RunCommand,
} from "../action-executor.ts";
import { redactHomePath } from "../path-redact.ts";

export interface MprisWatcherHandle {
  stop(): void;
}

export type MprisWatcherStarter = (
  onSignal: () => void,
  onExit: () => void,
) => MprisWatcherHandle | null;

export interface MediaAudioProviderOptions {
  runCommand?: RunCommand;
  actionExecutor?: Pick<ActionExecutor, "guardLocked">;
  pollIntervalMs?: number;
  startMprisWatcher?: MprisWatcherStarter | null;
  mprisDebounceMs?: number;
  mediaActionFallbackMs?: number;
  mediaSafetyPollIntervalMs?: number;
  now?: () => number;
  setIntervalFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  setTimeoutFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 3500;
const MIN_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 60_000;
const DEFAULT_MPRIS_DEBOUNCE_MS = 90;
const DEFAULT_MEDIA_ACTION_FALLBACK_MS = 250;
const DEFAULT_MEDIA_SAFETY_POLL_INTERVAL_MS = 15_000;
const SOURCE_INSPECT_CACHE_TTL_MS = 30_000;
const MAX_WATCHER_BUFFER_BYTES = 256 * 1024;
const WATCHER_RECONNECT_BASE_MS = 2_000;
const WATCHER_RECONNECT_MAX_MS = 30_000;

const PLAYERCTL_FORMAT =
  "{{status}}\t{{title}}\t{{artist}}\t{{album}}\t{{playerName}}\t{{mpris:artUrl}}\t{{mpris:trackid}}\t{{position}}\t{{mpris:length}}";
const PLAYERCTL_LIST_CMD = ["playerctl", "-l"];
const WPCTL_GET_SINK_CMD = ["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"];
const WPCTL_GET_SOURCE_CMD = ["wpctl", "get-volume", "@DEFAULT_AUDIO_SOURCE@"];
const WPCTL_INSPECT_SOURCE_CMD = [
  "wpctl",
  "inspect",
  "@DEFAULT_AUDIO_SOURCE@",
];

const DBUS_MONITOR_MPRIS_CMD = [
  "dbus-monitor",
  "--session",
  "type='signal',interface='org.freedesktop.DBus.Properties',member='PropertiesChanged',path='/org/mpris/MediaPlayer2'",
  "type='signal',interface='org.mpris.MediaPlayer2.Player',member='Seeked',path='/org/mpris/MediaPlayer2'",
  "type='signal',interface='org.freedesktop.DBus',member='NameOwnerChanged',arg0namespace='org.mpris.MediaPlayer2'",
];

const MPRIS_DBUS_SIGNAL_LINE_RE =
  /^signal\s+.*\bmember=(PropertiesChanged|Seeked|NameOwnerChanged)(?:\s|$)/;
const SAFE_PLAYER_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const NON_NEGATIVE_INT_RE = /^\d+$/;

const IDLE_MEDIA_STATE: MediaAudioState["media"] = {
  available: false,
  status: "Idle",
  title: "",
  artist: "",
  artUrl: null,
};

const UNAVAILABLE_AUDIO_STATE: MediaAudioState["audio"] = {
  available: false,
  volumePercent: 0,
  muted: false,
};

const UNAVAILABLE_MIC_STATE: MediaAudioState["mic"] = {
  available: false,
  muted: false,
};

function createInitialState(): MediaAudioState {
  return {
    media: { ...IDLE_MEDIA_STATE },
    audio: { ...UNAVAILABLE_AUDIO_STATE },
    mic: { ...UNAVAILABLE_MIC_STATE },
  };
}

/**
 * Parses `wpctl get-volume` output such as:
 * - "Volume: 0.45"
 * - "Volume: 0.45 [MUTED]"
 * - "Volume: 1.00"
 * Clamps integer volume percentage to [0, 150].
 */
export function parseWpctlVolumeOutput(
  stdout: string,
): { volumePercent: number; muted: boolean } | null {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;

  const match = /^Volume:\s*(\d+(?:\.\d+)?)(?:\s+(\[MUTED\]))?$/i.exec(
    firstLine,
  );
  if (!match) return null;

  const raw = Number.parseFloat(match[1]!);
  if (!Number.isFinite(raw) || raw < 0) return null;

  const volumePercent = Math.max(0, Math.min(150, Math.round(raw * 100)));
  const muted = Boolean(match[2]);
  return { volumePercent, muted };
}

const WPCTL_PROP_LINE_RE = /^\s*(?:\*\s+)?([a-zA-Z0-9._-]+)\s*=\s*(.+?)\s*$/;
const ALSA_PROFILE_SUFFIX_RE =
  /(?:^|\s+)(?:(?:Analog|Digital)\s+(?:Stereo|Mono)(?:\s*\([^)]*\))?|Mono)\s*$/i;

function unquoteWpctlValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').trim();
  }
  return trimmed;
}

/**
 * Parses `wpctl inspect @DEFAULT_AUDIO_SOURCE@` output to extract a clean,
 * human-readable microphone device name (`node.description`, falling back to
 * `node.nick` then `alsa.card_name`) with verbose ALSA profile suffixes trimmed.
 */
export function parseWpctlSourceName(stdout: string): string | undefined {
  if (!stdout) return undefined;

  const props = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = WPCTL_PROP_LINE_RE.exec(line);
    if (!match) continue;
    const key = match[1]!;
    const value = unquoteWpctlValue(match[2]!);
    if (value.length > 0 && !props.has(key)) {
      props.set(key, value);
    }
  }

  const rawName =
    props.get("node.description") ??
    props.get("node.nick") ??
    props.get("alsa.card_name");
  if (!rawName) return undefined;

  const cleaned = rawName.replace(ALSA_PROFILE_SUFFIX_RE, "").trim();
  return cleaned.length > 0 ? cleaned : rawName;
}

function normalizePlaybackStatus(raw: string): MediaPlaybackStatus {
  switch (raw.trim().toLowerCase()) {
    case "playing":
      return "Playing";
    case "paused":
      return "Paused";
    case "stopped":
      return "Stopped";
    default:
      return "Idle";
  }
}

/**
 * Sanitizes an MPRIS `mpris:artUrl` string so only valid `https://` URLs
 * without embedded credentials are forwarded to Surfaces.
 * Also rewrites Spotify Linux's legacy `https://open.spotify.com/image/<rest>`
 * URLs to `https://i.scdn.co/image/<rest>`.
 */
export function sanitizeArtUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (
      url.hostname.toLowerCase() === "open.spotify.com" &&
      !url.port &&
      url.pathname.startsWith("/image/") &&
      url.pathname.length > "/image/".length
    ) {
      url.hostname = "i.scdn.co";
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Parses `playerctl -l` output into deduplicated, CLI-safe MPRIS player names.
 */
export function parsePlayerctlList(stdout: string): string[] {
  if (!stdout) return [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("-") ||
      !SAFE_PLAYER_NAME_RE.test(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
  }
  return Array.from(seen);
}

/**
 * Returns true only for real MPRIS D-Bus signal header lines emitted by
 * `dbus-monitor --session` (filtering out startup `NameAcquired`/`NameLost`,
 * banners, and indented payload lines).
 */
export function isMprisDbusSignalLine(line: string): boolean {
  return MPRIS_DBUS_SIGNAL_LINE_RE.test(line);
}

function parseMicroseconds(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!NON_NEGATIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Parses tab-delimited 9-field `playerctl metadata --format` output:
 * `{{status}}\t{{title}}\t{{artist}}\t{{album}}\t{{playerName}}\t{{mpris:artUrl}}\t{{mpris:trackid}}\t{{position}}\t{{mpris:length}}`
 * Also handles 4-6 field fixtures cleanly and degrades to idle when no player is active.
 */
export function parsePlayerctlMetadata(
  stdout: string,
  sampledAtMs?: number,
): MediaAudioState["media"] {
  const rawLine = stdout
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0);
  if (!rawLine) {
    return { ...IDLE_MEDIA_STATE };
  }

  const [
    rawStatus = "",
    rawTitle = "",
    rawArtist = "",
    rawAlbum = "",
    rawPlayer = "",
    rawArtUrl = "",
    rawTrackId = "",
    rawPositionUs = "",
    rawLengthUs = "",
  ] = rawLine.split("\t");

  const status = normalizePlaybackStatus(rawStatus);
  const title = rawTitle.trim();
  const artist = rawArtist.trim();
  const album = rawAlbum.trim();
  const player = rawPlayer.trim();
  const artUrl = sanitizeArtUrl(rawArtUrl);
  const trimmedTrackId = rawTrackId.trim();
  const trackId = trimmedTrackId.length > 0 ? trimmedTrackId : null;
  const positionUs = parseMicroseconds(rawPositionUs);
  const lengthUs = parseMicroseconds(rawLengthUs);

  if (status === "Idle" && title.length === 0 && artist.length === 0) {
    return { ...IDLE_MEDIA_STATE };
  }

  return {
    available: true,
    status,
    title,
    artist,
    ...(album.length > 0 ? { album } : {}),
    ...(player.length > 0 ? { player } : {}),
    artUrl,
    trackId,
    positionUs,
    lengthUs,
    rate: 1,
    sampledAtMs:
      positionUs !== null &&
      typeof sampledAtMs === "number" &&
      Number.isFinite(sampledAtMs)
        ? sampledAtMs
        : null,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatCommandError(cmd: string[], res: CommandResult): string {
  const detail = res.stderr.trim() || res.stdout.trim();
  if (detail.length > 0) {
    return redactHomePath(
      `${cmd[0] ?? "command"} failed (exit ${res.exitCode}): ${detail}`,
    );
  }
  return `${cmd[0] ?? "command"} failed with exit code ${res.exitCode}`;
}

function clampPollInterval(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(
      MIN_POLL_INTERVAL_MS,
      Math.min(MAX_POLL_INTERVAL_MS, Math.round(value)),
    );
  }
  return fallback;
}

function clampNonNegativeMs(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  return fallback;
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  const aLen = a?.length ?? 0;
  const bLen = b?.length ?? 0;
  if (aLen !== bLen) return false;
  for (let i = 0; i < aLen; i++) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

function sameMediaAudioState(a: MediaAudioState, b: MediaAudioState): boolean {
  return (
    a.media.available === b.media.available &&
    a.media.status === b.media.status &&
    a.media.title === b.media.title &&
    a.media.artist === b.media.artist &&
    a.media.album === b.media.album &&
    a.media.player === b.media.player &&
    sameStringArray(a.media.players, b.media.players) &&
    a.media.artUrl === b.media.artUrl &&
    a.media.trackId === b.media.trackId &&
    a.media.positionUs === b.media.positionUs &&
    a.media.lengthUs === b.media.lengthUs &&
    a.media.rate === b.media.rate &&
    a.audio.available === b.audio.available &&
    a.audio.volumePercent === b.audio.volumePercent &&
    a.audio.muted === b.audio.muted &&
    a.mic.available === b.mic.available &&
    a.mic.muted === b.mic.muted &&
    a.mic.deviceName === b.mic.deviceName
  );
}

function buildPlayerctlCmd(
  targetPlayer: string | null,
  ...args: string[]
): string[] {
  return targetPlayer
    ? ["playerctl", "-p", targetPlayer, ...args]
    : ["playerctl", ...args];
}

/**
 * Spawns a single lightweight `dbus-monitor --session` process subscribed only
 * to MPRIS property changes, seeks, and player bus ownership changes.
 */
export function createBunMprisDbusWatcher(
  onSignal: () => void,
  onExit: () => void,
): MprisWatcherHandle | null {
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let stopped = false;

  try {
    proc = Bun.spawn(DBUS_MONITOR_MPRIS_CMD, {
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return null;
  }

  const stdout = proc.stdout;
  if (stdout && typeof stdout !== "number") {
    void (async () => {
      const reader = stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!stopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > MAX_WATCHER_BUFFER_BYTES) {
            buffer = buffer.slice(-MAX_WATCHER_BUFFER_BYTES);
            const firstNl = buffer.indexOf("\n");
            buffer = firstNl >= 0 ? buffer.slice(firstNl + 1) : "";
          }
          let nl = buffer.indexOf("\n");
          while (nl >= 0) {
            const line = buffer.slice(0, nl).replace(/\r$/, "");
            buffer = buffer.slice(nl + 1);
            if (!stopped && isMprisDbusSignalLine(line)) {
              onSignal();
            }
            nl = buffer.indexOf("\n");
          }
        }
      } catch {
        // Ignore stream cancellation errors on teardown
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
    })();
  }

  void proc.exited
    .catch(() => {})
    .finally(() => {
      if (!stopped) {
        onExit();
      }
    });

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        proc?.kill();
      } catch {
        // ignore
      }
    },
  };
}

export class MediaAudioProvider implements WidgetProvider<MediaAudioState> {
  public readonly id = "media-audio";

  private readonly runCommand: RunCommand;
  private readonly actionExecutor: Pick<ActionExecutor, "guardLocked">;
  private readonly defaultPollIntervalMs: number;
  private readonly startMprisWatcher: MprisWatcherStarter | null;
  private readonly mprisDebounceMs: number;
  private readonly mediaActionFallbackMs: number;
  private readonly mediaSafetyPollIntervalMs: number;
  private readonly now: () => number;
  private readonly setIntervalFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  private readonly clearIntervalFn: (
    id: ReturnType<typeof setInterval>,
  ) => void;
  private readonly setTimeoutFn: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void;

  private state: MediaAudioState = createInitialState();
  private emitFn: ((state: MediaAudioState) => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private generation = 0;
  private started = false;
  private active = true;
  private activeIntervalMs: number;

  // Domain 1 — MPRIS state (strictly isolated from PipeWire)
  private selectedPlayer: string | null = null;
  private mediaSeq = 0;
  private mediaInflight: Promise<void> | null = null;
  private lastMediaRefreshAtMs: number | null = null;
  private watcherHandle: MprisWatcherHandle | null = null;
  private watcherReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watcherReconnectDelayMs = WATCHER_RECONNECT_BASE_MS;
  private mprisDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaActionFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private mediaActionFallbackSeq = 0;

  // Domain 2 — PipeWire Audio/Mic state (strictly isolated from MPRIS)
  private audioSeq = 0;
  private audioInflight: Promise<void> | null = null;
  private audioActionQueue: Promise<void> = Promise.resolve();
  private audioActionSeq = 0;
  private latestSetVolumeSeq = 0;
  private audioReconcilePending = false;
  private postActionAudioRefreshRunning = false;
  private postActionAudioRefreshQueued = false;
  private postActionAudioForceInspect = false;
  private cachedSourceName: string | undefined = undefined;
  private sourceInspectAtMs: number | null = null;
  private lastSourceAvailable: boolean | null = null;

  constructor(options: MediaAudioProviderOptions = {}) {
    this.runCommand =
      options.runCommand ??
      createBunCommandRunner({
        timeoutMs: 3000,
        killOnTimeout: true,
      });
    this.actionExecutor =
      options.actionExecutor ??
      new ActionExecutor({ runCommand: this.runCommand });
    this.defaultPollIntervalMs = clampPollInterval(
      options.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
    );
    this.startMprisWatcher =
      options.startMprisWatcher !== undefined
        ? options.startMprisWatcher
        : options.runCommand === undefined
          ? createBunMprisDbusWatcher
          : null;
    this.mprisDebounceMs = clampNonNegativeMs(
      options.mprisDebounceMs,
      DEFAULT_MPRIS_DEBOUNCE_MS,
    );
    this.mediaActionFallbackMs = clampNonNegativeMs(
      options.mediaActionFallbackMs,
      DEFAULT_MEDIA_ACTION_FALLBACK_MS,
    );
    this.mediaSafetyPollIntervalMs = clampNonNegativeMs(
      options.mediaSafetyPollIntervalMs,
      DEFAULT_MEDIA_SAFETY_POLL_INTERVAL_MS,
    );
    this.activeIntervalMs = this.defaultPollIntervalMs;
    this.now = options.now ?? (() => Date.now());
    this.setIntervalFn =
      options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((id) => clearInterval(id));
    this.setTimeoutFn =
      options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn =
      options.clearTimeoutFn ?? ((id) => clearTimeout(id));
  }

  public start(
    emit: (state: MediaAudioState) => void,
    config: WidgetConfig,
  ): void {
    this.stop();
    this.emitFn = emit;
    this.started = true;
    this.active = true;

    const configuredInterval =
      config.options?.pollIntervalMs ?? config.options?.intervalMs;
    this.activeIntervalMs = clampPollInterval(
      configuredInterval,
      this.defaultPollIntervalMs,
    );

    this.watcherReconnectDelayMs = WATCHER_RECONNECT_BASE_MS;
    this.attachMprisWatcher();
    void this.refreshMedia();
    void this.refreshAudio(true);

    this.timer = this.setIntervalFn(() => {
      this.onIntervalTick();
    }, this.activeIntervalMs);
  }

  public stop(): void {
    this.generation += 1;
    this.mediaSeq += 1;
    this.audioSeq += 1;
    this.started = false;
    this.active = false;
    this.postActionAudioRefreshRunning = false;
    this.postActionAudioRefreshQueued = false;
    this.postActionAudioForceInspect = false;
    this.detachMprisWatcher();
    this.clearMprisDebounce();
    this.clearMediaActionFallback();
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    this.emitFn = null;
  }

  public setActive(active: boolean): void {
    if (!this.started || this.active === active) return;
    this.active = active;

    if (!active) {
      this.generation += 1;
      this.mediaSeq += 1;
      this.audioSeq += 1;
      this.postActionAudioRefreshRunning = false;
      this.postActionAudioRefreshQueued = false;
      this.postActionAudioForceInspect = false;
      this.detachMprisWatcher();
      this.clearMprisDebounce();
      this.clearMediaActionFallback();
      if (this.timer) {
        this.clearIntervalFn(this.timer);
        this.timer = null;
      }
      return;
    }

    this.watcherReconnectDelayMs = WATCHER_RECONNECT_BASE_MS;
    this.attachMprisWatcher();
    this.timer = this.setIntervalFn(() => {
      this.onIntervalTick();
    }, this.activeIntervalMs);
    void this.refreshMedia();
    void this.refreshAudio(false);
  }

  public snapshot(): MediaAudioState {
    return structuredClone(this.state);
  }

  private onIntervalTick(): void {
    if (!this.started || !this.active) return;

    if (!this.audioInflight && !this.postActionAudioRefreshRunning) {
      void this.refreshAudio(false);
    }

    const shouldRefreshMedia =
      !this.mediaInflight &&
      (!this.watcherHandle ||
        this.lastMediaRefreshAtMs === null ||
        this.now() - this.lastMediaRefreshAtMs >=
          this.mediaSafetyPollIntervalMs);
    if (shouldRefreshMedia) {
      void this.refreshMedia();
    }
  }

  private attachMprisWatcher(): void {
    if (!this.startMprisWatcher || !this.started || !this.active) return;
    if (this.watcherHandle) return;
    if (this.watcherReconnectTimer) {
      this.clearTimeoutFn(this.watcherReconnectTimer);
      this.watcherReconnectTimer = null;
    }

    const gen = this.generation;
    const handle = this.startMprisWatcher(
      () => {
        if (!this.started || !this.active || gen !== this.generation) return;
        this.watcherReconnectDelayMs = WATCHER_RECONNECT_BASE_MS;
        this.scheduleMprisDebouncedRefresh();
      },
      () => {
        if (this.watcherHandle === handle) {
          this.watcherHandle = null;
        }
        if (!this.started || !this.active || gen !== this.generation) return;
        const delay = this.watcherReconnectDelayMs;
        this.watcherReconnectDelayMs = Math.min(
          WATCHER_RECONNECT_MAX_MS,
          this.watcherReconnectDelayMs * 2,
        );
        this.watcherReconnectTimer = this.setTimeoutFn(() => {
          this.watcherReconnectTimer = null;
          if (this.started && this.active && gen === this.generation) {
            this.attachMprisWatcher();
          }
        }, delay);
      },
    );

    if (handle) {
      this.watcherHandle = handle;
    }
  }

  private detachMprisWatcher(): void {
    if (this.watcherReconnectTimer) {
      this.clearTimeoutFn(this.watcherReconnectTimer);
      this.watcherReconnectTimer = null;
    }
    if (this.watcherHandle) {
      const handle = this.watcherHandle;
      this.watcherHandle = null;
      try {
        handle.stop();
      } catch {
        // ignore
      }
    }
  }

  private scheduleMprisDebouncedRefresh(): void {
    this.clearMprisDebounce();
    if (!this.started || !this.active) return;
    const gen = this.generation;
    this.mprisDebounceTimer = this.setTimeoutFn(() => {
      this.mprisDebounceTimer = null;
      if (this.started && this.active && gen === this.generation) {
        void this.refreshMedia();
      }
    }, this.mprisDebounceMs);
  }

  private clearMprisDebounce(): void {
    if (this.mprisDebounceTimer) {
      this.clearTimeoutFn(this.mprisDebounceTimer);
      this.mprisDebounceTimer = null;
    }
  }

  private scheduleMediaActionFallback(): void {
    this.clearMediaActionFallback();
    if (!this.active) return;
    const gen = this.generation;
    this.mediaActionFallbackSeq += 1;
    this.mediaActionFallbackTimer = this.setTimeoutFn(() => {
      this.mediaActionFallbackTimer = null;
      if (this.active && gen === this.generation) {
        void this.refreshMedia();
      }
    }, this.mediaActionFallbackMs);
  }

  private clearMediaActionFallback(): void {
    if (this.mediaActionFallbackTimer) {
      this.clearTimeoutFn(this.mediaActionFallbackTimer);
      this.mediaActionFallbackTimer = null;
    }
  }

  private getTargetPlayer(): string | null {
    if (this.selectedPlayer) return this.selectedPlayer;
    const players = this.state.media.players;
    if (players && players.length > 0) return players[0]!;
    return null;
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    const locked = await this.actionExecutor.guardLocked();
    if (locked) return locked;

    if (action === "switchPlayer") {
      return this.executeSwitchPlayer(payload);
    }

    if (
      action === "playPause" ||
      action === "next" ||
      action === "previous" ||
      action === "seek" ||
      action === "setPosition"
    ) {
      return this.executeMediaTransportAction(action, payload);
    }

    if (
      action === "toggleMute" ||
      action === "toggleMicMute" ||
      action === "setVolume" ||
      action === "adjustVolume"
    ) {
      return this.executeAudioAction(action, payload);
    }

    return {
      ok: false,
      code: "invalid_action",
      message: `media-audio does not support action "${action}"`,
    };
  }

  private async executeSwitchPlayer(payload?: unknown): Promise<ActionResult> {
    const players = this.state.media.players ?? [];

    let requestedPlayer: string | undefined;
    if (payload === undefined || payload === null) {
      requestedPlayer = undefined;
    } else if (typeof payload === "string") {
      requestedPlayer = payload;
    } else if (isPlainObject(payload)) {
      if (payload.player === undefined) {
        requestedPlayer = undefined;
      } else if (typeof payload.player === "string") {
        requestedPlayer = payload.player;
      } else {
        return {
          ok: false,
          code: "invalid_action",
          message: 'media-audio "switchPlayer" requires a string player name',
        };
      }
    } else {
      return {
        ok: false,
        code: "invalid_action",
        message: 'media-audio "switchPlayer" payload must be an object or omitted',
      };
    }

    if (requestedPlayer !== undefined) {
      if (!players.includes(requestedPlayer)) {
        return {
          ok: false,
          code: "not_found",
          message: `media-audio player "${requestedPlayer}" is not available`,
        };
      }
      this.selectedPlayer = requestedPlayer;
    } else {
      if (players.length === 0) {
        return {
          ok: false,
          code: "not_found",
          message: "No active media players available to switch",
        };
      }
      const currentIdx = this.selectedPlayer
        ? players.indexOf(this.selectedPlayer)
        : this.state.media.player
          ? players.indexOf(this.state.media.player)
          : -1;
      const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % players.length : 0;
      this.selectedPlayer = players[nextIdx]!;
    }

    this.clearMprisDebounce();
    this.clearMediaActionFallback();
    if (!this.active) {
      return {
        ok: false,
        code: "error",
        message: "media-audio provider is inactive",
      };
    }
    await this.refreshMedia();
    while (this.active && this.mediaInflight) {
      await this.mediaInflight;
    }
    if (!this.active) {
      return {
        ok: false,
        code: "error",
        message: "media-audio provider became inactive during switchPlayer",
      };
    }
    return {
      ok: true,
      code: "ok",
      data: this.snapshot(),
    };
  }

  private async executeMediaTransportAction(
    action: "playPause" | "next" | "previous" | "seek" | "setPosition",
    payload?: unknown,
  ): Promise<ActionResult> {
    const targetPlayer = this.getTargetPlayer();
    let cmd: string[];

    switch (action) {
      case "playPause":
        cmd = buildPlayerctlCmd(targetPlayer, "play-pause");
        break;
      case "next":
        cmd = buildPlayerctlCmd(targetPlayer, "next");
        break;
      case "previous":
        cmd = buildPlayerctlCmd(targetPlayer, "previous");
        break;
      case "seek": {
        const raw = isPlainObject(payload) ? payload.deltaSeconds : payload;
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw === 0) {
          return {
            ok: false,
            code: "invalid_action",
            message:
              'media-audio "seek" requires a non-zero finite numeric deltaSeconds',
          };
        }
        const clamped = Math.max(-60, Math.min(60, raw));
        const abs = Math.abs(clamped);
        const posArg = clamped > 0 ? `${abs}+` : `${abs}-`;
        cmd = buildPlayerctlCmd(targetPlayer, "position", posArg);
        break;
      }
      case "setPosition": {
        const raw = isPlainObject(payload) ? payload.positionSeconds : payload;
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
          return {
            ok: false,
            code: "invalid_action",
            message:
              'media-audio "setPosition" requires a non-negative finite numeric positionSeconds',
          };
        }
        const lengthUs = this.state.media.lengthUs;
        const maxSeconds =
          typeof lengthUs === "number" &&
          Number.isFinite(lengthUs) &&
          lengthUs > 0
            ? lengthUs / 1_000_000
            : 86_400;
        const clamped = Math.max(0, Math.min(maxSeconds, raw));
        const rounded = Math.round(clamped * 100) / 100;
        cmd = buildPlayerctlCmd(targetPlayer, "position", String(rounded));
        break;
      }
    }

    let res: CommandResult;
    try {
      res = await this.runCommand(cmd);
    } catch (err) {
      return {
        ok: false,
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (res.exitCode !== 0) {
      return {
        ok: false,
        code: "error",
        message: formatCommandError(cmd, res),
        data: { exitCode: res.exitCode },
      };
    }

    // Bridge is the single source of truth for MPRIS state: never mutate
    // media.status optimistically or run a stale t=0 poll. Instead schedule
    // one short fallback refresh (cancelled automatically if dbus-monitor fires).
    this.scheduleMediaActionFallback();
    return {
      ok: true,
      code: "ok",
      data: this.snapshot(),
    };
  }

  private async executeAudioAction(
    action: "toggleMute" | "toggleMicMute" | "setVolume" | "adjustVolume",
    payload?: unknown,
  ): Promise<ActionResult> {
    const resolved = this.buildAudioActionCommand(action, payload);
    if ("error" in resolved) {
      return resolved.error;
    }

    const actionSeq = ++this.audioActionSeq;
    if (action === "setVolume") {
      this.latestSetVolumeSeq = actionSeq;
    }

    const runTask = async (): Promise<ActionResult> => {
      // Coalesce queued setVolume commands when a newer setVolume is already waiting.
      if (action === "setVolume" && actionSeq < this.latestSetVolumeSeq) {
        return {
          ok: true,
          code: "ok",
          data: this.snapshot(),
        };
      }

      let res: CommandResult;
      try {
        res = await this.runCommand(resolved.cmd);
      } catch (err) {
        if (this.audioReconcilePending) {
          this.audioReconcilePending = false;
          this.schedulePostActionAudioRefresh(false);
        }
        return {
          ok: false,
          code: "error",
          message: err instanceof Error ? err.message : String(err),
        };
      }

      if (res.exitCode !== 0) {
        if (this.audioReconcilePending) {
          this.audioReconcilePending = false;
          this.schedulePostActionAudioRefresh(false);
        }
        return {
          ok: false,
          code: "error",
          message: formatCommandError(resolved.cmd, res),
          data: { exitCode: res.exitCode },
        };
      }

      // If a newer setVolume arrived while this wpctl call was running, skip
      // stale optimistic state & refresh invalidation, and reconcile if the newer call fails.
      if (action === "setVolume" && actionSeq < this.latestSetVolumeSeq) {
        this.audioReconcilePending = true;
        return {
          ok: true,
          code: "ok",
          data: this.snapshot(),
        };
      }

      // Invalidate any in-flight PipeWire refresh so stale audio reads cannot
      // overwrite our deterministic update (never touching mediaSeq / MPRIS).
      this.audioReconcilePending = false;
      this.audioSeq += 1;
      this.applyOptimisticAudioUpdate(action, payload);
      this.schedulePostActionAudioRefresh(action === "toggleMicMute");
      return {
        ok: true,
        code: "ok",
        data: this.snapshot(),
      };
    };

    const resultPromise = this.audioActionQueue.then(runTask, runTask);
    this.audioActionQueue = resultPromise.then(
      () => {},
      () => {},
    );
    return resultPromise;
  }

  private buildAudioActionCommand(
    action: "toggleMute" | "toggleMicMute" | "setVolume" | "adjustVolume",
    payload?: unknown,
  ): { cmd: string[] } | { error: ActionResult } {
    switch (action) {
      case "toggleMute":
        return { cmd: ["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"] };
      case "toggleMicMute":
        return {
          cmd: ["wpctl", "set-mute", "@DEFAULT_AUDIO_SOURCE@", "toggle"],
        };
      case "setVolume": {
        const raw = isPlainObject(payload) ? payload.volumePercent : payload;
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          return {
            error: {
              ok: false,
              code: "invalid_action",
              message:
                'media-audio "setVolume" requires a finite numeric volumePercent',
            },
          };
        }
        const clamped = Math.max(0, Math.min(100, Math.round(raw)));
        return {
          cmd: [
            "wpctl",
            "set-volume",
            "@DEFAULT_AUDIO_SINK@",
            `${clamped}%`,
          ],
        };
      }
      case "adjustVolume": {
        const raw = isPlainObject(payload) ? payload.delta : payload;
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw === 0) {
          return {
            error: {
              ok: false,
              code: "invalid_action",
              message:
                'media-audio "adjustVolume" requires a non-zero finite numeric delta',
            },
          };
        }
        const step = Math.max(1, Math.min(100, Math.round(Math.abs(raw))));
        const sign = raw > 0 ? "+" : "-";
        return {
          cmd: [
            "wpctl",
            "set-volume",
            "-l",
            "1.0",
            "@DEFAULT_AUDIO_SINK@",
            `${step}%${sign}`,
          ],
        };
      }
    }
  }

  private applyOptimisticAudioUpdate(
    action: "toggleMute" | "toggleMicMute" | "setVolume" | "adjustVolume",
    payload?: unknown,
  ): void {
    const nextAudio = { ...this.state.audio };
    const nextMic = { ...this.state.mic };

    switch (action) {
      case "toggleMute":
        if (nextAudio.available) {
          nextAudio.muted = !nextAudio.muted;
        }
        break;
      case "toggleMicMute":
        if (nextMic.available) {
          nextMic.muted = !nextMic.muted;
        }
        break;
      case "setVolume": {
        if (nextAudio.available) {
          const raw = isPlainObject(payload) ? payload.volumePercent : payload;
          if (typeof raw === "number" && Number.isFinite(raw)) {
            nextAudio.volumePercent = Math.max(
              0,
              Math.min(100, Math.round(raw)),
            );
          }
        }
        break;
      }
      case "adjustVolume": {
        if (nextAudio.available) {
          const raw = isPlainObject(payload) ? payload.delta : payload;
          if (typeof raw === "number" && Number.isFinite(raw) && raw !== 0) {
            const step = Math.max(1, Math.min(100, Math.round(Math.abs(raw))));
            const signedDelta = raw > 0 ? step : -step;
            nextAudio.volumePercent = Math.max(
              0,
              Math.min(100, nextAudio.volumePercent + signedDelta),
            );
          }
        }
        break;
      }
    }

    const nextState: MediaAudioState = {
      media: this.state.media,
      audio: nextAudio,
      mic: nextMic,
    };
    if (sameMediaAudioState(this.state, nextState)) {
      return;
    }

    this.state = nextState;
    if (this.active) {
      this.emitFn?.(this.snapshot());
    }
  }

  private schedulePostActionAudioRefresh(forceInspect: boolean): void {
    if (!this.active) {
      return;
    }
    if (this.postActionAudioRefreshRunning) {
      this.postActionAudioRefreshQueued = true;
      if (forceInspect) this.postActionAudioForceInspect = true;
      this.audioSeq += 1;
      return;
    }
    this.postActionAudioRefreshRunning = true;
    const gen = this.generation;
    void this.refreshAudio(forceInspect)
      .catch(() => {})
      .finally(() => {
        if (gen !== this.generation) {
          return;
        }
        this.postActionAudioRefreshRunning = false;
        if (this.postActionAudioRefreshQueued && this.active) {
          const queuedForceInspect = this.postActionAudioForceInspect;
          this.postActionAudioRefreshQueued = false;
          this.postActionAudioForceInspect = false;
          this.schedulePostActionAudioRefresh(queuedForceInspect);
        }
      });
  }

  public async poll(): Promise<void> {
    const tasks: Promise<void>[] = [this.refreshAudio(false)];
    const shouldRefreshMedia =
      !this.watcherHandle ||
      this.lastMediaRefreshAtMs === null ||
      this.now() - this.lastMediaRefreshAtMs >= this.mediaSafetyPollIntervalMs;
    if (shouldRefreshMedia) {
      tasks.push(this.refreshMedia());
    }
    await Promise.all(tasks);
  }

  public async refreshNow(): Promise<void> {
    this.sourceInspectAtMs = null;
    await Promise.all([this.refreshMedia(), this.refreshAudio(true)]);
  }

  private async safeRun(cmd: string[]): Promise<CommandResult | null> {
    try {
      return await this.runCommand(cmd);
    } catch {
      return null;
    }
  }

  /**
   * Domain 1 — MPRIS refresh (isolated from PipeWire; never invokes `wpctl`).
   */
  public async refreshMedia(): Promise<void> {
    const startGen = this.generation;
    const seq = ++this.mediaSeq;
    const task = this.refreshMediaOnce(startGen, seq);
    this.mediaInflight = task;
    try {
      await task;
    } finally {
      if (this.mediaInflight === task) {
        this.mediaInflight = null;
      }
    }
  }

  private async refreshMediaOnce(startGen: number, seq: number): Promise<void> {
    const fallbackSeqAtStart = this.mediaActionFallbackSeq;
    const listRes = await this.safeRun(PLAYERCTL_LIST_CMD);
    if (startGen !== this.generation || seq !== this.mediaSeq) {
      return;
    }

    const listOk = Boolean(listRes && listRes.exitCode === 0);
    const players = listOk ? parsePlayerctlList(listRes!.stdout) : [];

    let targetPlayer: string | null = null;
    if (this.selectedPlayer && players.includes(this.selectedPlayer)) {
      targetPlayer = this.selectedPlayer;
    } else if (players.length > 0) {
      targetPlayer = players[0]!;
      this.selectedPlayer = targetPlayer;
    } else if (listOk) {
      // Only clear selectedPlayer on an authoritative empty list (exitCode === 0);
      // transient playerctl -l failures/timeouts preserve the user's selection.
      this.selectedPlayer = null;
    }

    const metaRes = await this.safeRun(
      buildPlayerctlCmd(targetPlayer, "metadata", "--format", PLAYERCTL_FORMAT),
    );
    const sampledAtMs = this.now();
    if (startGen !== this.generation || seq !== this.mediaSeq) {
      return;
    }

    this.lastMediaRefreshAtMs = sampledAtMs;

    const parsed: MediaAudioState["media"] =
      metaRes && metaRes.exitCode === 0
        ? parsePlayerctlMetadata(metaRes.stdout, sampledAtMs)
        : { ...IDLE_MEDIA_STATE };

    // Absorb transient incomplete Spotify track-skip frames without flashing empty title.
    if (
      parsed.available &&
      parsed.title === "" &&
      this.state.media.available &&
      this.state.media.title !== "" &&
      parsed.player === this.state.media.player
    ) {
      return;
    }

    const media: MediaAudioState["media"] = {
      ...parsed,
      ...(players.length > 0 ? { players } : {}),
    };

    const nextState: MediaAudioState = {
      media,
      audio: this.state.audio,
      mic: this.state.mic,
    };
    if (sameMediaAudioState(this.state, nextState)) {
      return;
    }

    if (fallbackSeqAtStart === this.mediaActionFallbackSeq) {
      this.clearMediaActionFallback();
    }
    this.state = nextState;
    this.emitFn?.(this.snapshot());
  }

  /**
   * Domain 2 — PipeWire Audio/Mic refresh (isolated from MPRIS; never invokes `playerctl`).
   */
  public async refreshAudio(forceInspect = false): Promise<void> {
    const startGen = this.generation;
    const seq = ++this.audioSeq;
    const task = this.refreshAudioOnce(startGen, seq, forceInspect);
    this.audioInflight = task;
    try {
      await task;
    } finally {
      if (this.audioInflight === task) {
        this.audioInflight = null;
      }
    }
  }

  private async refreshAudioOnce(
    startGen: number,
    seq: number,
    forceInspect: boolean,
  ): Promise<void> {
    const nowBefore = this.now();
    const shouldInspectUpfront =
      forceInspect ||
      this.sourceInspectAtMs === null ||
      this.lastSourceAvailable === false ||
      nowBefore - this.sourceInspectAtMs >= SOURCE_INSPECT_CACHE_TTL_MS;

    const [sinkRes, sourceRes, sourceInspectRes] = await Promise.all([
      this.safeRun(WPCTL_GET_SINK_CMD),
      this.safeRun(WPCTL_GET_SOURCE_CMD),
      shouldInspectUpfront
        ? this.safeRun(WPCTL_INSPECT_SOURCE_CMD)
        : Promise.resolve<CommandResult | null>(null),
    ]);

    if (startGen !== this.generation || seq !== this.audioSeq) {
      return;
    }

    const parsedSink =
      sinkRes && sinkRes.exitCode === 0
        ? parseWpctlVolumeOutput(sinkRes.stdout)
        : null;
    const audio: MediaAudioState["audio"] = parsedSink
      ? {
          available: true,
          volumePercent: parsedSink.volumePercent,
          muted: parsedSink.muted,
        }
      : { ...UNAVAILABLE_AUDIO_STATE };

    const parsedSource =
      sourceRes && sourceRes.exitCode === 0
        ? parseWpctlVolumeOutput(sourceRes.stdout)
        : null;

    let deviceName: string | undefined;
    if (!parsedSource) {
      this.lastSourceAvailable = false;
      this.sourceInspectAtMs = null;
      this.cachedSourceName = undefined;
    } else {
      if (shouldInspectUpfront) {
        deviceName =
          sourceInspectRes && sourceInspectRes.exitCode === 0
            ? parseWpctlSourceName(sourceInspectRes.stdout)
            : undefined;
        this.cachedSourceName = deviceName;
        this.sourceInspectAtMs = this.now();
      } else {
        deviceName = this.cachedSourceName;
      }
      this.lastSourceAvailable = true;
    }

    const mic: MediaAudioState["mic"] = parsedSource
      ? {
          available: true,
          muted: parsedSource.muted,
          ...(deviceName ? { deviceName } : {}),
        }
      : { ...UNAVAILABLE_MIC_STATE };

    const nextState: MediaAudioState = {
      media: this.state.media,
      audio,
      mic,
    };
    if (sameMediaAudioState(this.state, nextState)) {
      return;
    }

    this.state = nextState;
    this.emitFn?.(this.snapshot());
  }
}

export function createMediaAudioProvider(
  options: MediaAudioProviderOptions = {},
): MediaAudioProvider {
  return new MediaAudioProvider(options);
}
