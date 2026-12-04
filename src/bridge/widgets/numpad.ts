import type {
  ActionResult,
  DesktopAction,
  NumpadState,
  WidgetConfig,
  WidgetProvider,
} from "../../shared/types.ts";
import type { ActionExecutor } from "../action-executor.ts";

export const NUMPAD_KEYS = [
  "0",
  "1",
  "2",
  "3",
  "4",
  "5",
  "6",
  "7",
  "8",
  "9",
  ".",
  ",",
  "+",
  "-",
  "*",
  "/",
  "Return",
  "BackSpace",
  "Tab",
  "Escape",
] as const;

export type NumpadKey = (typeof NUMPAD_KEYS)[number];

/**
 * Hyprland `sendshortcut` keysym mapping for the on-touch Numpad.
 *
 * We intentionally dispatch via `hyprctl dispatch sendshortcut ", <KEYSYM>, "`
 * rather than `wtype -k <KEYSYM>`:
 * - `wtype 0.4` uploads a 1-key synthetic XKB keymap binding `<K1> = 9`
 *   (evdev keycode 1 = `KEY_ESC` = `DomCode::ESCAPE`). Chromium/Brave Ozone
 *   Wayland maps `0-9` via `AlphanumericKeyboardCode` before checking `DomCode`,
 *   but non-alphanumeric printable symbols (`+`, `-`, `*`, `/`, `.`, `,`) fall
 *   through `DifficultKeyboardCode` (no `DomCode::ESCAPE` entry) into
 *   `FallbackKeyboardCode(DomCode::ESCAPE)` -> `VKEY_ESCAPE` (keyCode 27).
 * - `hyprctl dispatch sendshortcut` resolves keysyms against the active real
 *   XKB keymap and emits genuine hardware evdev keycodes directly to the
 *   focused Wayland/XWayland surface without virtual-keyboard keymap swaps.
 * - Operators use `KP_Add` / `KP_Subtract` / `KP_Multiply` / `KP_Divide`
 *   because they are level-0 unmodified keysyms across keyboard layouts and
 *   independent of NumLock, while digits (`0`–`9`) and `.`/`,` avoid NumLock
 *   inversion into navigation/delete keys.
 * - The trailing space after the second comma (`", <KEYSYM>, "`) is required
 *   by Hyprland's `CVarList2` parser so `sendshortcut` receives all 3 arguments
 *   with an empty window selector (targeting the currently focused surface).
 */
const NUMPAD_KEY_TO_HYPRLAND_KEYSYM = new Map<string, string>([
  ["0", "0"],
  ["1", "1"],
  ["2", "2"],
  ["3", "3"],
  ["4", "4"],
  ["5", "5"],
  ["6", "6"],
  ["7", "7"],
  ["8", "8"],
  ["9", "9"],
  [".", "period"],
  [",", "comma"],
  ["+", "KP_Add"],
  ["-", "KP_Subtract"],
  ["*", "KP_Multiply"],
  ["/", "KP_Divide"],
  ["Return", "Return"],
  ["BackSpace", "BackSpace"],
  ["Tab", "Tab"],
  ["Escape", "Escape"],
]);

export function mapNumpadKeyToAction(key: string): DesktopAction | null {
  const keysym = NUMPAD_KEY_TO_HYPRLAND_KEYSYM.get(key);
  if (!keysym) {
    return null;
  }
  return {
    kind: "hyprctl",
    args: ["dispatch", "sendshortcut", `, ${keysym}, `],
  };
}

export interface NumpadProviderOptions {
  actionExecutor: ActionExecutor;
}

export class NumpadProvider implements WidgetProvider<NumpadState> {
  public readonly id = "numpad";
  public readonly onDemand = true;

  private readonly actionExecutor: ActionExecutor;

  constructor(options: NumpadProviderOptions) {
    this.actionExecutor = options.actionExecutor;
  }

  public start(
    _emit: (state: NumpadState) => void,
    _config: WidgetConfig,
  ): void {
    // Stateless widget: no background polling required.
  }

  public stop(): void {
    // Nothing to tear down.
  }

  public snapshot(): NumpadState {
    return { available: true };
  }

  public async execute(
    action: string,
    payload?: unknown,
  ): Promise<ActionResult> {
    if (action !== "key") {
      return {
        ok: false,
        code: "invalid_action",
        message: `numpad does not support action "${action}"`,
      };
    }

    const key =
      typeof payload === "object" && payload !== null
        ? typeof (payload as { key?: unknown }).key === "string"
          ? (payload as { key: string }).key
          : null
        : typeof payload === "string"
          ? payload
          : null;

    if (key === null) {
      return {
        ok: false,
        code: "invalid_action",
        message: 'numpad "key" requires a string key payload',
      };
    }

    const desktopAction = mapNumpadKeyToAction(key);
    if (!desktopAction) {
      return {
        ok: false,
        code: "invalid_action",
        message: `Unsupported numpad key "${key}"`,
      };
    }

    return this.actionExecutor.execute(desktopAction);
  }
}

export function createNumpadProvider(
  options: NumpadProviderOptions,
): NumpadProvider {
  return new NumpadProvider(options);
}
