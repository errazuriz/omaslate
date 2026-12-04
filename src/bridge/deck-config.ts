import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  resolveWidgetType,
  VALID_FACES,
  VALID_WIDGET_SURFACES,
  type AtomicAction,
  type ConfigError,
  type DeckConfig,
  type DesktopAction,
  type FaceId,
  type GridConfig,
  type MacropadButtonConfig,
  type MacropadButtonProbe,
  type MacropadButtonStateStyle,
  type MacropadConfig,
  type MacroStep,
  type WidgetConfig,
  type WidgetOptionValidator,
  type WidgetPlacement,
  type WidgetSurface,
  type WidgetType,
} from "../shared/types.ts";
import { redactHomePath } from "./path-redact.ts";

export interface DeckConfigSnapshot {
  config: DeckConfig;
  error: ConfigError | null;
}

export interface DeckConfigOptions {
  configPath?: string;
  seedPath?: string;
  debounceMs?: number;
  homeDir?: string;
  widgetOptionValidators?: Record<WidgetType, WidgetOptionValidator>;
}

export type DeckConfigModuleOptions = DeckConfigOptions;

const DEFAULT_SEED_PATH = resolve(import.meta.dir, "../../config.example.yaml");

const BUILTIN_FALLBACK_CONFIG: DeckConfig = {
  face: "airport",
  grid: { columns: 2, gap: 12 },
  widgets: [
    {
      id: "system-clock",
      title: "System & Clock",
      enabled: true,
      placement: { col: 1, row: 1, colSpan: 1, rowSpan: 1 },
      options: { intervalMs: 2000 },
    },
  ],
};

const TOP_LEVEL_KEYS = new Set(["face", "grid", "widgets", "macropad"]);
const GRID_KEYS = new Set(["columns", "rows", "gap", "rowWeights", "colWeights"]);
const WIDGET_KEYS = new Set([
  "id",
  "type",
  "title",
  "enabled",
  "surface",
  "placement",
  "options",
]);
const PLACEMENT_KEYS = new Set(["col", "row", "colSpan", "rowSpan"]);
const MACROPAD_KEYS = new Set(["columns", "buttons"]);
const BUTTON_KEYS = new Set([
  "id",
  "label",
  "badge",
  "icon",
  "color",
  "colSpan",
  "rowSpan",
  "action",
  "probe",
  "states",
]);
const BUTTON_PROBE_KEYS = new Set(["kind", "command", "path", "intervalMs"]);
const BUTTON_STATE_STYLE_KEYS = new Set([
  "label",
  "badge",
  "icon",
  "color",
  "active",
]);
const MIN_BUTTON_PROBE_INTERVAL_MS = 1_000;
const MAX_BUTTON_PROBE_INTERVAL_MS = 300_000;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_GRID_WEIGHTS = 24;
const MIN_GRID_WEIGHT = 0.1;
const MAX_GRID_WEIGHT = 20;
const MAX_MACRO_STEPS = 32;
const MAX_MACRO_DELAY_MS = 30_000;
const MAX_OPTIONS_DEPTH = 16;

function validateAcyclicJsonValue(
  value: unknown,
  path: string,
  errors: string[],
  ancestors: Set<object>,
  depth: number,
): boolean {
  if (depth > MAX_OPTIONS_DEPTH) {
    errors.push(`${path} exceeds maximum nesting depth (${MAX_OPTIONS_DEPTH})`);
    return false;
  }

  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      errors.push(`${path} must be a finite number`);
      return false;
    }
    return true;
  }

  if (typeof value !== "object") {
    errors.push(`${path} must be a JSON-serializable value`);
    return false;
  }

  if (ancestors.has(value)) {
    errors.push(`${path} contains a circular reference`);
    return false;
  }

  if (Array.isArray(value)) {
    ancestors.add(value);
    let ok = true;
    for (let i = 0; i < value.length; i++) {
      if (
        !validateAcyclicJsonValue(
          value[i],
          `${path}[${i}]`,
          errors,
          ancestors,
          depth + 1,
        )
      ) {
        ok = false;
      }
    }
    ancestors.delete(value);
    return ok;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    errors.push(`${path} must be a plain JSON-serializable object`);
    return false;
  }

  ancestors.add(value);
  let ok = true;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (child === undefined) continue;
    if (
      !validateAcyclicJsonValue(
        child,
        `${path}.${key}`,
        errors,
        ancestors,
        depth + 1,
      )
    ) {
      ok = false;
    }
  }
  ancestors.delete(value);
  return ok;
}

export const validateSystemClockOptions: WidgetOptionValidator = (
  options,
  path,
): string[] => {
  const errors: string[] = [];

  if (options.timeZone !== undefined) {
    if (
      typeof options.timeZone !== "string" ||
      options.timeZone.trim().length === 0
    ) {
      errors.push(`${path}.timeZone must be a non-empty IANA timeZone string`);
    } else {
      try {
        new Intl.DateTimeFormat(undefined, {
          timeZone: options.timeZone.trim(),
        });
      } catch {
        errors.push(
          `${path}.timeZone "${options.timeZone}" is not a valid IANA time zone`,
        );
      }
    }
  }

  if (options.locale !== undefined) {
    if (
      typeof options.locale !== "string" ||
      options.locale.trim().length === 0
    ) {
      errors.push(`${path}.locale must be a non-empty BCP 47 locale string`);
    } else {
      try {
        Intl.getCanonicalLocales(options.locale.trim());
        new Intl.DateTimeFormat(options.locale.trim());
      } catch {
        errors.push(
          `${path}.locale "${options.locale}" is not a valid BCP 47 locale`,
        );
      }
    }
  }

  return errors;
};

export const DEFAULT_WIDGET_OPTION_VALIDATORS: Readonly<
  Record<WidgetType, WidgetOptionValidator>
> = {
  "system-clock": validateSystemClockOptions,
};

function validateGridWeights(
  raw: unknown,
  fieldPath: string,
  errors: string[],
): number[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_GRID_WEIGHTS) {
    errors.push(
      `${fieldPath} must be a non-empty array of 1 to ${MAX_GRID_WEIGHTS} numbers`,
    );
    return undefined;
  }

  const weights: number[] = [];
  let valid = true;
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (
      typeof w !== "number" ||
      !Number.isFinite(w) ||
      w < MIN_GRID_WEIGHT ||
      w > MAX_GRID_WEIGHT
    ) {
      errors.push(
        `${fieldPath}[${i}] must be a finite number between ${MIN_GRID_WEIGHT} and ${MAX_GRID_WEIGHT}`,
      );
      valid = false;
    } else {
      weights.push(w);
    }
  }

  return valid ? weights : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown, max = 100): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= max
  );
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  prefix: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}: unknown key "${key}"`);
    }
  }
}

function validateAtomicAction(
  raw: unknown,
  prefix: string,
  errors: string[],
): AtomicAction | null {
  if (!isPlainObject(raw)) {
    errors.push(`${prefix} must be an object`);
    return null;
  }

  const kind = raw.kind;
  switch (kind) {
    case "hyprctl": {
      if (
        !Array.isArray(raw.args) ||
        raw.args.length === 0 ||
        !raw.args.every((a) => typeof a === "string" && a.length > 0)
      ) {
        errors.push(`${prefix}.args must be a non-empty array of strings`);
        return null;
      }
      return { kind: "hyprctl", args: [...raw.args] };
    }
    case "key": {
      if (typeof raw.keys === "string" && raw.keys.length > 0) {
        return { kind: "key", keys: raw.keys };
      }
      if (
        Array.isArray(raw.keys) &&
        raw.keys.length > 0 &&
        raw.keys.every((k): k is string => typeof k === "string" && k.length > 0)
      ) {
        return { kind: "key", keys: [...raw.keys] };
      }
      errors.push(
        `${prefix}.keys must be a non-empty string or array of strings`,
      );
      return null;
    }
    case "shell": {
      if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
        errors.push(`${prefix}.command must be a non-empty string`);
        return null;
      }
      return { kind: "shell", command: raw.command };
    }
    case "workspace.focus":
    case "workspace.moveActive": {
      const ws = raw.workspace;
      const validWs =
        (typeof ws === "number" && Number.isInteger(ws) && ws >= 1) ||
        (typeof ws === "string" && ws.trim().length > 0);
      if (!validWs) {
        errors.push(
          `${prefix}.workspace must be a positive integer or non-empty string`,
        );
        return null;
      }
      return { kind, workspace: ws };
    }
    default:
      errors.push(`${prefix}.kind has unsupported value "${String(kind)}"`);
      return null;
  }
}

function validateDesktopAction(
  raw: unknown,
  prefix: string,
  errors: string[],
): DesktopAction | null {
  if (!isPlainObject(raw)) {
    errors.push(`${prefix} must be an object`);
    return null;
  }

  if (raw.kind === "macro") {
    if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
      errors.push(`${prefix}.steps must be a non-empty array`);
      return null;
    }
    if (raw.steps.length > MAX_MACRO_STEPS) {
      errors.push(
        `${prefix}.steps must contain at most ${MAX_MACRO_STEPS} steps`,
      );
      return null;
    }
    if (
      raw.continueOnError !== undefined &&
      typeof raw.continueOnError !== "boolean"
    ) {
      errors.push(`${prefix}.continueOnError must be a boolean`);
    }

    const steps: MacroStep[] = [];
    for (let i = 0; i < raw.steps.length; i++) {
      const stepRaw = raw.steps[i];
      const stepPrefix = `${prefix}.steps[${i}]`;
      if (!isPlainObject(stepRaw)) {
        errors.push(`${stepPrefix} must be an object`);
        continue;
      }
      const atomic = validateAtomicAction(stepRaw, stepPrefix, errors);
      if (!atomic) continue;

      const step: MacroStep = { ...atomic };
      if (stepRaw.delay !== undefined) {
        if (
          typeof stepRaw.delay !== "number" ||
          !Number.isFinite(stepRaw.delay) ||
          stepRaw.delay < 0 ||
          stepRaw.delay > MAX_MACRO_DELAY_MS
        ) {
          errors.push(
            `${stepPrefix}.delay must be a number between 0 and ${MAX_MACRO_DELAY_MS}`,
          );
        } else {
          step.delay = stepRaw.delay;
        }
      }
      steps.push(step);
    }

    return {
      kind: "macro",
      steps,
      ...(raw.continueOnError !== undefined
        ? { continueOnError: Boolean(raw.continueOnError) }
        : {}),
    };
  }

  return validateAtomicAction(raw, prefix, errors);
}

function validatePlacement(
  raw: unknown,
  prefix: string,
  errors: string[],
): WidgetPlacement | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${prefix} must be an object`);
    return undefined;
  }

  checkUnknownKeys(raw, PLACEMENT_KEYS, prefix, errors);
  const placement: WidgetPlacement = {};

  for (const field of ["col", "row", "colSpan", "rowSpan"] as const) {
    const val = raw[field];
    if (val !== undefined) {
      if (!isPositiveInt(val, 24)) {
        errors.push(`${prefix}.${field} must be an integer between 1 and 24`);
      } else {
        placement[field] = val;
      }
    }
  }

  return placement;
}

function validateWidgets(
  raw: unknown,
  errors: string[],
  widgetOptionValidators: Readonly<Record<WidgetType, WidgetOptionValidator>>,
): WidgetConfig[] {
  if (!Array.isArray(raw)) {
    errors.push("widgets must be an array");
    return [];
  }

  const seenIds = new Set<string>();
  const widgets: WidgetConfig[] = [];

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const prefix = `widgets[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }

    checkUnknownKeys(entry, WIDGET_KEYS, prefix, errors);

    if (typeof entry.id !== "string" || !SAFE_ID_RE.test(entry.id)) {
      errors.push(
        `${prefix}.id must be a lowercase kebab-case identifier (e.g. "system-clock")`,
      );
      continue;
    }

    if (seenIds.has(entry.id)) {
      errors.push(`${prefix}.id "${entry.id}" is duplicated`);
      continue;
    }
    seenIds.add(entry.id);

    const widget: WidgetConfig = { id: entry.id };

    let typeValid = true;
    if (entry.type !== undefined) {
      if (typeof entry.type !== "string" || !SAFE_ID_RE.test(entry.type)) {
        errors.push(
          `${prefix}.type must be a lowercase kebab-case identifier (e.g. "system-clock")`,
        );
        typeValid = false;
      } else {
        widget.type = entry.type;
      }
    }

    if (entry.title !== undefined) {
      if (typeof entry.title !== "string" || entry.title.trim().length === 0) {
        errors.push(`${prefix}.title must be a non-empty string`);
      } else {
        widget.title = entry.title;
      }
    }

    if (entry.enabled !== undefined) {
      if (typeof entry.enabled !== "boolean") {
        errors.push(`${prefix}.enabled must be a boolean`);
      } else {
        widget.enabled = entry.enabled;
      }
    } else {
      widget.enabled = true;
    }

    if (entry.surface !== undefined) {
      if (
        typeof entry.surface !== "string" ||
        !(VALID_WIDGET_SURFACES as readonly string[]).includes(entry.surface)
      ) {
        errors.push(
          `${prefix}.surface must be one of: ${VALID_WIDGET_SURFACES.join(", ")} (got "${String(entry.surface)}")`,
        );
      } else {
        widget.surface = entry.surface as WidgetSurface;
      }
    }

    const placement = validatePlacement(
      entry.placement,
      `${prefix}.placement`,
      errors,
    );
    if (placement) {
      widget.placement = placement;
    }

    if (entry.options !== undefined) {
      if (!isPlainObject(entry.options)) {
        errors.push(`${prefix}.options must be an object`);
      } else {
        const optionsPrefix = `${prefix}.options`;
        const isAcyclic = validateAcyclicJsonValue(
          entry.options,
          optionsPrefix,
          errors,
          new Set<object>(),
          0,
        );
        if (isAcyclic) {
          if (typeValid) {
            const widgetType = resolveWidgetType(widget);
            const validator = widgetOptionValidators[widgetType];
            if (validator) {
              errors.push(...validator(entry.options, optionsPrefix));
            }
          }
          widget.options = JSON.parse(
            JSON.stringify(entry.options),
          ) as Record<string, unknown>;
        }
      }
    }

    widgets.push(widget);
  }

  return widgets;
}

function validateMacropad(
  raw: unknown,
  errors: string[],
): MacropadConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push("macropad must be an object");
    return undefined;
  }

  checkUnknownKeys(raw, MACROPAD_KEYS, "macropad", errors);

  let columns: number | undefined;
  if (raw.columns !== undefined) {
    if (!isPositiveInt(raw.columns, 12)) {
      errors.push("macropad.columns must be an integer between 1 and 12");
    } else {
      columns = raw.columns;
    }
  }

  if (!Array.isArray(raw.buttons)) {
    errors.push("macropad.buttons must be an array");
    return undefined;
  }

  const seenButtonIds = new Set<string>();
  const buttons: MacropadButtonConfig[] = [];

  for (let i = 0; i < raw.buttons.length; i++) {
    const entry = raw.buttons[i];
    const prefix = `macropad.buttons[${i}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }

    checkUnknownKeys(entry, BUTTON_KEYS, prefix, errors);

    if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
      errors.push(`${prefix}.id must be a non-empty string`);
      continue;
    }
    if (seenButtonIds.has(entry.id)) {
      errors.push(`${prefix}.id "${entry.id}" is duplicated`);
      continue;
    }
    seenButtonIds.add(entry.id);

    if (typeof entry.label !== "string" || entry.label.trim().length === 0) {
      errors.push(`${prefix}.label must be a non-empty string`);
      continue;
    }

    const action = validateDesktopAction(
      entry.action,
      `${prefix}.action`,
      errors,
    );
    if (!action) continue;

    const btn: MacropadButtonConfig = {
      id: entry.id,
      label: entry.label,
      action,
    };

    if (entry.badge !== undefined) {
      if (typeof entry.badge !== "string") {
        errors.push(`${prefix}.badge must be a string`);
      } else {
        const trimmedBadge = entry.badge.trim();
        if (trimmedBadge.length === 0 || trimmedBadge.length > 12) {
          errors.push(`${prefix}.badge must be between 1 and 12 characters`);
        } else {
          btn.badge = trimmedBadge;
        }
      }
    }

    if (entry.icon !== undefined) {
      if (typeof entry.icon !== "string") {
        errors.push(`${prefix}.icon must be a string`);
      } else {
        btn.icon = entry.icon;
      }
    }

    if (entry.color !== undefined) {
      if (typeof entry.color !== "string") {
        errors.push(`${prefix}.color must be a string`);
      } else {
        btn.color = entry.color;
      }
    }

    for (const field of ["colSpan", "rowSpan"] as const) {
      const val = entry[field];
      if (val !== undefined) {
        if (!isPositiveInt(val, 12)) {
          errors.push(`${prefix}.${field} must be an integer between 1 and 12`);
        } else {
          btn[field] = val;
        }
      }
    }

    if (entry.probe !== undefined) {
      const probe = validateMacropadButtonProbe(
        entry.probe,
        `${prefix}.probe`,
        errors,
      );
      if (probe) {
        btn.probe = probe;
      }
    }

    if (entry.states !== undefined) {
      const states = validateMacropadButtonStates(
        entry.states,
        `${prefix}.states`,
        errors,
      );
      if (states) {
        btn.states = states;
      }
    }

    buttons.push(btn);
  }

  return {
    ...(columns !== undefined ? { columns } : {}),
    buttons,
  };
}

function validateMacropadButtonProbe(
  raw: unknown,
  path: string,
  errors: string[],
): MacropadButtonProbe | undefined {
  if (!isPlainObject(raw)) {
    errors.push(`${path} must be an object`);
    return undefined;
  }

  checkUnknownKeys(raw, BUTTON_PROBE_KEYS, path, errors);

  let intervalMs: number | undefined;
  if (raw.intervalMs !== undefined) {
    if (
      typeof raw.intervalMs !== "number" ||
      !Number.isFinite(raw.intervalMs) ||
      raw.intervalMs < MIN_BUTTON_PROBE_INTERVAL_MS ||
      raw.intervalMs > MAX_BUTTON_PROBE_INTERVAL_MS
    ) {
      errors.push(
        `${path}.intervalMs must be a number between ${MIN_BUTTON_PROBE_INTERVAL_MS} and ${MAX_BUTTON_PROBE_INTERVAL_MS}`,
      );
    } else {
      intervalMs = Math.round(raw.intervalMs);
    }
  }

  if (raw.kind === "shell") {
    if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
      errors.push(`${path}.command must be a non-empty string`);
      return undefined;
    }
    return {
      kind: "shell",
      command: raw.command,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
    };
  }

  if (raw.kind === "file") {
    if (typeof raw.path !== "string" || raw.path.trim().length === 0) {
      errors.push(`${path}.path must be a non-empty string`);
      return undefined;
    }
    return {
      kind: "file",
      path: raw.path.trim(),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
    };
  }

  errors.push(`${path}.kind must be "shell" or "file"`);
  return undefined;
}

function validateMacropadButtonStates(
  raw: unknown,
  path: string,
  errors: string[],
): Record<string, MacropadButtonStateStyle> | undefined {
  if (!isPlainObject(raw)) {
    errors.push(`${path} must be an object mapping state names to button styles`);
    return undefined;
  }

  const states: Record<string, MacropadButtonStateStyle> = {};
  for (const [stateKey, value] of Object.entries(raw)) {
    const keyPath = `${path}.${stateKey}`;
    if (stateKey.trim().length === 0 || stateKey.length > 32) {
      errors.push(`${keyPath} state key must be between 1 and 32 characters`);
      continue;
    }
    if (!isPlainObject(value)) {
      errors.push(`${keyPath} must be an object`);
      continue;
    }
    checkUnknownKeys(value, BUTTON_STATE_STYLE_KEYS, keyPath, errors);

    const style: MacropadButtonStateStyle = {};
    if (value.label !== undefined) {
      if (typeof value.label !== "string" || value.label.trim().length === 0) {
        errors.push(`${keyPath}.label must be a non-empty string`);
      } else {
        style.label = value.label;
      }
    }
    if (value.badge !== undefined) {
      if (typeof value.badge !== "string") {
        errors.push(`${keyPath}.badge must be a string`);
      } else {
        const trimmed = value.badge.trim();
        if (trimmed.length === 0 || trimmed.length > 12) {
          errors.push(`${keyPath}.badge must be between 1 and 12 characters`);
        } else {
          style.badge = trimmed;
        }
      }
    }
    if (value.icon !== undefined) {
      if (typeof value.icon !== "string") {
        errors.push(`${keyPath}.icon must be a string`);
      } else {
        style.icon = value.icon;
      }
    }
    if (value.color !== undefined) {
      if (typeof value.color !== "string") {
        errors.push(`${keyPath}.color must be a string`);
      } else {
        style.color = value.color;
      }
    }
    if (value.active !== undefined) {
      if (typeof value.active !== "boolean") {
        errors.push(`${keyPath}.active must be a boolean`);
      } else {
        style.active = value.active;
      }
    }

    states[stateKey] = style;
  }

  return states;
}

export function validateDeckConfig(
  raw: unknown,
  widgetOptionValidators?: Readonly<Record<WidgetType, WidgetOptionValidator>>,
): { ok: true; config: DeckConfig } | { ok: false; details: string[] } {
  const errors: string[] = [];
  const mergedValidators: Readonly<Record<WidgetType, WidgetOptionValidator>> =
    widgetOptionValidators
      ? { ...DEFAULT_WIDGET_OPTION_VALIDATORS, ...widgetOptionValidators }
      : DEFAULT_WIDGET_OPTION_VALIDATORS;

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      details: ["Deck Config root must be a YAML mapping/object"],
    };
  }

  checkUnknownKeys(raw, TOP_LEVEL_KEYS, "root", errors);

  let face: FaceId = "airport";
  if (raw.face !== undefined) {
    if (
      typeof raw.face !== "string" ||
      !(VALID_FACES as readonly string[]).includes(raw.face)
    ) {
      errors.push(
        `face must be one of: ${VALID_FACES.join(", ")} (got "${String(raw.face)}")`,
      );
    } else {
      face = raw.face as FaceId;
    }
  }

  let grid: GridConfig = { columns: 2, gap: 12 };
  if (raw.grid !== undefined) {
    if (!isPlainObject(raw.grid)) {
      errors.push("grid must be an object");
    } else {
      checkUnknownKeys(raw.grid, GRID_KEYS, "grid", errors);
      if (!isPositiveInt(raw.grid.columns, 12)) {
        errors.push("grid.columns must be an integer between 1 and 12");
      } else {
        grid = { columns: raw.grid.columns };
      }

      if (raw.grid.rows !== undefined) {
        if (!isPositiveInt(raw.grid.rows, 12)) {
          errors.push("grid.rows must be an integer between 1 and 12");
        } else {
          grid.rows = raw.grid.rows;
        }
      }

      if (raw.grid.gap !== undefined) {
        if (
          typeof raw.grid.gap !== "number" ||
          !Number.isFinite(raw.grid.gap) ||
          raw.grid.gap < 0 ||
          raw.grid.gap > 64
        ) {
          errors.push("grid.gap must be a number between 0 and 64");
        } else {
          grid.gap = raw.grid.gap;
        }
      }

      const rowWeights = validateGridWeights(
        raw.grid.rowWeights,
        "grid.rowWeights",
        errors,
      );
      if (rowWeights !== undefined) {
        grid.rowWeights = rowWeights;
      }

      const colWeights = validateGridWeights(
        raw.grid.colWeights,
        "grid.colWeights",
        errors,
      );
      if (colWeights !== undefined) {
        grid.colWeights = colWeights;
      }
    }
  }

  const widgets = validateWidgets(raw.widgets, errors, mergedValidators);
  const macropad = validateMacropad(raw.macropad, errors);

  if (errors.length > 0) {
    return { ok: false, details: errors };
  }

  return {
    ok: true,
    config: {
      face,
      grid,
      widgets,
      ...(macropad ? { macropad } : {}),
    },
  };
}

export function resolveDeckConfigPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  const envPath = process.env.OMASLATE_CONFIG;
  if (envPath && envPath.trim().length > 0) {
    return resolve(envPath);
  }
  return join(homedir(), ".config", "omaslate", "config.yaml");
}

export class DeckConfigModule {
  public readonly configPath: string;
  private readonly seedPath: string;
  private readonly debounceMs: number;
  private readonly homeDir: string | undefined;
  private widgetOptionValidators: Record<WidgetType, WidgetOptionValidator>;

  private lastValidConfig: DeckConfig;
  private currentError: ConfigError | null = null;
  private onChange: ((snapshot: DeckConfigSnapshot) => void) | null = null;
  private readonly listeners = new Set<(snapshot: DeckConfigSnapshot) => void>();
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DeckConfigOptions = {}) {
    this.configPath = resolveDeckConfigPath(options.configPath);
    this.seedPath = options.seedPath
      ? resolve(options.seedPath)
      : DEFAULT_SEED_PATH;
    this.debounceMs = options.debounceMs ?? 120;
    this.homeDir = options.homeDir;
    this.widgetOptionValidators = {
      ...DEFAULT_WIDGET_OPTION_VALIDATORS,
      ...options.widgetOptionValidators,
    };
    this.lastValidConfig = this.loadFallbackSeedConfig();

    this.ensureSeeded();
    this.loadFromDisk(false);
  }

  public setWidgetOptionValidators(
    validators: Readonly<Record<WidgetType, WidgetOptionValidator>>,
  ): void {
    this.widgetOptionValidators = {
      ...DEFAULT_WIDGET_OPTION_VALIDATORS,
      ...validators,
    };
    this.loadFromDisk(false);
  }

  public snapshot(): DeckConfigSnapshot {
    return {
      config: structuredClone(this.lastValidConfig),
      error: this.currentError ? structuredClone(this.currentError) : null,
    };
  }

  public getConfig(): DeckConfig {
    return structuredClone(this.lastValidConfig);
  }

  public reload(): DeckConfigSnapshot {
    this.loadFromDisk(true);
    return this.snapshot();
  }

  public subscribe(listener: (snapshot: DeckConfigSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public start(onChange: (snapshot: DeckConfigSnapshot) => void): void {
    this.onChange = onChange;
    if (this.watcher) return;

    const dir = dirname(this.configPath);
    const targetFile = basename(this.configPath);
    mkdirSync(dir, { recursive: true });

    try {
      this.watcher = watch(dir, (_eventType, filename) => {
        if (filename && filename.toString() !== targetFile) return;
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          this.reload();
        }, this.debounceMs);
      });
      this.watcher.on("error", () => {});
    } catch {
      this.watcher = null;
    }
  }

  public stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    this.onChange = null;
  }

  private ensureSeeded(): void {
    if (existsSync(this.configPath)) return;
    mkdirSync(dirname(this.configPath), { recursive: true });
    if (existsSync(this.seedPath)) {
      copyFileSync(this.seedPath, this.configPath);
    }
  }

  private loadFallbackSeedConfig(): DeckConfig {
    try {
      if (existsSync(this.seedPath)) {
        const raw = Bun.YAML.parse(readFileSync(this.seedPath, "utf8"));
        const validated = validateDeckConfig(raw, this.widgetOptionValidators);
        if (validated.ok) return validated.config;
      }
    } catch {
      // Fall back to built-in config below.
    }
    return structuredClone(BUILTIN_FALLBACK_CONFIG);
  }

  private loadFromDisk(notify: boolean): void {
    const redactedPath = redactHomePath(this.configPath, this.homeDir);
    let content: string;
    try {
      content = readFileSync(this.configPath, "utf8");
    } catch (err) {
      this.currentError = {
        message: redactHomePath(
          `Failed to read Deck Config: ${err instanceof Error ? err.message : String(err)}`,
          this.homeDir,
        ),
        path: redactedPath,
        timestamp: new Date().toISOString(),
      };
      if (notify) this.emitChange();
      return;
    }

    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(content);
    } catch (err) {
      this.currentError = {
        message: redactHomePath(
          `YAML syntax error: ${err instanceof Error ? err.message : String(err)}`,
          this.homeDir,
        ),
        path: redactedPath,
        timestamp: new Date().toISOString(),
      };
      if (notify) this.emitChange();
      return;
    }

    const validated = validateDeckConfig(parsed, this.widgetOptionValidators);
    if (!validated.ok) {
      this.currentError = {
        message: `Deck Config validation failed (${validated.details.length} issue${validated.details.length === 1 ? "" : "s"})`,
        path: redactedPath,
        details: validated.details.map((d) => redactHomePath(d, this.homeDir)),
        timestamp: new Date().toISOString(),
      };
      if (notify) this.emitChange();
      return;
    }

    this.lastValidConfig = validated.config;
    this.currentError = null;
    if (notify) this.emitChange();
  }

  private emitChange(): void {
    if (this.onChange) {
      this.onChange(this.snapshot());
    }
    for (const listener of this.listeners) {
      listener(this.snapshot());
    }
  }
}
