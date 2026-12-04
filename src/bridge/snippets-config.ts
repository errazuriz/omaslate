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
import type {
  ConfigError,
  SnippetItem,
  SnippetsConfig,
} from "../shared/types.ts";
import { redactHomePath } from "./path-redact.ts";

export interface SnippetsConfigSnapshot {
  config: SnippetsConfig;
  error: ConfigError | null;
}

export interface SnippetsConfigOptions {
  configPath?: string;
  seedPath?: string;
  debounceMs?: number;
  homeDir?: string;
}

export type ParseSnippetsResult =
  | { ok: true; config: SnippetsConfig }
  | { ok: false; message: string; details?: string[] };

const DEFAULT_SEED_PATH = resolve(
  import.meta.dir,
  "../../snippets.example.yaml",
);

const BUILTIN_FALLBACK_CONFIG: SnippetsConfig = {
  snippets: [],
};

const TOP_LEVEL_KEYS = new Set(["snippets"]);
const SNIPPET_KEYS = new Set(["id", "label", "text", "category", "autoEnter"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export function validateSnippetsConfig(
  raw: unknown,
): { ok: true; config: SnippetsConfig } | { ok: false; details: string[] } {
  const errors: string[] = [];

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      details: ["Snippets Config root must be a YAML mapping/object"],
    };
  }

  checkUnknownKeys(raw, TOP_LEVEL_KEYS, "root", errors);

  if (!Array.isArray(raw.snippets)) {
    errors.push("snippets must be an array");
    return { ok: false, details: errors };
  }

  const seenIds = new Set<string>();
  const snippets: SnippetItem[] = [];

  for (let i = 0; i < raw.snippets.length; i++) {
    const entry = raw.snippets[i];
    const prefix = `snippets[${i}]`;

    if (!isPlainObject(entry)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }

    checkUnknownKeys(entry, SNIPPET_KEYS, prefix, errors);

    let id: string | null = null;
    if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
      errors.push(`${prefix}.id must be a non-empty string`);
    } else if (seenIds.has(entry.id)) {
      errors.push(`${prefix}.id "${entry.id}" is duplicated`);
    } else {
      seenIds.add(entry.id);
      id = entry.id;
    }

    let label: string | null = null;
    if (typeof entry.label !== "string" || entry.label.trim().length === 0) {
      errors.push(`${prefix}.label must be a non-empty string`);
    } else {
      label = entry.label;
    }

    let text: string | null = null;
    if (typeof entry.text !== "string" || entry.text.trim().length === 0) {
      errors.push(`${prefix}.text must be a non-empty string`);
    } else {
      text = entry.text;
    }

    let category: string | undefined;
    if (entry.category !== undefined) {
      if (
        typeof entry.category !== "string" ||
        entry.category.trim().length === 0
      ) {
        errors.push(`${prefix}.category must be a non-empty string`);
      } else {
        category = entry.category.trim();
      }
    }

    let autoEnter: boolean | undefined;
    if (entry.autoEnter !== undefined) {
      if (typeof entry.autoEnter !== "boolean") {
        errors.push(`${prefix}.autoEnter must be a boolean`);
      } else {
        autoEnter = entry.autoEnter;
      }
    }

    if (id !== null && label !== null && text !== null) {
      snippets.push({
        id,
        label,
        text,
        ...(category !== undefined ? { category } : {}),
        ...(autoEnter !== undefined ? { autoEnter } : {}),
      });
    }
  }

  if (errors.length > 0) {
    return { ok: false, details: errors };
  }

  return {
    ok: true,
    config: { snippets },
  };
}

export function parseSnippetsYaml(raw: string): ParseSnippetsResult {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(raw);
  } catch (err) {
    return {
      ok: false,
      message: `YAML syntax error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const validated = validateSnippetsConfig(parsed);
  if (!validated.ok) {
    return {
      ok: false,
      message: `Snippets Config validation failed (${validated.details.length} issue${validated.details.length === 1 ? "" : "s"})`,
      details: validated.details,
    };
  }

  return { ok: true, config: validated.config };
}

export function resolveSnippetsConfigPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return resolve(explicitPath);
  }
  const envPath = process.env.OMASLATE_SNIPPETS_PATH;
  if (envPath && envPath.trim().length > 0) {
    return resolve(envPath);
  }
  return join(homedir(), ".config", "omaslate", "snippets.yaml");
}

export class SnippetsConfigModule {
  public readonly configPath: string;
  private readonly seedPath: string;
  private readonly debounceMs: number;
  private readonly homeDir: string | undefined;

  private lastValidConfig: SnippetsConfig;
  private currentError: ConfigError | null = null;
  private onChange: ((snapshot: SnippetsConfigSnapshot) => void) | null = null;
  private readonly listeners = new Set<
    (snapshot: SnippetsConfigSnapshot) => void
  >();
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SnippetsConfigOptions = {}) {
    this.configPath = resolveSnippetsConfigPath(options.configPath);
    this.seedPath = options.seedPath
      ? resolve(options.seedPath)
      : DEFAULT_SEED_PATH;
    this.debounceMs = options.debounceMs ?? 120;
    this.homeDir = options.homeDir;
    this.lastValidConfig = this.loadFallbackSeedConfig();

    this.ensureSeeded();
    this.loadFromDisk(false);
  }

  public snapshot(): SnippetsConfigSnapshot {
    return {
      config: structuredClone(this.lastValidConfig),
      error: this.currentError ? structuredClone(this.currentError) : null,
    };
  }

  public reload(): SnippetsConfigSnapshot {
    this.loadFromDisk(true);
    return this.snapshot();
  }

  public subscribe(
    listener: (snapshot: SnippetsConfigSnapshot) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public start(onChange?: (snapshot: SnippetsConfigSnapshot) => void): void {
    if (onChange) {
      this.onChange = onChange;
    }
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

  private loadFallbackSeedConfig(): SnippetsConfig {
    try {
      if (existsSync(this.seedPath)) {
        const parsed = parseSnippetsYaml(readFileSync(this.seedPath, "utf8"));
        if (parsed.ok) return parsed.config;
      }
    } catch {
      // Fall back to empty list below.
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
          `Failed to read Snippets Config: ${err instanceof Error ? err.message : String(err)}`,
          this.homeDir,
        ),
        path: redactedPath,
        timestamp: new Date().toISOString(),
      };
      if (notify) this.emitChange();
      return;
    }

    const parsed = parseSnippetsYaml(content);
    if (!parsed.ok) {
      this.currentError = {
        message: redactHomePath(parsed.message, this.homeDir),
        path: redactedPath,
        ...(parsed.details
          ? {
              details: parsed.details.map((d) =>
                redactHomePath(d, this.homeDir),
              ),
            }
          : {}),
        timestamp: new Date().toISOString(),
      };
      if (notify) this.emitChange();
      return;
    }

    this.lastValidConfig = parsed.config;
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
