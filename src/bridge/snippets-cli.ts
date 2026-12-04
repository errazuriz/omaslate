import type { ActionResult, SnippetItem } from "../shared/types.ts";
import {
  ActionExecutor,
  createBunCommandRunner,
  type CommandResult,
  type RunCommand,
  type SleepFn,
} from "./action-executor.ts";
import { PasteEngine, type PasteOptions } from "./paste-engine.ts";
import {
  SnippetsConfigModule,
  type SnippetsConfigSnapshot,
} from "./snippets-config.ts";

export const WALKER_PLACEHOLDER = "Prompt snippets...";

const MAX_PREVIEW_LENGTH = 96;

export interface PasteEngineLike {
  paste(text: string, options?: PasteOptions): Promise<ActionResult>;
}

export interface LoadedSnippets extends SnippetsConfigSnapshot {
  configPath: string;
}

export interface SnippetsCliDeps {
  runCommand?: RunCommand;
  pasteEngine?: PasteEngineLike;
  loadSnippets?: (configPath?: string) => LoadedSnippets;
  sleep?: SleepFn;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  placeholder?: string;
}

interface ParsedCliArgs {
  mode: "walker" | "list" | "paste" | "help";
  configPath?: string;
  pasteId?: string;
  autoEnter?: boolean;
}

type ParseCliResult =
  | { ok: true; args: ParsedCliArgs }
  | { ok: false; message: string };

const USAGE_TEXT = [
  "Usage: omaslate-snippets [options]",
  "",
  "Options:",
  "  --list, -l           Print formatted prompt snippets to stdout",
  "  --paste <id>         Paste snippet by ID directly via PasteEngine",
  "  --enter              Force sending Return after pasting",
  "  --no-enter           Force not sending Return after pasting",
  "  --config <path>      Override snippets YAML path",
  "  --help, -h           Show this help message",
  "",
].join("\n");

function normalizeInlineLabel(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[ ]+/g, " ")
    .trim();
}

function formatSnippetPreview(text: string): string {
  const segments = text
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(/\t+/g, " ").replace(/[ ]+/g, " ").trim())
    .filter((line) => line.length > 0);

  const normalized =
    segments.length > 0
      ? segments.join(" ⏎ ")
      : text.replace(/\s+/g, " ").trim();

  const chars = Array.from(normalized);
  if (chars.length <= MAX_PREVIEW_LENGTH) {
    return normalized;
  }
  return `${chars.slice(0, MAX_PREVIEW_LENGTH - 1).join("")}…`;
}

/**
 * Formats snippets into unique single-line entries suitable for `walker --dmenu`.
 * Embedded newlines are normalized to ` ⏎ `, and duplicate formatted lines are
 * disambiguated deterministically using the snippet's unique `id`.
 */
export function formatWalkerMenuLines(snippets: SnippetItem[]): string[] {
  if (snippets.length === 0) {
    return [];
  }

  const baseLines = snippets.map((snippet) => {
    const label = normalizeInlineLabel(snippet.label);
    const preview = formatSnippetPreview(snippet.text);
    const category = snippet.category
      ? normalizeInlineLabel(snippet.category)
      : "";
    return category.length > 0
      ? `[${category}] ${label} — ${preview}`
      : `${label} — ${preview}`;
  });

  const baseCounts = new Map<string, number>();
  for (const line of baseLines) {
    baseCounts.set(line, (baseCounts.get(line) ?? 0) + 1);
  }

  const result: string[] = [];
  const used = new Set<string>();

  for (let i = 0; i < snippets.length; i++) {
    const snippet = snippets[i]!;
    const base = baseLines[i]!;
    let candidate =
      (baseCounts.get(base) ?? 0) > 1
        ? `${base} (${normalizeInlineLabel(snippet.id)})`
        : base;

    if (used.has(candidate)) {
      let suffix = i + 1;
      while (used.has(`${candidate} #${suffix}`)) {
        suffix += 1;
      }
      candidate = `${candidate} #${suffix}`;
    }

    used.add(candidate);
    result.push(candidate);
  }

  return result;
}

/**
 * Resolves a line returned by `walker --dmenu` back to its exact `SnippetItem`,
 * returning `null` for empty/cancelled or unrecognized selections.
 */
export function matchWalkerSelection(
  selection: string,
  snippets: SnippetItem[],
  lines: string[],
): SnippetItem | null {
  if (snippets.length === 0 || lines.length === 0) {
    return null;
  }

  const stripped = selection.replace(/[\r\n]+$/, "");
  if (stripped.trim().length === 0) {
    return null;
  }

  const limit = Math.min(snippets.length, lines.length);
  for (let i = 0; i < limit; i++) {
    if (lines[i] === stripped) {
      return snippets[i]!;
    }
  }

  const trimmed = stripped.trim();
  for (let i = 0; i < limit; i++) {
    if (lines[i]!.trim() === trimmed) {
      return snippets[i]!;
    }
  }

  return null;
}

function parseCliArgs(argv: string[]): ParseCliResult {
  let listMode = false;
  let pasteId: string | undefined;
  let configPath: string | undefined;
  let autoEnter: boolean | undefined;
  let helpMode = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (arg === "--help" || arg === "-h") {
      helpMode = true;
      continue;
    }

    if (arg === "--list" || arg === "-l") {
      listMode = true;
      continue;
    }

    if (arg === "--enter") {
      if (autoEnter === false) {
        return {
          ok: false,
          message: "Cannot combine --enter and --no-enter",
        };
      }
      autoEnter = true;
      continue;
    }

    if (arg === "--no-enter") {
      if (autoEnter === true) {
        return {
          ok: false,
          message: "Cannot combine --enter and --no-enter",
        };
      }
      autoEnter = false;
      continue;
    }

    if (arg === "--config" || arg.startsWith("--config=")) {
      let value: string | undefined;
      if (arg === "--config") {
        value = argv[i + 1];
        i += 1;
      } else {
        value = arg.slice("--config=".length);
      }
      if (!value || value.trim().length === 0 || value.startsWith("-")) {
        return { ok: false, message: "--config requires a file path" };
      }
      configPath = value;
      continue;
    }

    if (arg === "--paste" || arg.startsWith("--paste=")) {
      let value: string | undefined;
      if (arg === "--paste") {
        value = argv[i + 1];
        i += 1;
      } else {
        value = arg.slice("--paste=".length);
      }
      if (!value || value.trim().length === 0 || value.startsWith("-")) {
        return { ok: false, message: "--paste requires a snippet ID" };
      }
      pasteId = value;
      continue;
    }

    return { ok: false, message: `Unknown argument: "${arg}"` };
  }

  if (helpMode) {
    return { ok: true, args: { mode: "help" } };
  }

  if (listMode && pasteId !== undefined) {
    return {
      ok: false,
      message: "Cannot combine --list and --paste",
    };
  }

  const mode = listMode
    ? "list"
    : pasteId !== undefined
      ? "paste"
      : "walker";

  return {
    ok: true,
    args: {
      mode,
      ...(configPath !== undefined ? { configPath } : {}),
      ...(pasteId !== undefined ? { pasteId } : {}),
      ...(autoEnter !== undefined ? { autoEnter } : {}),
    },
  };
}

function defaultLoadSnippets(configPath?: string): LoadedSnippets {
  const mod = new SnippetsConfigModule({
    ...(configPath !== undefined ? { configPath } : {}),
  });
  return {
    ...mod.snapshot(),
    configPath: mod.configPath,
  };
}

function resolvePasteEngine(deps: SnippetsCliDeps): PasteEngineLike {
  if (deps.pasteEngine) {
    return deps.pasteEngine;
  }
  const cmdRunner = deps.runCommand ?? createBunCommandRunner();
  const actionExecutor = new ActionExecutor({
    runCommand: cmdRunner,
    ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
  });
  return new PasteEngine({
    runCommand: cmdRunner,
    actionExecutor,
    ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
  });
}

function formatWalkerError(res: CommandResult): string {
  const detail = res.stderr.trim() || res.stdout.trim();
  if (detail.length > 0) {
    return `walker failed (exit ${res.exitCode}): ${detail}`;
  }
  return `walker failed with exit code ${res.exitCode}`;
}

export async function runSnippetsCli(
  argv: string[],
  deps: SnippetsCliDeps = {},
): Promise<number> {
  const writeStdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const writeStderr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    writeStderr(`[omaslate-snippets] Error: ${parsed.message}\n`);
    writeStderr(USAGE_TEXT);
    return 1;
  }

  if (parsed.args.mode === "help") {
    writeStdout(USAGE_TEXT);
    return 0;
  }

  const loadSnippets = deps.loadSnippets ?? defaultLoadSnippets;
  const loaded = loadSnippets(parsed.args.configPath);
  const snippets = loaded.config.snippets;

  if (loaded.error) {
    writeStderr(
      `[omaslate-snippets] Warning: ${loaded.error.message} (${loaded.configPath})\n`,
    );
    if (snippets.length === 0) {
      return 1;
    }
  }

  if (parsed.args.mode === "list") {
    const lines = formatWalkerMenuLines(snippets);
    if (lines.length > 0) {
      writeStdout(`${lines.join("\n")}\n`);
    }
    return 0;
  }

  if (parsed.args.mode === "paste") {
    const targetId = parsed.args.pasteId!;
    const snippet = snippets.find((item) => item.id === targetId);
    if (!snippet) {
      writeStderr(`[omaslate-snippets] Error: Snippet not found: "${targetId}"\n`);
      return 1;
    }

    const pasteEngine = resolvePasteEngine(deps);
    const autoEnter = parsed.args.autoEnter ?? snippet.autoEnter ?? false;
    const result = await pasteEngine.paste(snippet.text, { autoEnter });
    if (!result.ok) {
      writeStderr(
        `[omaslate-snippets] Error: ${result.message ?? result.code ?? "Paste failed"}\n`,
      );
      return 1;
    }
    return 0;
  }

  if (snippets.length === 0) {
    writeStderr(
      `[omaslate-snippets] No snippets configured in ${loaded.configPath}\n`,
    );
    return 0;
  }

  const lines = formatWalkerMenuLines(snippets);
  const placeholder = deps.placeholder ?? WALKER_PLACEHOLDER;
  const walkerRunner =
    deps.runCommand ?? createBunCommandRunner({ timeoutMs: 0 });

  let walkerRes: CommandResult;
  try {
    walkerRes = await walkerRunner(
      ["walker", "--dmenu", "--placeholder", placeholder],
      { stdin: `${lines.join("\n")}\n` },
    );
  } catch (err) {
    writeStderr(
      `[omaslate-snippets] Error: Failed to run walker: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  if (walkerRes.exitCode !== 0) {
    const isCancel =
      (walkerRes.exitCode === 1 || walkerRes.exitCode === 130) &&
      walkerRes.stdout.trim().length === 0;
    if (isCancel) {
      return 0;
    }
    writeStderr(`[omaslate-snippets] Error: ${formatWalkerError(walkerRes)}\n`);
    return 1;
  }

  if (walkerRes.stdout.trim().length === 0) {
    return 0;
  }

  const selected = matchWalkerSelection(walkerRes.stdout, snippets, lines);
  if (!selected) {
    writeStderr(
      `[omaslate-snippets] Error: No matching snippet for selection: "${walkerRes.stdout.trim()}"\n`,
    );
    return 1;
  }

  const pasteEngine = resolvePasteEngine(deps);
  const autoEnter = parsed.args.autoEnter ?? selected.autoEnter ?? false;
  const result = await pasteEngine.paste(selected.text, { autoEnter });
  if (!result.ok) {
    writeStderr(
      `[omaslate-snippets] Error: ${result.message ?? result.code ?? "Paste failed"}\n`,
    );
    return 1;
  }

  return 0;
}
