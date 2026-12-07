/**
 * CLI mirror for OmaSlate Agent Canvas over the Host Bridge Unix socket.
 */

import { readFileSync } from "node:fs";
import {
  normalizeCanvasChoices,
  type CanvasBoardAction,
  type CanvasBoardRequest,
  type CanvasChoiceInput,
  type CanvasFocusRequest,
  type CanvasSetRequest,
} from "../../src/shared/canvas-protocol.ts";
import type { CanvasFormat } from "../../src/shared/types.ts";
import {
  CanvasSocketClient,
  CanvasSocketError,
  inferCanvasFormat,
  VALID_BOARD_ACTIONS,
  VALID_FORMATS,
  VALID_ZOOMS,
} from "./client.ts";

export type ParsedCanvasCliCommand =
  | { kind: "help"; socketPath?: string }
  | { kind: "status"; socketPath?: string }
  | { kind: "board"; socketPath?: string; request: CanvasBoardRequest }
  | {
      kind: "set";
      socketPath?: string;
      file: string;
      format?: CanvasFormat;
      boardId?: string;
      pageId?: string;
      title?: string;
      boardTitle?: string;
      caption?: string;
      highlight?: string[];
      zoom?: "fit" | "ids";
      sketch?: boolean;
      focus?: boolean;
      choices?: CanvasChoiceInput[];
    }
  | { kind: "focus"; socketPath?: string; request: CanvasFocusRequest }
  | {
      kind: "state";
      socketPath?: string;
      boardId?: string;
      pageId?: string;
      format: "summary" | "json";
    };

function readFlagValue(
  tokens: string[],
  index: number,
  flagName: string,
  inlineValue: string | undefined,
): { value: string; nextIndex: number } {
  if (inlineValue !== undefined) {
    if (inlineValue.length === 0) {
      throw new Error(`Flag ${flagName} requires a non-empty value`);
    }
    return { value: inlineValue, nextIndex: index };
  }
  const next = tokens[index + 1];
  if (next === undefined || next === "-h" || next.startsWith("--")) {
    throw new Error(`Flag ${flagName} requires a value`);
  }
  return { value: next, nextIndex: index + 1 };
}

function splitFlagToken(token: string): { name: string; inline?: string } {
  const eq = token.indexOf("=");
  if (eq === -1) return { name: token };
  return { name: token.slice(0, eq), inline: token.slice(eq + 1) };
}

function parseCommaList(raw: string, flagName: string): string[] {
  const items = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (items.length === 0) {
    throw new Error(`Flag ${flagName} requires at least one id`);
  }
  return items;
}

function parseCliChoiceSpec(raw: string): CanvasChoiceInput {
  const eq = raw.indexOf("=");
  if (eq === -1) {
    const label = raw.trim();
    if (label.length === 0) {
      throw new Error("Flag --choice requires a non-empty label");
    }
    return { label };
  }
  const label = raw.slice(0, eq).trim();
  const value = raw.slice(eq + 1).trim();
  if (label.length === 0) {
    throw new Error("Flag --choice requires a non-empty label before '='");
  }
  return value.length > 0 && value !== label ? { label, value } : { label };
}

function appendCliChoice(
  existing: CanvasChoiceInput[] | undefined,
  raw: string,
): CanvasChoiceInput[] {
  const next = [...(existing ?? []), parseCliChoiceSpec(raw)];
  const checked = normalizeCanvasChoices(next);
  if (!checked.ok) {
    throw new Error(checked.message);
  }
  return next;
}

interface SharedCanvasFlagState {
  boardId?: string;
  pageId?: string;
  caption?: string;
  zoom?: "fit" | "ids";
  choices?: CanvasChoiceInput[];
}

function tryParseSharedCanvasFlag(
  tokens: string[],
  index: number,
  name: string,
  inline: string | undefined,
  state: SharedCanvasFlagState,
): { matched: true; nextIndex: number } | { matched: false } {
  switch (name) {
    case "--board": {
      const res = readFlagValue(tokens, index, name, inline);
      state.boardId = res.value;
      return { matched: true, nextIndex: res.nextIndex };
    }
    case "--page": {
      const res = readFlagValue(tokens, index, name, inline);
      state.pageId = res.value;
      return { matched: true, nextIndex: res.nextIndex };
    }
    case "--caption": {
      const res = readFlagValue(tokens, index, name, inline);
      state.caption = res.value;
      return { matched: true, nextIndex: res.nextIndex };
    }
    case "--zoom": {
      const res = readFlagValue(tokens, index, name, inline);
      if (!(VALID_ZOOMS as readonly string[]).includes(res.value)) {
        throw new Error(`Invalid --zoom "${res.value}"; expected fit|ids`);
      }
      state.zoom = res.value as "fit" | "ids";
      return { matched: true, nextIndex: res.nextIndex };
    }
    case "--choice": {
      const res = readFlagValue(tokens, index, name, inline);
      state.choices = appendCliChoice(state.choices, res.value);
      return { matched: true, nextIndex: res.nextIndex };
    }
    default:
      return { matched: false };
  }
}

export function parseCanvasCliArgs(argv: string[]): ParsedCanvasCliCommand {
  let socketPath: string | undefined;
  const remaining: string[] = [];

  // Extract global --socket and detect --help / -h anywhere
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--help" || token === "-h") {
      return { kind: "help", ...(socketPath ? { socketPath } : {}) };
    }
    if (token === "--socket" || token.startsWith("--socket=")) {
      const { name, inline } = splitFlagToken(token);
      const { value, nextIndex } = readFlagValue(argv, i, name, inline);
      socketPath = value;
      i = nextIndex;
      continue;
    }
    remaining.push(token);
  }

  const cmd = remaining[0];
  if (!cmd) {
    throw new Error("Missing subcommand (try --help)");
  }
  const rest = remaining.slice(1);
  const common = socketPath !== undefined ? { socketPath } : {};

  switch (cmd) {
    case "status": {
      if (rest.length > 0) {
        throw new Error(`Unexpected argument for status: ${rest[0]}`);
      }
      return { kind: "status", ...common };
    }

    case "board": {
      const action = rest[0];
      if (
        !action ||
        !(VALID_BOARD_ACTIONS as readonly string[]).includes(action)
      ) {
        throw new Error(
          `board requires subcommand: ${VALID_BOARD_ACTIONS.join(" | ")}`,
        );
      }
      const subArgs = rest.slice(1);
      const typedAction = action as CanvasBoardAction;

      if (typedAction === "list") {
        if (subArgs.length > 0) {
          throw new Error(`Unexpected argument for board list: ${subArgs[0]}`);
        }
        return { kind: "board", ...common, request: { action: "list" } };
      }

      if (typedAction === "clear") {
        let boardId: string | undefined;
        for (const arg of subArgs) {
          if (arg.startsWith("-")) {
            throw new Error(`Unknown flag for board clear: ${arg}`);
          }
          if (boardId !== undefined) {
            throw new Error(`Unexpected argument for board clear: ${arg}`);
          }
          boardId = arg;
        }
        return {
          kind: "board",
          ...common,
          request: {
            action: "clear",
            ...(boardId !== undefined ? { boardId } : {}),
          },
        };
      }

      if (typedAction === "delete") {
        if (subArgs.length !== 1 || subArgs[0]!.startsWith("-")) {
          throw new Error("board delete requires <boardId>");
        }
        return {
          kind: "board",
          ...common,
          request: { action: "delete", boardId: subArgs[0]! },
        };
      }

      // board open <boardId> [--title "..."] [--page <pageId>] [--focus]
      let boardId: string | undefined;
      let title: string | undefined;
      let pageId: string | undefined;
      let focus: boolean | undefined;

      for (let i = 0; i < subArgs.length; i += 1) {
        const token = subArgs[i]!;
        if (token.startsWith("-")) {
          const { name, inline } = splitFlagToken(token);
          if (name === "--title") {
            const res = readFlagValue(subArgs, i, name, inline);
            title = res.value;
            i = res.nextIndex;
          } else if (name === "--page") {
            const res = readFlagValue(subArgs, i, name, inline);
            pageId = res.value;
            i = res.nextIndex;
          } else if (name === "--focus" && inline === undefined) {
            focus = true;
          } else {
            throw new Error(`Unknown flag for board open: ${token}`);
          }
        } else if (boardId === undefined) {
          boardId = token;
        } else {
          throw new Error(`Unexpected argument for board open: ${token}`);
        }
      }

      if (!boardId) {
        throw new Error("board open requires <boardId>");
      }

      return {
        kind: "board",
        ...common,
        request: {
          action: "open",
          boardId,
          ...(title !== undefined ? { title } : {}),
          ...(pageId !== undefined ? { pageId } : {}),
          ...(focus !== undefined ? { focus } : {}),
        },
      };
    }

    case "set": {
      let file: string | undefined;
      let format: CanvasFormat | undefined;
      let title: string | undefined;
      let boardTitle: string | undefined;
      let highlight: string[] | undefined;
      let sketch: boolean | undefined;
      let focus: boolean | undefined;
      const shared: SharedCanvasFlagState = {};

      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (token.startsWith("-") && token !== "-") {
          const { name, inline } = splitFlagToken(token);
          const sharedRes = tryParseSharedCanvasFlag(rest, i, name, inline, shared);
          if (sharedRes.matched) {
            i = sharedRes.nextIndex;
            continue;
          }
          switch (name) {
            case "--format": {
              const res = readFlagValue(rest, i, name, inline);
              if (!(VALID_FORMATS as readonly string[]).includes(res.value)) {
                throw new Error(
                  `Invalid --format "${res.value}"; expected ${VALID_FORMATS.join("|")}`,
                );
              }
              format = res.value as CanvasFormat;
              i = res.nextIndex;
              break;
            }
            case "--title": {
              const res = readFlagValue(rest, i, name, inline);
              title = res.value;
              i = res.nextIndex;
              break;
            }
            case "--board-title": {
              const res = readFlagValue(rest, i, name, inline);
              boardTitle = res.value;
              i = res.nextIndex;
              break;
            }
            case "--highlight": {
              const res = readFlagValue(rest, i, name, inline);
              const ids = parseCommaList(res.value, name);
              highlight = highlight ? [...highlight, ...ids] : ids;
              i = res.nextIndex;
              break;
            }
            case "--sketch": {
              if (inline !== undefined) {
                throw new Error("--sketch does not take a value");
              }
              sketch = true;
              break;
            }
            case "--focus": {
              if (inline !== undefined) {
                throw new Error("--focus does not take a value");
              }
              focus = true;
              break;
            }
            default:
              throw new Error(`Unknown flag for set: ${token}`);
          }
        } else if (file === undefined) {
          file = token;
        } else {
          throw new Error(`Unexpected argument for set: ${token}`);
        }
      }

      if (!file) {
        throw new Error("set requires <file|-> argument");
      }

      return {
        kind: "set",
        ...common,
        file,
        ...(format !== undefined ? { format } : {}),
        ...(shared.boardId !== undefined ? { boardId: shared.boardId } : {}),
        ...(shared.pageId !== undefined ? { pageId: shared.pageId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(boardTitle !== undefined ? { boardTitle } : {}),
        ...(shared.caption !== undefined ? { caption: shared.caption } : {}),
        ...(highlight !== undefined ? { highlight } : {}),
        ...(shared.zoom !== undefined ? { zoom: shared.zoom } : {}),
        ...(sketch !== undefined ? { sketch } : {}),
        ...(focus !== undefined ? { focus } : {}),
        ...(shared.choices !== undefined ? { choices: shared.choices } : {}),
      };
    }

    case "focus": {
      let ids: string[] | undefined;
      let highlight: boolean | undefined;
      let durationMs: number | undefined;
      let open: boolean | undefined;
      const shared: SharedCanvasFlagState = {};

      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (!token.startsWith("-")) {
          throw new Error(`Unexpected positional argument for focus: ${token}`);
        }
        const { name, inline } = splitFlagToken(token);
        const sharedRes = tryParseSharedCanvasFlag(rest, i, name, inline, shared);
        if (sharedRes.matched) {
          i = sharedRes.nextIndex;
          continue;
        }
        switch (name) {
          case "--ids": {
            const res = readFlagValue(rest, i, name, inline);
            const parsedIds = parseCommaList(res.value, name);
            ids = ids ? [...ids, ...parsedIds] : parsedIds;
            i = res.nextIndex;
            break;
          }
          case "--highlight": {
            if (inline !== undefined) {
              throw new Error("--highlight does not take a value");
            }
            if (highlight === false) {
              throw new Error("Cannot combine --highlight and --no-highlight");
            }
            highlight = true;
            break;
          }
          case "--no-highlight": {
            if (inline !== undefined) {
              throw new Error("--no-highlight does not take a value");
            }
            if (highlight === true) {
              throw new Error("Cannot combine --highlight and --no-highlight");
            }
            highlight = false;
            break;
          }
          case "--duration": {
            const res = readFlagValue(rest, i, name, inline);
            const ms = Number(res.value);
            if (!Number.isFinite(ms) || ms <= 0) {
              throw new Error(
                `Invalid --duration "${res.value}"; expected positive milliseconds`,
              );
            }
            durationMs = ms;
            i = res.nextIndex;
            break;
          }
          case "--open": {
            if (inline !== undefined) {
              throw new Error("--open does not take a value");
            }
            open = true;
            break;
          }
          default:
            throw new Error(`Unknown flag for focus: ${token}`);
        }
      }

      return {
        kind: "focus",
        ...common,
        request: {
          ...(shared.boardId !== undefined ? { boardId: shared.boardId } : {}),
          ...(shared.pageId !== undefined ? { pageId: shared.pageId } : {}),
          ...(ids !== undefined ? { ids } : {}),
          ...(shared.caption !== undefined ? { caption: shared.caption } : {}),
          ...(highlight !== undefined ? { highlight } : {}),
          ...(shared.zoom !== undefined ? { zoom: shared.zoom } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(open !== undefined ? { open } : {}),
          ...(shared.choices !== undefined ? { choices: shared.choices } : {}),
        },
      };
    }

    case "state": {
      let boardId: string | undefined;
      let pageId: string | undefined;
      let format: "summary" | "json" = "summary";

      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (!token.startsWith("-")) {
          throw new Error(`Unexpected positional argument for state: ${token}`);
        }
        const { name, inline } = splitFlagToken(token);
        switch (name) {
          case "--board": {
            const res = readFlagValue(rest, i, name, inline);
            boardId = res.value;
            i = res.nextIndex;
            break;
          }
          case "--page": {
            const res = readFlagValue(rest, i, name, inline);
            pageId = res.value;
            i = res.nextIndex;
            break;
          }
          case "--json": {
            if (inline !== undefined) {
              throw new Error("--json does not take a value");
            }
            format = "json";
            break;
          }
          default:
            throw new Error(`Unknown flag for state: ${token}`);
        }
      }

      return {
        kind: "state",
        ...common,
        ...(boardId !== undefined ? { boardId } : {}),
        ...(pageId !== undefined ? { pageId } : {}),
        format,
      };
    }

    default:
      throw new Error(`Unknown subcommand "${cmd}" (try --help)`);
  }
}

const CLI_USAGE = `Usage:
  omaslate-canvas                           Run MCP stdio JSON-RPC 2.0 server
  omaslate-canvas [--socket <path>] <cmd>   Run Canvas CLI mirror

Commands:
  status
  board list
  board open <boardId> [--title "..."] [--page <pageId>] [--focus]
  board clear [boardId]
  board delete <boardId>
  set <file|-> [--format mermaid|d2|svg] [--board <id>] [--page <id>]
               [--title "..."] [--board-title "..."] [--caption "..."]
               [--highlight id1,id2] [--zoom fit|ids] [--choice "Label[=text]"]
               [--sketch] [--focus]
  focus [--board <id>] [--page <id>] [--ids id1,id2] [--caption "..."]
        [--highlight|--no-highlight] [--zoom fit|ids] [--duration <ms>]
        [--choice "Label[=text]"] [--open]
  state [--board <id>] [--page <id>] [--json]

Global Flags:
  --socket <path>   Override OmaSlate Bridge canvas Unix socket path
  -h, --help        Show this help message
`;

export interface CanvasCliOptions {
  client?: CanvasSocketClient;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  stdinText?: string | (() => Promise<string>);
}

function formatSingleLineError(err: unknown): string {
  const base =
    err instanceof Error ? err.message : String(err);
  const hint =
    err instanceof CanvasSocketError && err.hints && err.hints.length > 0
      ? ` Hint: ${err.hints[0]}`
      : "";
  return `${base}${hint}`.replace(/\s*\r?\n\s*/g, " ").trim();
}

async function readAllStdin(): Promise<string> {
  return await new Response(Bun.stdin.stream()).text();
}

export async function runCanvasCli(
  argv: string[],
  options: CanvasCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  let parsed: ParsedCanvasCliCommand;
  try {
    parsed = parseCanvasCliArgs(argv);
  } catch (err) {
    stderr(`error: ${formatSingleLineError(err)}\n`);
    return 1;
  }

  if (parsed.kind === "help") {
    stdout(CLI_USAGE);
    return 0;
  }

  const client =
    options.client ??
    new CanvasSocketClient({ socketPath: parsed.socketPath });

  try {
    let result: unknown;

    switch (parsed.kind) {
      case "status":
        result = await client.health();
        break;

      case "board":
        result = await client.board(parsed.request);
        break;

      case "set": {
        let source: string;
        if (parsed.file === "-") {
          if (typeof options.stdinText === "string") {
            source = options.stdinText;
          } else if (typeof options.stdinText === "function") {
            source = await options.stdinText();
          } else {
            source = await readAllStdin();
          }
        } else {
          try {
            source = readFileSync(parsed.file, "utf8");
          } catch (readErr) {
            const msg =
              readErr instanceof Error ? readErr.message : String(readErr);
            throw new Error(`Failed to read file "${parsed.file}": ${msg}`);
          }
        }

        if (source.trim().length === 0) {
          throw new Error(
            `Diagram source from "${parsed.file}" is empty`,
          );
        }

        const format =
          parsed.format ?? inferCanvasFormat(parsed.file, source);
        if (!format) {
          throw new Error(
            `Cannot infer format for "${parsed.file}"; pass --format mermaid|d2|svg`,
          );
        }

        result = await client.set({
          format,
          source,
          ...(parsed.boardId !== undefined ? { boardId: parsed.boardId } : {}),
          ...(parsed.pageId !== undefined ? { pageId: parsed.pageId } : {}),
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          ...(parsed.boardTitle !== undefined
            ? { boardTitle: parsed.boardTitle }
            : {}),
          ...(parsed.caption !== undefined ? { caption: parsed.caption } : {}),
          ...(parsed.highlight !== undefined
            ? { highlight: parsed.highlight }
            : {}),
          ...(parsed.zoom !== undefined ? { zoom: parsed.zoom } : {}),
          ...(parsed.sketch !== undefined ? { sketch: parsed.sketch } : {}),
          ...(parsed.focus !== undefined ? { focus: parsed.focus } : {}),
          ...(parsed.choices !== undefined ? { choices: parsed.choices } : {}),
        });
        break;
      }

      case "focus":
        result = await client.focus(parsed.request);
        break;

      case "state":
        result = await client.state({
          ...(parsed.boardId !== undefined ? { boardId: parsed.boardId } : {}),
          ...(parsed.pageId !== undefined ? { pageId: parsed.pageId } : {}),
          format: parsed.format,
        });
        break;
    }

    stdout(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (err) {
    stderr(`error: ${formatSingleLineError(err)}\n`);
    return 1;
  }
}
