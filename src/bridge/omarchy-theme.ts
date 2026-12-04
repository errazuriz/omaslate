import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  DEFAULT_DARK_THEME,
  type OmarchyThemeState,
  type ThemeTokens,
} from "../shared/types.ts";

export interface OmarchyThemeOptions {
  themeDir?: string;
  debounceMs?: number;
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

const HEX6_RE = /^#([0-9a-fA-F]{6})$/;
const HEX3_RE = /^#([0-9a-fA-F]{3})$/;

function normalizeHex(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match6 = HEX6_RE.exec(trimmed);
  if (match6) {
    return `#${match6[1]!.toLowerCase()}`;
  }
  const match3 = HEX3_RE.exec(trimmed);
  if (match3) {
    const [r, g, b] = match3[1]!.toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return null;
}

function hexToRgb(hex: string): Rgb {
  const value = hex.slice(1);
  return {
    r: Number.parseInt(value.slice(0, 2), 16),
    g: Number.parseInt(value.slice(2, 4), 16),
    b: Number.parseInt(value.slice(4, 6), 16),
  };
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function rgbToHex({ r, g, b }: Rgb): string {
  const toHex = (c: number) => clampByte(c).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function mixHex(hexA: string, hexB: string, weightB: number): string {
  const t = Math.max(0, Math.min(1, weightB));
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  return rgbToHex({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

function channelToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return (
    0.2126 * channelToLinear(r) +
    0.7152 * channelToLinear(g) +
    0.0722 * channelToLinear(b)
  );
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function colorDistance(hexA: string, hexB: string): number {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  return Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
}

function deriveSurface(
  bg: string,
  fg: string,
  color0: string | undefined,
  isLight: boolean,
): string {
  const bgLum = relativeLuminance(bg);

  if (color0 && colorDistance(bg, color0) >= 18) {
    const c0Lum = relativeLuminance(color0);
    const movesExpectedWay = isLight ? c0Lum < bgLum : c0Lum > bgLum;
    if (movesExpectedWay) {
      let candidate = mixHex(bg, color0, isLight ? 0.24 : 0.30);
      const ratio = contrastRatio(bg, candidate);
      if (!isLight && ratio > 1.55) {
        candidate = mixHex(bg, color0, 0.20);
      } else if (isLight && ratio > 1.32) {
        candidate = mixHex(bg, color0, 0.16);
      }
      if (contrastRatio(bg, candidate) >= 1.06) {
        return candidate;
      }
    }
  }

  return mixHex(bg, fg, isLight ? 0.05 : 0.06);
}

function deriveBorder(
  bg: string,
  surface: string,
  fg: string,
  color0: string | undefined,
  color8: string | undefined,
  isLight: boolean,
): string {
  const bgLum = relativeLuminance(bg);

  if (color0 && colorDistance(bg, color0) >= 18) {
    const c0Lum = relativeLuminance(color0);
    const movesExpectedWay = isLight ? c0Lum < bgLum : c0Lum > bgLum;
    if (movesExpectedWay) {
      const candidate = mixHex(bg, color0, isLight ? 0.72 : 0.62);
      if (contrastRatio(surface, candidate) >= 1.18) {
        return candidate;
      }
    }
  }

  if (color8 && colorDistance(surface, color8) >= 18) {
    const candidate = mixHex(surface, color8, isLight ? 0.35 : 0.42);
    const ratio = contrastRatio(surface, candidate);
    if (ratio >= 1.18 && ratio <= 2.4) {
      return candidate;
    }
  }

  return mixHex(surface, fg, isLight ? 0.16 : 0.18);
}

function deriveMuted(
  bg: string,
  surface: string,
  fg: string,
  color8: string | undefined,
): string {
  const fgContrast = contrastRatio(fg, surface);

  if (color8) {
    const c8Contrast = contrastRatio(color8, surface);
    // Use ANSI color8 directly when it is both clearly legible and noticeably softer than fg.
    if (c8Contrast >= 3.5 && c8Contrast <= fgContrast * 0.85) {
      return color8;
    }
  }

  for (const weight of [0.36, 0.28, 0.20, 0.12]) {
    const candidate = mixHex(fg, bg, weight);
    if (contrastRatio(candidate, surface) >= 3.8) {
      return candidate;
    }
  }

  return mixHex(fg, bg, 0.20);
}

/**
 * Pure parser for Omarchy's `~/.config/omarchy/current/theme/colors.toml`.
 * Derives crisp, legible semantic UI tokens for both dark and light themes,
 * falling back cleanly to DEFAULT_DARK_THEME when missing or malformed.
 */
export function parseOmarchyColorsToml(
  toml: string,
  name?: string,
): OmarchyThemeState {
  if (typeof toml !== "string" || toml.trim().length === 0) {
    return structuredClone(DEFAULT_DARK_THEME);
  }

  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(toml);
  } catch {
    return structuredClone(DEFAULT_DARK_THEME);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return structuredClone(DEFAULT_DARK_THEME);
  }

  const record = parsed as Record<string, unknown>;
  const bg = normalizeHex(record.background);
  const fg = normalizeHex(record.foreground);

  if (!bg || !fg) {
    return structuredClone(DEFAULT_DARK_THEME);
  }

  const ansi: Record<string, string> = {};
  for (let i = 0; i < 16; i++) {
    const key = `color${i}`;
    const hex = normalizeHex(record[key]);
    if (hex) {
      ansi[key] = hex;
    }
  }

  const accent =
    normalizeHex(record.accent) ??
    ansi.color4 ??
    ansi.color6 ??
    DEFAULT_DARK_THEME.tokens.accent;

  const isLight = relativeLuminance(bg) >= 0.45;
  const surface = deriveSurface(bg, fg, ansi.color0, isLight);
  const border = deriveBorder(bg, surface, fg, ansi.color0, ansi.color8, isLight);
  const muted = deriveMuted(bg, surface, fg, ansi.color8);

  const tokens: ThemeTokens = {
    bg,
    surface,
    fg,
    muted,
    accent,
    border,
  };

  const resolvedName =
    typeof name === "string" && name.trim().length > 0
      ? name.trim()
      : "omarchy";

  return {
    name: resolvedName,
    tokens,
    ...(Object.keys(ansi).length > 0 ? { ansi } : {}),
    isFallback: false,
  };
}

export function resolveOmarchyThemeDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim().length > 0) {
    return resolve(explicitDir);
  }
  const envDir = process.env.OMASLATE_OMARCHY_THEME_DIR;
  if (envDir && envDir.trim().length > 0) {
    return resolve(envDir);
  }
  return join(homedir(), ".config", "omarchy", "current", "theme");
}

function readThemeName(themeDir: string): string | undefined {
  const parentDir = dirname(themeDir);
  const nameFile = join(parentDir, "theme.name");

  try {
    if (existsSync(nameFile)) {
      const content = readFileSync(nameFile, "utf8").trim();
      if (content.length > 0) return content;
    }
  } catch {
    // Ignore missing/unreadable theme.name and fall through.
  }

  try {
    const stat = lstatSync(themeDir);
    if (stat.isSymbolicLink()) {
      const targetName = basename(realpathSync(themeDir));
      if (targetName && targetName !== "theme") {
        return targetName;
      }
    }
  } catch {
    // Ignore symlink resolution errors.
  }

  return undefined;
}

export class OmarchyThemeModule {
  public readonly themeDir: string;
  private readonly debounceMs: number;

  private currentTheme: OmarchyThemeState;
  private currentKey: string;
  private onChange: ((theme: OmarchyThemeState) => void) | null = null;
  private parentWatcher: FSWatcher | null = null;
  private themeWatcher: FSWatcher | null = null;
  private watchedRealDir: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: OmarchyThemeOptions = {}) {
    this.themeDir = resolveOmarchyThemeDir(options.themeDir);
    this.debounceMs = options.debounceMs ?? 120;
    this.currentTheme = this.readThemeFromDisk();
    this.currentKey = JSON.stringify(this.currentTheme);
  }

  public snapshot(): OmarchyThemeState {
    return structuredClone(this.currentTheme);
  }

  public reload(): OmarchyThemeState {
    const next = this.readThemeFromDisk();
    const nextKey = JSON.stringify(next);
    if (nextKey !== this.currentKey) {
      this.currentTheme = next;
      this.currentKey = nextKey;
      if (this.onChange) {
        this.onChange(this.snapshot());
      }
    }
    return this.snapshot();
  }

  public start(onChange: (theme: OmarchyThemeState) => void): void {
    this.onChange = onChange;
    this.attachWatchers();
  }

  public stop(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.parentWatcher) {
      this.parentWatcher.close();
      this.parentWatcher = null;
    }
    if (this.themeWatcher) {
      this.themeWatcher.close();
      this.themeWatcher = null;
    }
    this.watchedRealDir = null;
    this.onChange = null;
  }

  private readThemeFromDisk(): OmarchyThemeState {
    const colorsPath = join(this.themeDir, "colors.toml");
    try {
      if (!existsSync(colorsPath)) {
        return structuredClone(DEFAULT_DARK_THEME);
      }
      const toml = readFileSync(colorsPath, "utf8");
      const name = readThemeName(this.themeDir);
      return parseOmarchyColorsToml(toml, name);
    } catch {
      return structuredClone(DEFAULT_DARK_THEME);
    }
  }

  private scheduleReload(reattachThemeWatcher: boolean): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (reattachThemeWatcher) {
        this.refreshThemeDirWatcher(true);
      }
      this.reload();
    }, this.debounceMs);
  }

  private attachWatchers(): void {
    const parentDir = dirname(this.themeDir);
    const themeBase = basename(this.themeDir);

    if (!this.parentWatcher && existsSync(parentDir)) {
      try {
        this.parentWatcher = watch(parentDir, (_eventType, filename) => {
          const name = filename?.toString();
          if (name && name !== themeBase && name !== "theme.name") return;
          this.scheduleReload(true);
        });
        this.parentWatcher.on("error", () => {});
      } catch {
        this.parentWatcher = null;
      }
    }

    this.refreshThemeDirWatcher(false);
  }

  private refreshThemeDirWatcher(force: boolean): void {
    let realDir: string | null = null;
    try {
      if (existsSync(this.themeDir)) {
        realDir = realpathSync(this.themeDir);
      }
    } catch {
      realDir = null;
    }

    if (!force && realDir && realDir === this.watchedRealDir && this.themeWatcher) {
      return;
    }

    if (this.themeWatcher) {
      this.themeWatcher.close();
      this.themeWatcher = null;
    }
    this.watchedRealDir = realDir;

    if (!realDir) return;

    try {
      this.themeWatcher = watch(realDir, (_eventType, filename) => {
        const name = filename?.toString();
        if (name && name !== "colors.toml") return;
        this.scheduleReload(false);
      });
      this.themeWatcher.on("error", () => {});
    } catch {
      this.themeWatcher = null;
      this.watchedRealDir = null;
    }
  }
}
