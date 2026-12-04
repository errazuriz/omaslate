import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ActionResult, NumpadState } from "../../shared/types.ts";
import { BoardIcon } from "../icons.tsx";
import type { WidgetViewProps } from "../widget-registry.tsx";

interface KeySpec {
  key: string;
  label: string;
  ariaLabel: string;
  variant?: "digit" | "operator" | "control" | "enter" | "danger";
  colSpan?: number;
  rowSpan?: number;
  icon?: string;
}

const MAIN_KEYS: KeySpec[] = [
  { key: "Tab", label: "TAB", ariaLabel: "Tab", variant: "control" },
  { key: "/", label: "÷", ariaLabel: "Divide (slash)", variant: "operator" },
  { key: "*", label: "×", ariaLabel: "Multiply (asterisk)", variant: "operator" },
  {
    key: "BackSpace",
    label: "⌫",
    ariaLabel: "Backspace",
    variant: "danger",
    icon: "delete",
  },
  { key: "7", label: "7", ariaLabel: "7", variant: "digit" },
  { key: "8", label: "8", ariaLabel: "8", variant: "digit" },
  { key: "9", label: "9", ariaLabel: "9", variant: "digit" },
  { key: "-", label: "−", ariaLabel: "Minus", variant: "operator" },
  { key: "4", label: "4", ariaLabel: "4", variant: "digit" },
  { key: "5", label: "5", ariaLabel: "5", variant: "digit" },
  { key: "6", label: "6", ariaLabel: "6", variant: "digit" },
  { key: "+", label: "+", ariaLabel: "Plus", variant: "operator" },
  { key: "1", label: "1", ariaLabel: "1", variant: "digit" },
  { key: "2", label: "2", ariaLabel: "2", variant: "digit" },
  { key: "3", label: "3", ariaLabel: "3", variant: "digit" },
  {
    key: "Return",
    label: "↵",
    ariaLabel: "Enter",
    variant: "enter",
    rowSpan: 2,
  },
  { key: "0", label: "0", ariaLabel: "0", variant: "digit" },
  { key: ",", label: ",", ariaLabel: "Comma", variant: "digit" },
  { key: ".", label: ".", ariaLabel: "Decimal point", variant: "digit" },
];

interface KeypadSurfaceProps {
  locked: boolean;
  onKey: (key: string) => void;
  showUtilityEsc?: boolean;
}

function KeypadSurface({ locked, onKey, showUtilityEsc = true }: KeypadSurfaceProps) {
  const [pressedKey, setPressedKey] = useState<string | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const triggerKey = (key: string) => {
    setPressedKey(key);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setPressedKey(null), 130);
    onKey(key);
  };

  const handlePointerDown = (
    e: JSX.TargetedPointerEvent<HTMLButtonElement>,
    key: string,
  ) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    triggerKey(key);
  };

  return (
    <div class={`numpad-surface ${locked ? "numpad-surface-locked" : ""}`}>
      {showUtilityEsc && (
        <div class="numpad-util-row">
          <button
            type="button"
            class={`numpad-util-btn ${pressedKey === "Escape" ? "numpad-key-active" : ""}`}
            aria-label="Escape"
            onPointerDown={(e) => handlePointerDown(e, "Escape")}
            onClick={(e) => {
              if (e.detail === 0) triggerKey("Escape");
            }}
          >
            ESC
          </button>
          <span class="numpad-util-hint">
            {locked ? "Session locked (hyprlock)" : "Direct Wayland input"}
          </span>
        </div>
      )}

      <div class="numpad-grid" role="group" aria-label="Numeric keypad">
        {MAIN_KEYS.map((spec) => {
          const style: JSX.CSSProperties = {};
          if (spec.colSpan) style.gridColumn = `span ${spec.colSpan}`;
          if (spec.rowSpan) style.gridRow = `span ${spec.rowSpan}`;
          const isPressed = pressedKey === spec.key;

          return (
            <button
              key={spec.key}
              type="button"
              class={[
                "numpad-key",
                spec.variant ? `numpad-key-${spec.variant}` : "",
                spec.rowSpan ? "numpad-key-tall" : "",
                isPressed ? "numpad-key-active" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={style}
              aria-label={spec.ariaLabel}
              onPointerDown={(e) => handlePointerDown(e, spec.key)}
              onClick={(e) => {
                // Allow keyboard accessibility (Enter/Space) without double-firing pointerDown
                if (e.detail === 0) triggerKey(spec.key);
              }}
            >
              {spec.icon ? (
                <BoardIcon name={spec.icon} size={22} class="numpad-key-icon" />
              ) : (
                <span class="numpad-key-label">{spec.label}</span>
              )}
              {spec.key === "Return" && (
                <span class="numpad-key-sub">ENT</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function NumpadWidget({
  locked,
  sendAction,
}: WidgetViewProps<NumpadState>) {
  return (
    <KeypadSurface
      locked={locked}
      onKey={(key) => sendAction("key", { key })}
    />
  );
}

export interface NumpadDrawerProps {
  open: boolean;
  locked: boolean;
  isCompact: boolean;
  onClose: () => void;
  sendAction: (
    target: string,
    action: string,
    payload?: unknown,
  ) => Promise<ActionResult> | void;
}

export function NumpadDrawer({
  open,
  locked,
  isCompact,
  onClose,
  sendAction,
}: NumpadDrawerProps) {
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
      class={`numpad-drawer ${isCompact ? "numpad-drawer-fullscreen" : "numpad-drawer-side"}`}
      role="dialog"
      aria-label="Numpad"
      aria-modal={isCompact}
    >
      <div class="numpad-drawer-header">
        <div class="numpad-drawer-title-group">
          <span class="numpad-drawer-badge">123</span>
          <span class="numpad-drawer-title">NUMPAD</span>
        </div>
        <button
          type="button"
          class="numpad-drawer-close"
          aria-label="Close Numpad"
          title="Close Numpad"
          onClick={onClose}
        >
          <BoardIcon name="close" size={18} />
        </button>
      </div>

      <div class="numpad-drawer-body">
        <KeypadSurface
          locked={locked}
          onKey={(key) => sendAction("numpad", "key", { key })}
        />
      </div>
    </aside>
  );
}
