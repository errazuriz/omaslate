import { useEffect, useRef, useState } from "preact/hooks";
import type {
  ActionResult,
  SuperwhisperAudioDevice,
  SuperwhisperCloudUsage,
  SuperwhisperPhase,
  SuperwhisperState,
} from "../../shared/types.ts";
import { BoardIcon } from "../icons.tsx";
import { SplitFlapCard } from "../split-flap.tsx";
import { useInstantTap } from "../tactile.ts";
import type { WidgetViewProps } from "../widget-registry.tsx";

export type SuperwhisperPhaseTone =
  | "ready"
  | "recording"
  | "working"
  | "loading"
  | "offline";

export const AUTO_ENTER_STORAGE_KEY = "omaslate.superwhisperAutoEnter";
export const OPTIMISTIC_PHASE_TIMEOUT_MS = 2500;

export function extractSuperwhisperActionPhase(
  data: unknown,
): SuperwhisperPhase | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const raw = (data as { phase?: unknown }).phase;
  switch (raw) {
    case "idle":
    case "recording":
    case "working":
    case "complete":
    case "init":
    case "unavailable":
      return raw;
    default:
      return null;
  }
}

export function isDictationBlockedByMute(
  state: SuperwhisperState | undefined,
): boolean {
  if (!state || !state.available || !state.activeMicMuted) {
    return false;
  }
  return resolveEffectivePhase(state.phase, state.available) !== "recording";
}

export function loadAutoEnterPreference(
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof globalThis !== "undefined" && "localStorage" in globalThis
          ? globalThis.localStorage
          : null;
    if (!target) return false;
    return target.getItem(AUTO_ENTER_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveAutoEnterPreference(
  enabled: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target =
      storage !== undefined
        ? storage
        : typeof globalThis !== "undefined" && "localStorage" in globalThis
          ? globalThis.localStorage
          : null;
    if (!target) return;
    target.setItem(AUTO_ENTER_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function buildPrimaryActionPayload(
  isRecording: boolean,
  autoEnter: boolean,
): { autoEnter: true } | undefined {
  if (isRecording && autoEnter) {
    return { autoEnter: true };
  }
  return undefined;
}

export function formatRecordingSeconds(
  seconds: number | null | undefined,
): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return "0:00";
  }
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function resolveEffectivePhase(
  phase: SuperwhisperPhase | undefined,
  available?: boolean,
): SuperwhisperPhase {
  if (available === false) return "unavailable";
  return phase ?? "unavailable";
}

export function superwhisperPhaseLabel(
  phase: SuperwhisperPhase | undefined,
  recordingSeconds?: number | null,
): string {
  switch (phase) {
    case "idle":
      return "READY";
    case "recording":
      if (
        typeof recordingSeconds === "number" &&
        Number.isFinite(recordingSeconds) &&
        recordingSeconds >= 0
      ) {
        return `RECORDING ${formatRecordingSeconds(recordingSeconds)}`;
      }
      return "RECORDING";
    case "working":
      return "TRANSCRIBING";
    case "complete":
      return "DONE";
    case "init":
      return "LOADING";
    case "unavailable":
    default:
      return "OFFLINE";
  }
}

export function superwhisperPhaseTone(
  phase: SuperwhisperPhase | undefined,
): SuperwhisperPhaseTone {
  switch (phase) {
    case "recording":
      return "recording";
    case "working":
      return "working";
    case "init":
      return "loading";
    case "idle":
    case "complete":
      return "ready";
    case "unavailable":
    default:
      return "offline";
  }
}

export type CloudUsageTone = "ok" | "warn" | "danger";

export interface CloudUsageSummary {
  label: string;
  pct: number;
  tone: CloudUsageTone;
  resetLabel: string | null;
}

const UTC_SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export function formatCloudUsageSummary(
  usage: SuperwhisperCloudUsage,
): CloudUsageSummary {
  const used =
    typeof usage.usedWords === "number" &&
    Number.isFinite(usage.usedWords) &&
    usage.usedWords >= 0
      ? Math.floor(usage.usedWords)
      : 0;
  const limit =
    typeof usage.wordLimit === "number" &&
    Number.isFinite(usage.wordLimit) &&
    usage.wordLimit > 0
      ? Math.floor(usage.wordLimit)
      : 0;

  const rawPct = limit > 0 ? (used / limit) * 100 : 0;
  const clampedPct = Math.max(0, Math.min(100, rawPct));
  const pct = Math.round(clampedPct * 100) / 100;
  const tone: CloudUsageTone =
    clampedPct >= 90 ? "danger" : clampedPct >= 75 ? "warn" : "ok";

  let resetLabel: string | null = null;
  if (usage.resetsAt) {
    const parsed = new Date(usage.resetsAt);
    if (!Number.isNaN(parsed.getTime())) {
      const month = UTC_SHORT_MONTHS[parsed.getUTCMonth()];
      const day = parsed.getUTCDate();
      resetLabel = `resets ${month} ${day}`;
    }
  }

  return {
    label: `${used.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} words`,
    pct,
    tone,
    resetLabel,
  };
}

export interface SuperwhisperEngineStripView {
  mode: "cloud" | "local";
  tag: "CLOUD" | "LOCAL";
  primaryText: string;
  secondaryText: string | null;
  progressPct: number | null;
  tone: CloudUsageTone;
}

export function buildEngineStripView(
  state: SuperwhisperState | undefined,
): SuperwhisperEngineStripView | null {
  if (!state || !state.available) {
    return null;
  }

  const model = state.model?.trim() || "";
  const backend = state.backend?.trim() || "";
  const modelLower = model.toLowerCase();
  const backendLower = backend.toLowerCase();

  const isCloud =
    backendLower === "cloud" ||
    modelLower === "cloud" ||
    (state.cloudUsage !== null && !modelLower.includes("offline"));

  if (isCloud) {
    const summary = state.cloudUsage
      ? formatCloudUsageSummary(state.cloudUsage)
      : null;
    const primaryText = summary
      ? summary.label
      : model && modelLower !== "cloud"
        ? model
        : "Online";

    return {
      mode: "cloud",
      tag: "CLOUD",
      primaryText,
      secondaryText: summary?.resetLabel ?? null,
      progressPct: summary?.pct ?? null,
      tone: summary?.tone ?? "ok",
    };
  }

  const primaryText = model || "Offline";
  const secondaryText =
    backend && backendLower !== primaryText.toLowerCase() ? backend : null;

  return {
    mode: "local",
    tag: "LOCAL",
    primaryText,
    secondaryText,
    progressPct: null,
    tone: "ok",
  };
}

export function buildSelectDevicePayload(name: string): { name: string } {
  return { name };
}

export interface SuperwhisperTopBarMetaOptions {
  phase?: SuperwhisperPhase;
  available?: boolean;
  micMuted?: boolean;
  open?: boolean;
}

export function buildSuperwhisperTopBarTooltip({
  phase,
  available,
  micMuted = false,
  open = false,
}: SuperwhisperTopBarMetaOptions): string {
  const effectivePhase = resolveEffectivePhase(phase, available);
  const label = superwhisperPhaseLabel(effectivePhase);
  const parts = [`Superwhisper: ${label}`];
  if (available && micMuted) {
    parts.push("Mic muted");
  }
  const actionHint = open ? "Close drawer" : "Open drawer";
  return `${parts.join(" • ")} — ${actionHint}`;
}

interface SuperwhisperSurfaceProps {
  state: SuperwhisperState | undefined;
  locked: boolean;
  onAction: (action: string, payload?: unknown) => Promise<ActionResult>;
}

function SuperwhisperSurface({
  state,
  locked,
  onAction,
}: SuperwhisperSurfaceProps) {
  const [optimisticPhase, setOptimisticPhase] =
    useState<SuperwhisperPhase | null>(null);
  const [optimisticMicMuted, setOptimisticMicMuted] = useState<boolean | null>(
    null,
  );
  const phaseSeqRef = useRef(0);
  const micSeqRef = useRef(0);
  const phaseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bridgePhase = resolveEffectivePhase(state?.phase, state?.available);
  const bridgePhaseRef = useRef<SuperwhisperPhase>(bridgePhase);
  bridgePhaseRef.current = bridgePhase;

  const clearPhaseOptimistic = () => {
    if (phaseTimeoutRef.current !== null) {
      clearTimeout(phaseTimeoutRef.current);
      phaseTimeoutRef.current = null;
    }
    setOptimisticPhase(null);
  };

  const setBoundedOptimisticPhase = (
    nextPhase: SuperwhisperPhase,
    seq: number,
  ) => {
    if (phaseTimeoutRef.current !== null) {
      clearTimeout(phaseTimeoutRef.current);
      phaseTimeoutRef.current = null;
    }
    setOptimisticPhase(nextPhase);
    phaseTimeoutRef.current = setTimeout(() => {
      phaseTimeoutRef.current = null;
      if (phaseSeqRef.current === seq) {
        setOptimisticPhase(null);
      }
    }, OPTIMISTIC_PHASE_TIMEOUT_MS);
  };

  useEffect(() => {
    return () => {
      if (phaseTimeoutRef.current !== null) {
        clearTimeout(phaseTimeoutRef.current);
        phaseTimeoutRef.current = null;
      }
    };
  }, []);

  // Clear optimistic overrides automatically whenever Bridge state updates.
  useEffect(() => {
    clearPhaseOptimistic();
  }, [state?.phase, state?.available]);

  useEffect(() => {
    setOptimisticMicMuted(null);
  }, [state?.activeMicMuted, state?.available]);

  useEffect(() => {
    if (locked) {
      clearPhaseOptimistic();
      setOptimisticMicMuted(null);
    }
  }, [locked]);

  const phase = optimisticPhase ?? bridgePhase;
  const tone = superwhisperPhaseTone(phase);
  const isAvailable = Boolean(state?.available) && phase !== "unavailable";
  const isRecording = phase === "recording";
  const isWorking = phase === "working";
  const isLoading = phase === "init";
  const effectiveMicMuted =
    optimisticMicMuted !== null
      ? optimisticMicMuted
      : Boolean(state?.activeMicMuted);

  const [autoEnter, setAutoEnter] = useState<boolean>(() =>
    loadAutoEnterPreference(),
  );
  const [elapsedSeconds, setElapsedSeconds] = useState<number | null>(() =>
    isRecording ? (state?.recordingSeconds ?? 0) : null,
  );

  const toggleAutoEnter = () => {
    setAutoEnter((prev) => {
      const next = !prev;
      saveAutoEnterPreference(next);
      return next;
    });
  };

  useEffect(() => {
    if (!isRecording) {
      setElapsedSeconds(null);
      return;
    }
    const base =
      typeof state?.recordingSeconds === "number" &&
      Number.isFinite(state.recordingSeconds) &&
      state.recordingSeconds >= 0
        ? Math.floor(state.recordingSeconds)
        : 0;
    const startedAt = Date.now();
    setElapsedSeconds(base);

    const timer = setInterval(() => {
      const delta = Math.floor((Date.now() - startedAt) / 1000);
      setElapsedSeconds(base + delta);
    }, 500);

    return () => clearInterval(timer);
  }, [isRecording, state?.recordingSeconds]);

  const displayedSeconds = isRecording
    ? (elapsedSeconds ?? state?.recordingSeconds ?? 0)
    : null;
  const phaseLabel = superwhisperPhaseLabel(phase);
  const recTimerText =
    isRecording && displayedSeconds !== null
      ? formatRecordingSeconds(displayedSeconds)
      : null;

  const busy = isWorking || isLoading;
  const dictateBlocked =
    isAvailable && effectiveMicMuted && phase !== "recording";
  const canToggle = !locked && isAvailable && !busy && !dictateBlocked;
  const canCancel = !locked && isAvailable && (isRecording || isWorking);
  const canSendEnter = !locked && !busy;
  const showMutedAlert = isAvailable && effectiveMicMuted;
  const activeMicName =
    state?.activeDeviceLabel ?? state?.activeDeviceName ?? "Active microphone";
  const devices = state?.devices ?? [];
  const engineStrip = buildEngineStripView(state);

  const reconcileActionResult = (
    res: ActionResult,
    seq: number,
    prevBridgePhase: SuperwhisperPhase,
    targetPhase: SuperwhisperPhase,
  ) => {
    if (phaseSeqRef.current !== seq) return;
    if (!res.ok) {
      clearPhaseOptimistic();
      return;
    }
    const resultPhase = extractSuperwhisperActionPhase(res.data);
    if (resultPhase === null) {
      return;
    }
    if (resultPhase === targetPhase && resultPhase === bridgePhaseRef.current) {
      clearPhaseOptimistic();
      return;
    }
    if (resultPhase !== prevBridgePhase && resultPhase !== targetPhase) {
      if (resultPhase === bridgePhaseRef.current) {
        clearPhaseOptimistic();
      } else {
        setBoundedOptimisticPhase(resultPhase, seq);
      }
    }
  };

  const handleToggleDictate = () => {
    const seq = ++phaseSeqRef.current;
    const prevBridgePhase = bridgePhase;
    const action = isRecording ? "stop" : "start";
    const targetPhase: SuperwhisperPhase = isRecording
      ? "working"
      : "recording";
    const payload = buildPrimaryActionPayload(isRecording, autoEnter);
    if (!locked && isAvailable) {
      setBoundedOptimisticPhase(targetPhase, seq);
    }
    void onAction(action, payload)
      .then((res) => {
        reconcileActionResult(res, seq, prevBridgePhase, targetPhase);
      })
      .catch(() => {
        if (phaseSeqRef.current === seq) {
          clearPhaseOptimistic();
        }
      });
  };

  const handleCancel = () => {
    const seq = ++phaseSeqRef.current;
    const prevBridgePhase = bridgePhase;
    const targetPhase: SuperwhisperPhase = "idle";
    if (!locked && isAvailable) {
      setBoundedOptimisticPhase(targetPhase, seq);
    }
    void onAction("cancel")
      .then((res) => {
        reconcileActionResult(res, seq, prevBridgePhase, targetPhase);
      })
      .catch(() => {
        if (phaseSeqRef.current === seq) {
          clearPhaseOptimistic();
        }
      });
  };

  const handleUnmute = () => {
    const seq = ++micSeqRef.current;
    if (!locked) {
      setOptimisticMicMuted(false);
    }
    void onAction("unmuteMic")
      .then((res) => {
        if (!res.ok && micSeqRef.current === seq) {
          setOptimisticMicMuted(null);
        }
      })
      .catch(() => {
        if (micSeqRef.current === seq) {
          setOptimisticMicMuted(null);
        }
      });
  };

  const autoEnterTap = useInstantTap(toggleAutoEnter);
  const unmuteTap = useInstantTap(handleUnmute, { disabled: locked });
  const dictateTap = useInstantTap(handleToggleDictate, {
    disabled: !canToggle,
  });
  const cancelTap = useInstantTap(handleCancel, { disabled: !canCancel });
  const sendEnterTap = useInstantTap(
    () => {
      void onAction("sendEnter");
    },
    { disabled: !canSendEnter },
  );

  const isDeviceActive = (device: SuperwhisperAudioDevice): boolean => {
    if (state?.activeDeviceName) {
      return device.name === state.activeDeviceName;
    }
    return device.selected;
  };

  let primaryLabel = "DICTATE";
  if (isRecording) {
    primaryLabel = autoEnter ? "STOP & SEND ↵" : "STOP";
  } else if (isWorking) {
    primaryLabel = "TRANSCRIBING";
  } else if (isLoading) {
    primaryLabel = "LOADING";
  } else if (!isAvailable) {
    primaryLabel = "OFFLINE";
  } else if (dictateBlocked) {
    primaryLabel = "MIC MUTED";
  }

  const primaryAriaLabel = isRecording
    ? autoEnter
      ? "Stop dictation and send Enter"
      : "Stop dictation"
    : dictateBlocked
      ? "Microphone muted — unmute before dictating"
      : "Start dictation";

  return (
    <div class={`sw-surface ${locked ? "sw-surface-locked" : ""}`}>
      {locked && (
        <div class="sw-locked-hint" role="status">
          <BoardIcon name="lock" size={13} />
          <span>Session locked (hyprlock)</span>
        </div>
      )}

      <div class="sw-phase-strip">
        <div class="sw-phase-group">
          <SplitFlapCard
            className="sw-phase-badge"
            toneClass={`sw-phase-badge-${tone}`}
            dotClass={`sw-phase-dot sw-phase-dot-${tone}`}
            value={phaseLabel}
            flipKey={phase}
            role="status"
            aria-live="polite"
          />
          {recTimerText && (
            <span
              class="sw-rec-timer"
              aria-label={`Recording elapsed ${recTimerText}`}
            >
              {recTimerText}
            </span>
          )}
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={autoEnter}
          aria-label="Auto-send Enter after transcription"
          title={
            autoEnter
              ? "AUTO ↵ ON — sends Enter automatically after transcription"
              : "AUTO ↵ OFF — tap to auto-send Enter after transcription"
          }
          class={`sw-auto-enter-btn ${autoEnter ? "sw-auto-enter-btn-active" : ""}`}
          {...autoEnterTap}
        >
          AUTO ↵
        </button>
      </div>

      {engineStrip && (
        <div
          class={`sw-engine-strip sw-engine-strip-${engineStrip.mode} sw-engine-strip-${engineStrip.tone}`}
          aria-label={`${engineStrip.tag}: ${engineStrip.primaryText}${engineStrip.secondaryText ? `, ${engineStrip.secondaryText}` : ""}`}
        >
          <div class="sw-engine-strip-head">
            <div class="sw-engine-strip-left">
              <span class={`sw-engine-tag sw-engine-tag-${engineStrip.mode}`}>
                {engineStrip.tag}
              </span>
              <span class="sw-engine-primary" title={engineStrip.primaryText}>
                {engineStrip.primaryText}
              </span>
            </div>
            {engineStrip.secondaryText && (
              <span
                class="sw-engine-secondary"
                title={engineStrip.secondaryText}
              >
                {engineStrip.secondaryText}
              </span>
            )}
          </div>
          {engineStrip.progressPct !== null && (
            <div
              class="sw-engine-track"
              role="progressbar"
              aria-label="Cloud word quota"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(engineStrip.progressPct)}
            >
              <div
                class={`sw-engine-fill sw-engine-fill-${engineStrip.tone}`}
                style={{ transform: `scaleX(${engineStrip.progressPct / 100})` }}
              />
            </div>
          )}
        </div>
      )}

      {showMutedAlert && (
        <div class="sw-mic-alert" role="alert">
          <div class="sw-mic-alert-info">
            <BoardIcon name="mic-off" size={15} class="sw-mic-alert-icon" />
            <span class="sw-mic-alert-text" title={`Mic muted — ${activeMicName}`}>
              Mic muted — {activeMicName}
            </span>
          </div>
          <button
            type="button"
            class="sw-unmute-btn"
            disabled={locked}
            aria-label={`Unmute ${activeMicName}`}
            {...unmuteTap}
          >
            UNMUTE
          </button>
        </div>
      )}

      <div class="sw-controls" role="group" aria-label="Dictation controls">
        <button
          type="button"
          class={[
            "sw-dictate-btn",
            `sw-dictate-btn-${tone}`,
            isRecording ? "sw-dictate-btn-recording" : "",
            dictateBlocked ? "sw-dictate-btn-muted" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          disabled={!canToggle}
          aria-pressed={isRecording}
          aria-label={primaryAriaLabel}
          {...dictateTap}
        >
          <span class="sw-dictate-glyph" aria-hidden="true">
            {isRecording ? (
              <span class="sw-stop-square" />
            ) : dictateBlocked && isAvailable && !busy ? (
              <BoardIcon name="mic-off" size={22} />
            ) : (
              <BoardIcon name="mic" size={22} />
            )}
          </span>
          <span class="sw-dictate-label">{primaryLabel}</span>
        </button>

        <div class="sw-secondary-row">
          <button
            type="button"
            class={`sw-cancel-btn ${canCancel ? "sw-cancel-btn-enabled" : ""}`}
            disabled={!canCancel}
            aria-label="Cancel dictation"
            {...cancelTap}
          >
            CANCEL
          </button>

          <button
            type="button"
            class="sw-send-btn"
            disabled={!canSendEnter}
            aria-label="Send Enter key"
            {...sendEnterTap}
          >
            SEND ↵
          </button>
        </div>
      </div>

      <div class="sw-devices-section">
        <div class="sw-section-label">MICROPHONE</div>

        {devices.length === 0 ? (
          <div class="sw-devices-empty">
            {isAvailable
              ? "No input microphones reported"
              : state?.error || "Superwhisper daemon offline"}
          </div>
        ) : (
          <div
            class="sw-devices-list"
            role="radiogroup"
            aria-label="Input microphones"
          >
            {devices.map((device) => {
              const active = isDeviceActive(device);
              return (
                <button
                  key={device.name}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={locked || !isAvailable}
                  class={[
                    "sw-device-row",
                    active ? "sw-device-row-active" : "",
                    device.mute ? "sw-device-row-muted" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  title={device.label}
                  onClick={() =>
                    onAction(
                      "selectDevice",
                      buildSelectDevicePayload(device.name),
                    )
                  }
                >
                  <span
                    class={`sw-device-dot ${active ? "sw-device-dot-active" : ""}`}
                    aria-hidden="true"
                  />
                  <span class="sw-device-label">{device.label}</span>
                  {device.mute && (
                    <span class="sw-device-muted-tag">MUTED</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function SuperwhisperWidget({
  state,
  locked,
  sendAction,
}: WidgetViewProps<SuperwhisperState>) {
  return (
    <SuperwhisperSurface
      state={state}
      locked={locked}
      onAction={(action, payload) => sendAction(action, payload)}
    />
  );
}

export interface SuperwhisperDrawerProps {
  open: boolean;
  state: SuperwhisperState | undefined;
  locked: boolean;
  isCompact: boolean;
  onClose: () => void;
  sendAction: (
    target: string,
    action: string,
    payload?: unknown,
  ) => Promise<ActionResult>;
}

export function SuperwhisperDrawer({
  open,
  state,
  locked,
  isCompact,
  onClose,
  sendAction,
}: SuperwhisperDrawerProps) {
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

  return (
    <aside
      class={`sw-drawer ${isCompact ? "sw-drawer-fullscreen" : "sw-drawer-side"}`}
      role="dialog"
      aria-label="Superwhisper"
      aria-modal={isCompact}
    >
      <div class="sw-drawer-header">
        <div class="sw-drawer-title-group">
          <span class="sw-drawer-badge">SW</span>
          <span class="sw-drawer-title">SUPERWHISPER</span>
        </div>
        <button
          type="button"
          class="sw-drawer-close"
          aria-label="Close Superwhisper"
          title="Close Superwhisper"
          onClick={onClose}
        >
          <BoardIcon name="close" size={18} />
        </button>
      </div>

      <div class="sw-drawer-body">
        <SuperwhisperSurface
          state={state}
          locked={locked}
          onAction={(action, payload) =>
            sendAction("superwhisper", action, payload)
          }
        />
      </div>
    </aside>
  );
}
