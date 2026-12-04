import type { JSX } from "preact";
import { memo } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import type { MacropadButtonView, MacropadState } from "../../shared/types.ts";
import { BoardIcon } from "../icons.tsx";
import { useKeyedInstantTap } from "../tactile.ts";
import type { WidgetViewProps } from "../widget-registry.tsx";

function buttonGridStyle(btn: MacropadButtonView): JSX.CSSProperties {
  const style: JSX.CSSProperties & Record<string, string | number> = {};
  if (btn.colSpan && btn.colSpan > 1) {
    style.gridColumn = `span ${btn.colSpan}`;
  }
  if (btn.rowSpan && btn.rowSpan > 1) {
    style.gridRow = `span ${btn.rowSpan}`;
  }
  if (btn.color) {
    style["--keycap-color"] = btn.color;
  }
  return style;
}

export const MacropadWidget = memo(function MacropadWidget({
  state,
  locked,
  sendAction,
}: WidgetViewProps<MacropadState>) {
  const [pressedId, setPressedId] = useState<string | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const getTapHandlers = useKeyedInstantTap();

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    };
  }, []);

  const columns = state?.columns && state.columns > 0 ? state.columns : 3;
  const buttons = state?.buttons ?? [];

  if (buttons.length === 0) {
    return (
      <div class="macropad-empty">
        <BoardIcon name="keyboard" size={24} />
        <span>No macropad buttons configured in Deck Config</span>
      </div>
    );
  }

  const handlePress = (btn: MacropadButtonView) => {
    setPressedId(btn.id);
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = setTimeout(() => {
      setPressedId((current) => (current === btn.id ? null : current));
    }, 180);
    void sendAction("press", { buttonId: btn.id });
  };

  return (
    <div
      class={`macropad-grid ${locked ? "macropad-grid-locked" : ""}`}
      style={{
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
      }}
    >
      {buttons.map((btn) => {
        const tap = getTapHandlers(btn.id, () => handlePress(btn));
        const classes = [
          "keycap",
          btn.color ? "keycap-accented" : "",
          btn.active ? "keycap-active" : "",
          pressedId === btn.id ? "keycap-pressed" : "",
          locked ? "keycap-locked" : "",
        ]
          .filter(Boolean)
          .join(" ");

        const ariaLabel = btn.badge ? `${btn.label} (${btn.badge})` : btn.label;
        const title = locked
          ? `${ariaLabel} (Host locked)`
          : ariaLabel;

        return (
          <button
            key={btn.id}
            type="button"
            class={classes}
            style={buttonGridStyle(btn)}
            aria-label={ariaLabel}
            aria-pressed={typeof btn.active === "boolean" ? btn.active : undefined}
            title={title}
            {...tap}
          >
            {btn.badge ? (
              <span class="keycap-badge" aria-hidden="true">
                {btn.badge}
              </span>
            ) : null}
            <span class="keycap-icon">
              <BoardIcon name={btn.icon} size={22} />
            </span>
            <span class="keycap-label">{btn.label}</span>
          </button>
        );
      })}
    </div>
  );
});
