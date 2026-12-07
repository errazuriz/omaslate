/**
 * Lean MCP 2025-11-25 Stdio JSON-RPC 2.0 Server for OmaSlate Agent Canvas.
 */

import {
  CANVAS_MAX_CHOICE_LABEL_LEN,
  CANVAS_MAX_CHOICE_VALUE_LEN,
  CANVAS_MAX_CHOICES,
  normalizeCanvasChoices,
  type CanvasBoardAction,
  type CanvasBoardRequest,
  type CanvasChoiceInput,
  type CanvasFocusRequest,
  type CanvasSetRequest,
} from "../../src/shared/canvas-protocol.ts";
import type { CanvasChoice, CanvasFormat } from "../../src/shared/types.ts";
import {
  CanvasSocketClient,
  CanvasSocketError,
  isRecord,
  isStringArray,
  VALID_BOARD_ACTIONS,
  VALID_FORMATS,
  VALID_ZOOMS,
} from "./client.ts";

const MCP_PROTOCOL_DEFAULT = "2025-11-25";
const SERVER_INFO = {
  name: "omaslate-canvas",
  version: "0.1.0",
} as const;

const MCP_INSTRUCTIONS = [
  "OmaSlate Agent Canvas renders live vector diagrams on the user's companion iPad.",
  "Tools: canvas_board (list/open/clear/delete), canvas_set (render Mermaid/D2/SVG), canvas_focus (highlight/zoom/caption cue), canvas_state (read boards/pages/nodeIds/lastFeedback).",
  "Trigger gate: push a diagram only when a visual beats terminal text (architecture, flows, state machines, ER, timelines). Never dump logs or walls of code.",
  "Prefer Mermaid first (or D2 with sketch:true when d2Available). Use story-heading titles, <= 8-12 nodes per page, and verb-labeled arrows.",
  "Edit in place by reusing (boardId, pageId) and inspecting warnings/hints. Pass focus:true only when the user asked to see it now.",
  "When asking the user for a decision, pass optional choices (up to 4 quick-reply chips as strings or {label, value?}) on canvas_set or canvas_focus.",
  "Raw SVG must include viewBox, use currentColor or --canvas-* CSS tokens, and contain zero external URLs or scripts.",
].join(" ");

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  idempotentHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: McpToolAnnotations;
  inputSchema: Record<string, unknown>;
}

const CHOICES_INPUT_SCHEMA = {
  type: "array",
  maxItems: CANVAS_MAX_CHOICES,
  items: {
    anyOf: [
      { type: "string", maxLength: CANVAS_MAX_CHOICE_LABEL_LEN },
      {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string", maxLength: CANVAS_MAX_CHOICE_LABEL_LEN },
          value: { type: "string", maxLength: CANVAS_MAX_CHOICE_VALUE_LEN },
        },
        required: ["label"],
      },
    ],
  },
};

const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "canvas_board",
    description: "Manage canvas boards and pages (list, open, clear, delete).",
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "open", "clear", "delete"] },
        boardId: { type: "string" },
        title: { type: "string" },
        pageId: { type: "string" },
        focus: { type: "boolean" },
      },
      required: ["action"],
    },
  },
  {
    name: "canvas_set",
    description:
      "Render Mermaid, D2, or sanitized SVG diagram to an iPad canvas page.",
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["mermaid", "d2", "svg"] },
        source: { type: "string" },
        boardId: { type: "string" },
        pageId: { type: "string" },
        title: { type: "string" },
        boardTitle: { type: "string" },
        sketch: { type: "boolean" },
        caption: { type: "string" },
        highlight: { type: "array", items: { type: "string" } },
        zoom: { type: "string", enum: ["fit", "ids"] },
        focus: { type: "boolean" },
        choices: CHOICES_INPUT_SCHEMA,
      },
      required: ["format", "source"],
    },
  },
  {
    name: "canvas_focus",
    description:
      "Send ephemeral highlight, zoom, caption cue, or quick-reply choices to the canvas.",
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        pageId: { type: "string" },
        ids: { type: "array", items: { type: "string" } },
        caption: { type: "string" },
        highlight: { type: "boolean" },
        zoom: { type: "string", enum: ["fit", "ids"] },
        durationMs: { type: "number" },
        open: { type: "boolean" },
        choices: CHOICES_INPUT_SCHEMA,
      },
    },
  },
  {
    name: "canvas_state",
    description:
      "Read current canvas boards, pages, active selection, nodeIds, and lastFeedback.",
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        boardId: { type: "string" },
        pageId: { type: "string" },
        format: { type: "string", enum: ["summary", "json"] },
      },
    },
  },
];

function expectOptionalString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "${key}" must be a string`,
    });
  }
  return val;
}

function expectOptionalBoolean(
  args: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val !== "boolean") {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "${key}" must be a boolean`,
    });
  }
  return val;
}

function expectOptionalStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (!isStringArray(val)) {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "${key}" must be an array of strings`,
    });
  }
  return val;
}

function expectOptionalZoom(
  args: Record<string, unknown>,
  key = "zoom",
): "fit" | "ids" | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (val !== "fit" && val !== "ids") {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "${key}" must be "fit" or "ids"`,
    });
  }
  return val;
}

function expectOptionalChoices(
  args: Record<string, unknown>,
): CanvasChoice[] | undefined {
  if (args.choices === undefined) return undefined;
  const normalized = normalizeCanvasChoices(args.choices);
  if (!normalized.ok) {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: normalized.message,
    });
  }
  return normalized.choices;
}

function parseBoardToolArgs(args: Record<string, unknown>): CanvasBoardRequest {
  const action = args.action;
  if (
    typeof action !== "string" ||
    !(VALID_BOARD_ACTIONS as readonly string[]).includes(action)
  ) {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "action" must be one of: ${VALID_BOARD_ACTIONS.join(", ")}`,
    });
  }
  const boardId = expectOptionalString(args, "boardId");
  const title = expectOptionalString(args, "title");
  const pageId = expectOptionalString(args, "pageId");
  const focus = expectOptionalBoolean(args, "focus");
  return {
    action: action as CanvasBoardAction,
    ...(boardId !== undefined ? { boardId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(focus !== undefined ? { focus } : {}),
  };
}

function parseSetToolArgs(args: Record<string, unknown>): CanvasSetRequest {
  const format = args.format;
  if (
    typeof format !== "string" ||
    !(VALID_FORMATS as readonly string[]).includes(format)
  ) {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "format" must be one of: ${VALID_FORMATS.join(", ")}`,
    });
  }
  const source = args.source;
  if (typeof source !== "string" || source.trim().length === 0) {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "source" must be a non-empty string`,
    });
  }

  const boardId = expectOptionalString(args, "boardId");
  const pageId = expectOptionalString(args, "pageId");
  const title = expectOptionalString(args, "title");
  const boardTitle = expectOptionalString(args, "boardTitle");
  const sketch = expectOptionalBoolean(args, "sketch");
  const caption = expectOptionalString(args, "caption");
  const highlight = expectOptionalStringArray(args, "highlight");
  const zoom = expectOptionalZoom(args);
  const focus = expectOptionalBoolean(args, "focus");
  const choices = expectOptionalChoices(args);

  return {
    format: format as CanvasFormat,
    source,
    ...(boardId !== undefined ? { boardId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(boardTitle !== undefined ? { boardTitle } : {}),
    ...(sketch !== undefined ? { sketch } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(highlight !== undefined ? { highlight } : {}),
    ...(zoom !== undefined ? { zoom } : {}),
    ...(focus !== undefined ? { focus } : {}),
    ...(choices !== undefined ? { choices } : {}),
  };
}

function parseFocusToolArgs(args: Record<string, unknown>): CanvasFocusRequest {
  const boardId = expectOptionalString(args, "boardId");
  const pageId = expectOptionalString(args, "pageId");
  const ids = expectOptionalStringArray(args, "ids");
  const caption = expectOptionalString(args, "caption");
  const highlight = expectOptionalBoolean(args, "highlight");
  const zoom = expectOptionalZoom(args);
  const open = expectOptionalBoolean(args, "open");
  const choices = expectOptionalChoices(args);

  let durationMs: number | undefined;
  if (args.durationMs !== undefined) {
    if (
      typeof args.durationMs !== "number" ||
      !Number.isFinite(args.durationMs) ||
      args.durationMs <= 0
    ) {
      throw new CanvasSocketError({
        code: "invalid_request",
        message: `Argument "durationMs" must be a positive number`,
      });
    }
    durationMs = args.durationMs;
  }

  return {
    ...(boardId !== undefined ? { boardId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(ids !== undefined ? { ids } : {}),
    ...(caption !== undefined ? { caption } : {}),
    ...(highlight !== undefined ? { highlight } : {}),
    ...(zoom !== undefined ? { zoom } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(open !== undefined ? { open } : {}),
    ...(choices !== undefined ? { choices } : {}),
  };
}

function parseStateToolArgs(args: Record<string, unknown>): {
  boardId?: string;
  pageId?: string;
  format?: "summary" | "json";
} {
  const boardId = expectOptionalString(args, "boardId");
  const pageId = expectOptionalString(args, "pageId");
  const format = args.format;
  if (format !== undefined && format !== "summary" && format !== "json") {
    throw new CanvasSocketError({
      code: "invalid_request",
      message: `Argument "format" must be "summary" or "json"`,
    });
  }
  return {
    ...(boardId !== undefined ? { boardId } : {}),
    ...(pageId !== undefined ? { pageId } : {}),
    ...(format !== undefined ? { format } : {}),
  };
}

function toolOk(payload: object) {
  return {
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function toolError(err: unknown) {
  const payload =
    err instanceof CanvasSocketError
      ? {
          ok: false as const,
          code: err.code,
          message: err.message,
          ...(err.warnings && err.warnings.length > 0
            ? { warnings: err.warnings }
            : {}),
          hints: err.hints ?? [],
        }
      : {
          ok: false as const,
          code: "internal_error" as const,
          message: err instanceof Error ? err.message : String(err),
          hints: [],
        };

  return {
    isError: true,
    structuredContent: payload,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

export interface CanvasMcpHandler {
  readonly tools: readonly McpToolDefinition[];
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
  handleLine(line: string): Promise<string | null>;
}

export function createCanvasMcpHandler(
  client: CanvasSocketClient,
): CanvasMcpHandler {
  async function callTool(name: string, rawArgs: unknown) {
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isRecord(args)) {
      return toolError(
        new CanvasSocketError({
          code: "invalid_request",
          message: "Tool arguments must be a JSON object",
        }),
      );
    }

    try {
      switch (name) {
        case "canvas_board": {
          const req = parseBoardToolArgs(args);
          const res = await client.board(req);
          if (req.action === "list") {
            return toolOk({
              ok: true,
              action: res.action,
              boardId: res.boardId,
              pageId: res.pageId,
              boards: res.boards,
              viewers: res.viewers,
              warnings: res.warnings ?? [],
              hints: res.hints ?? [],
            });
          }
          return toolOk({
            ok: true,
            action: res.action,
            boardId: res.boardId,
            pageId: res.pageId,
            ...(res.rev !== undefined ? { rev: res.rev } : {}),
            viewers: res.viewers,
            boardCount: res.boards.length,
            warnings: res.warnings ?? [],
            hints: res.hints ?? [],
          });
        }

        case "canvas_set": {
          const req = parseSetToolArgs(args);
          const res = await client.set(req);
          return toolOk({
            ok: true,
            boardId: res.boardId,
            pageId: res.pageId,
            rev: res.rev,
            viewers: res.viewers,
            nodeIdsCount: res.nodeIdsCount,
            warnings: res.warnings,
            hints: res.hints,
          });
        }

        case "canvas_focus": {
          const req = parseFocusToolArgs(args);
          const res = await client.focus(req);
          return toolOk({
            ok: true,
            boardId: res.boardId,
            pageId: res.pageId,
            seq: res.cue.seq,
            durationMs: res.cue.durationMs,
            viewers: res.viewers,
            warnings: res.warnings,
            hints: res.hints,
          });
        }

        case "canvas_state": {
          const req = parseStateToolArgs(args);
          const res = await client.state(req);
          return toolOk(res);
        }

        default:
          return toolError(
            new CanvasSocketError({
              code: "invalid_request",
              message: `Unknown tool: ${name}`,
              hints: [
                `Available tools: ${MCP_TOOLS.map((t) => t.name).join(", ")}`,
              ],
            }),
          );
      }
    } catch (err) {
      return toolError(err);
    }
  }

  async function handleMessage(
    message: unknown,
  ): Promise<JsonRpcResponse | null> {
    if (!isRecord(message) || typeof message.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const hasId =
      "id" in message &&
      (typeof message.id === "string" ||
        typeof message.id === "number" ||
        message.id === null);

    // JSON-RPC notifications (no id) must never emit a response
    if (!hasId) {
      return null;
    }

    const id = message.id as string | number | null;
    const method = message.method;
    const params = isRecord(message.params) ? message.params : undefined;

    switch (method) {
      case "initialize": {
        const requested =
          params &&
          typeof params.protocolVersion === "string" &&
          params.protocolVersion.trim().length > 0
            ? params.protocolVersion.trim()
            : MCP_PROTOCOL_DEFAULT;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: requested,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: MCP_INSTRUCTIONS,
          },
        };
      }

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: MCP_TOOLS },
        };

      case "tools/call": {
        if (!params || typeof params.name !== "string" || !params.name) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: "Invalid params: expected { name: string, arguments?: object }",
            },
          };
        }
        const result = await callTool(params.name, params.arguments);
        return { jsonrpc: "2.0", id, result };
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
    }
  }

  async function handleLine(line: string): Promise<string | null> {
    const trimmed = line.trim();
    if (!trimmed) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const errRes: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      };
      return JSON.stringify(errRes);
    }

    const response = await handleMessage(parsed);
    return response ? JSON.stringify(response) : null;
  }

  return {
    tools: MCP_TOOLS,
    handleMessage,
    handleLine,
  };
}

export interface CanvasMcpStdioOptions {
  client?: CanvasSocketClient;
  socketPath?: string;
  input?: AsyncIterable<Uint8Array | string>;
  output?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export async function runCanvasMcpStdio(
  options: CanvasMcpStdioOptions = {},
): Promise<void> {
  const client =
    options.client ?? new CanvasSocketClient({ socketPath: options.socketPath });
  const handler = createCanvasMcpHandler(client);
  const input: AsyncIterable<Uint8Array | string> =
    options.input ?? process.stdin;
  const output = options.output ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = options.stderr ?? ((chunk: string) => process.stderr.write(chunk));

  const decoder = new TextDecoder();
  let buffer = "";

  const processLine = async (line: string) => {
    const encoded = await handler.handleLine(line);
    if (encoded !== null) {
      output(`${encoded}\n`);
    }
  };

  try {
    for await (const chunk of input) {
      buffer +=
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk, { stream: true });

      let nlIndex = buffer.indexOf("\n");
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex).replace(/\r$/, "");
        buffer = buffer.slice(nlIndex + 1);
        await processLine(line);
        nlIndex = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      await processLine(buffer.replace(/\r$/, ""));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stderr(`omaslate-canvas MCP fatal error: ${msg}\n`);
    throw err;
  }
}

