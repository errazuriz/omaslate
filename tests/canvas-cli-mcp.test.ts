import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CanvasSocketClient,
  CanvasSocketError,
  createCanvasMcpHandler,
  inferCanvasFormat,
  parseCanvasCliArgs,
  runCanvasCli,
  runCanvasMcpStdio,
} from "../scripts/omaslate-canvas.ts";
import type {
  CanvasBoardRequest,
  CanvasBoardResponse,
  CanvasFocusRequest,
  CanvasFocusResponse,
  CanvasSetRequest,
  CanvasSetResponse,
  CanvasSocketErrorResponse,
  CanvasSocketHealth,
  CanvasStateResponse,
} from "../src/shared/canvas-protocol.ts";

interface RecordedRequest {
  method: string;
  pathname: string;
  searchParams: Record<string, string>;
  body: unknown;
}

interface MockBridgeSocket {
  socketPath: string;
  requests: RecordedRequest[];
  nextError: { status: number; body: CanvasSocketErrorResponse } | null;
  stop: () => void;
}

function startMockCanvasBridge(tmpDir: string): MockBridgeSocket {
  const socketPath = join(tmpDir, "omaslate-canvas.sock");
  const requests: RecordedRequest[] = [];
  let rev = 0;
  let cueSeq = 0;

  const mock: MockBridgeSocket = {
    socketPath,
    requests,
    nextError: null,
    stop: () => {},
  };

  const server = Bun.serve({
    unix: socketPath,
    async fetch(req) {
      const url = new URL(req.url);
      const searchParams: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) {
        searchParams[k] = v;
      }

      let body: unknown = undefined;
      if (req.method === "POST") {
        const text = await req.text();
        body = text ? JSON.parse(text) : undefined;
      }

      requests.push({
        method: req.method,
        pathname: url.pathname,
        searchParams,
        body,
      });

      if (mock.nextError) {
        const err = mock.nextError;
        mock.nextError = null;
        return Response.json(err.body, { status: err.status });
      }

      if (req.method === "GET" && url.pathname === "/health") {
        const health: CanvasSocketHealth = {
          ok: true,
          pid: process.pid,
          boards: 2,
          viewers: 1,
          d2Available: false,
          socketPath,
        };
        return Response.json(health);
      }

      if (req.method === "POST" && url.pathname === "/v1/board") {
        const payload = body as CanvasBoardRequest;
        rev += 1;
        const response: CanvasBoardResponse = {
          ok: true,
          action: payload.action,
          boardId: payload.boardId ?? "default",
          pageId: payload.pageId ?? "main",
          rev,
          boards: [
            {
              id: "default",
              title: "Architecture",
              pageCount: 2,
              activePageId: "main",
              rev,
              updatedAt: "2026-12-04T19:00:00.000Z",
            },
          ],
          viewers: 1,
          warnings: [],
          hints: [],
        };
        return Response.json(response);
      }

      if (req.method === "POST" && url.pathname === "/v1/set") {
        const payload = body as CanvasSetRequest;
        rev += 1;
        const response: CanvasSetResponse = {
          ok: true,
          boardId: payload.boardId ?? "default",
          pageId: payload.pageId ?? "main",
          format: payload.format,
          rev,
          width: 800,
          height: 480,
          svgBytes: 4210,
          nodeIdsCount: 5,
          viewers: 1,
          warnings: payload.title ? [] : ["Consider adding a story heading title."],
          hints: ["Reuse boardId/pageId to edit in place."],
        };
        return Response.json(response);
      }

      if (req.method === "POST" && url.pathname === "/v1/focus") {
        const payload = body as CanvasFocusRequest;
        cueSeq += 1;
        const response: CanvasFocusResponse = {
          ok: true,
          boardId: payload.boardId ?? "default",
          pageId: payload.pageId ?? "main",
          cue: {
            seq: cueSeq,
            boardId: payload.boardId ?? "default",
            pageId: payload.pageId ?? "main",
            ...(payload.ids ? { ids: payload.ids } : {}),
            ...(payload.caption ? { caption: payload.caption } : {}),
            ...(payload.highlight !== undefined
              ? { highlight: payload.highlight }
              : {}),
            ...(payload.zoom ? { zoom: payload.zoom } : {}),
            durationMs: payload.durationMs ?? 4000,
            issuedAt: "2026-12-04T19:00:00.000Z",
          },
          viewers: 1,
          warnings: [],
          hints: [],
        };
        return Response.json(response);
      }

      if (req.method === "GET" && url.pathname === "/v1/state") {
        const format = url.searchParams.get("format") === "json" ? "json" : "summary";
        const boardId = url.searchParams.get("boardId") ?? "default";
        const pageId = url.searchParams.get("pageId") ?? "main";
        const response: CanvasStateResponse = {
          ok: true,
          format,
          d2Available: false,
          viewers: 1,
          activeBoardId: boardId,
          activePageId: pageId,
          boards: [
            {
              id: boardId,
              title: "Architecture",
              pageCount: 1,
              activePageId: pageId,
              rev: Math.max(rev, 1),
              updatedAt: "2026-12-04T19:00:00.000Z",
            },
          ],
          page: {
            id: pageId,
            title: "Bridge routes agent diagrams",
            format: "mermaid",
            rev: Math.max(rev, 1),
            updatedAt: "2026-12-04T19:00:00.000Z",
            width: 800,
            height: 480,
            svgBytes: 4210,
            nodeIds: ["agent", "bridge", "ipad"],
          },
          ...(format === "summary"
            ? { summaryText: "Active board default/main (3 nodes: agent, bridge, ipad)" }
            : {}),
        };
        return Response.json(response);
      }

      return Response.json(
        { ok: false, code: "not_found", message: `Unknown route: ${url.pathname}` },
        { status: 404 },
      );
    },
  });

  mock.stop = () => {
    server.stop(true);
  };

  return mock;
}

describe("inferCanvasFormat", () => {
  test("infers format from file extensions case-insensitively", () => {
    expect(inferCanvasFormat("flow.mmd")).toBe("mermaid");
    expect(inferCanvasFormat("/tmp/arch.MERMAID")).toBe("mermaid");
    expect(inferCanvasFormat("system.d2")).toBe("d2");
    expect(inferCanvasFormat("diagram.SVG")).toBe("svg");
  });

  test("sniffs SVG from stdin or unknown extensions and returns null otherwise", () => {
    expect(inferCanvasFormat("-", '<svg viewBox="0 0 100 100"></svg>')).toBe("svg");
    expect(
      inferCanvasFormat(
        null,
        '  <?xml version="1.0"?>\n<!-- header -->\n<svg viewBox="0 0 10 10"></svg>',
      ),
    ).toBe("svg");
    expect(inferCanvasFormat("-", "flowchart LR\nA-->B")).toBeNull();
    expect(inferCanvasFormat("diagram.txt", "a -> b")).toBeNull();
  });
});

describe("CanvasSocketClient", () => {
  let tmpDir: string;
  let mock: MockBridgeSocket;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "omaslate-canvas-test-"));
    mock = startMockCanvasBridge(tmpDir);
  });

  afterEach(() => {
    mock.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("calls all Canvas Unix socket endpoints with expected paths and payloads", async () => {
    const client = new CanvasSocketClient({ socketPath: mock.socketPath });

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.viewers).toBe(1);

    const boardRes = await client.board({
      action: "open",
      boardId: "auth",
      title: "Auth Flow",
      pageId: "login",
      focus: true,
    });
    expect(boardRes.ok).toBe(true);
    expect(boardRes.boardId).toBe("auth");

    const setRes = await client.set({
      boardId: "auth",
      pageId: "login",
      title: "OAuth handshake",
      format: "mermaid",
      source: "flowchart LR\nA[Client]-->|POST|B[Server]",
      highlight: ["A", "B"],
      zoom: "ids",
      focus: true,
    });
    expect(setRes.ok).toBe(true);
    expect(setRes.nodeIdsCount).toBe(5);

    const focusRes = await client.focus({
      boardId: "auth",
      pageId: "login",
      ids: ["A"],
      caption: "Client sends credentials",
      highlight: true,
      zoom: "ids",
      durationMs: 3000,
      open: true,
    });
    expect(focusRes.ok).toBe(true);
    expect(focusRes.cue.durationMs).toBe(3000);

    const stateRes = await client.state({
      boardId: "auth",
      pageId: "login",
      format: "json",
    });
    expect(stateRes.ok).toBe(true);
    expect(stateRes.format).toBe("json");
    expect(stateRes.page?.nodeIds).toEqual(["agent", "bridge", "ipad"]);

    expect(mock.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      "GET /health",
      "POST /v1/board",
      "POST /v1/set",
      "POST /v1/focus",
      "GET /v1/state",
    ]);
    expect(mock.requests[4]!.searchParams).toEqual({
      boardId: "auth",
      pageId: "login",
      format: "json",
    });
  });

  test("propagates structured CanvasSocketErrorResponse with code, message, warnings, and hints", async () => {
    const client = new CanvasSocketClient({ socketPath: mock.socketPath });
    mock.nextError = {
      status: 422,
      body: {
        ok: false,
        code: "compile_failed",
        message: "Mermaid syntax error on line 2",
        warnings: ["Unclosed bracket"],
        hints: ["Check node labels for unquoted brackets."],
      },
    };

    try {
      await client.set({ format: "mermaid", source: "flowchart LR\nA[broken" });
      expect.unreachable("Expected CanvasSocketError");
    } catch (err) {
      expect(err).toBeInstanceOf(CanvasSocketError);
      const canvasErr = err as CanvasSocketError;
      expect(canvasErr.code).toBe("compile_failed");
      expect(canvasErr.message).toBe("Mermaid syntax error on line 2");
      expect(canvasErr.warnings).toEqual(["Unclosed bracket"]);
      expect(canvasErr.hints).toEqual(["Check node labels for unquoted brackets."]);
    }
  });

  test("throws actionable error when Unix socket is missing or unreachable", async () => {
    const missingSocket = join(tmpDir, "missing.sock");
    const client = new CanvasSocketClient({ socketPath: missingSocket });

    try {
      await client.health();
      expect.unreachable("Expected CanvasSocketError");
    } catch (err) {
      expect(err).toBeInstanceOf(CanvasSocketError);
      const canvasErr = err as CanvasSocketError;
      expect(canvasErr.message).toBe(
        `OmaSlate Bridge canvas socket not reachable at ${missingSocket}. Is omaslate.service running?`,
      );
    }
  });
});

describe("MCP Stdio JSON-RPC 2.0 server", () => {
  let tmpDir: string;
  let mock: MockBridgeSocket;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "omaslate-canvas-mcp-"));
    mock = startMockCanvasBridge(tmpDir);
  });

  afterEach(() => {
    mock.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("handles initialize (2025-11-25 default), notifications/initialized, ping, and lean annotated tools/list (< 5 KB)", async () => {
    const client = new CanvasSocketClient({ socketPath: mock.socketPath });
    const handler = createCanvasMcpHandler(client);

    const initRes = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(initRes).not.toBeNull();
    expect(initRes!.error).toBeUndefined();
    const initResult = initRes!.result as {
      protocolVersion: string;
      capabilities: { tools: Record<string, unknown> };
      serverInfo: { name: string; version: string };
      instructions: string;
    };
    expect(initResult.protocolVersion).toBe("2025-06-18");
    expect(initResult.capabilities).toEqual({ tools: {} });
    expect(initResult.serverInfo).toEqual({
      name: "omaslate-canvas",
      version: "0.1.0",
    });
    expect(initResult.instructions).toContain("canvas_set");
    expect(initResult.instructions).toContain("canvas_focus");
    expect(initResult.instructions).toContain("choices");
    expect(initResult.instructions).toContain("Mermaid");
    expect(initResult.instructions).toContain("--canvas-");
    expect(initResult.instructions).toContain("currentColor");

    // Default protocol version when omitted is 2025-11-25
    const initDefault = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
    });
    expect((initDefault!.result as { protocolVersion: string }).protocolVersion).toBe(
      "2025-11-25",
    );

    // Notification without id produces no response
    const notifRes = await handler.handleMessage({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifRes).toBeNull();

    // Ping
    const pingRes = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "ping",
    });
    expect(pingRes).toEqual({ jsonrpc: "2.0", id: 3, result: {} });

    // tools/list: exact 4 tools, MCP annotations, choices schema, and < 5 KB serialized
    const listRes = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
    });
    expect(listRes).not.toBeNull();
    const serialized = JSON.stringify(listRes);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(5 * 1024);

    const tools = (
      listRes!.result as {
        tools: Array<{
          name: string;
          annotations?: Record<string, boolean>;
          inputSchema: { properties?: Record<string, unknown> };
        }>;
      }
    ).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "canvas_board",
      "canvas_set",
      "canvas_focus",
      "canvas_state",
    ]);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.canvas_state!.annotations).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(byName.canvas_set!.annotations).toEqual({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(byName.canvas_focus!.annotations).toEqual({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(byName.canvas_board!.annotations).toEqual({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(byName.canvas_set!.inputSchema.properties?.choices).toBeDefined();
    expect(byName.canvas_focus!.inputSchema.properties?.choices).toBeDefined();
  });

  test("executes all 4 MCP tools cleanly and keeps mutating responses compact without echoing SVG", async () => {
    const client = new CanvasSocketClient({ socketPath: mock.socketPath });
    const handler = createCanvasMcpHandler(client);

    // 1. canvas_board (list & mutating open)
    const boardList = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "canvas_board", arguments: { action: "list" } },
    });
    const boardListResult = boardList!.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(boardListResult.isError).toBeUndefined();
    const boardListData = JSON.parse(boardListResult.content[0]!.text);
    expect(boardListData.ok).toBe(true);
    expect(boardListData.boards).toHaveLength(1);

    const boardOpen = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "canvas_board",
        arguments: { action: "open", boardId: "arch", title: "Arch", focus: true },
      },
    });
    const boardOpenResult = boardOpen!.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(boardOpenResult.isError).toBeUndefined();
    const boardOpenData = JSON.parse(boardOpenResult.content[0]!.text);
    expect(boardOpenData.ok).toBe(true);
    expect(boardOpenData.action).toBe("open");
    expect(boardOpenData.boardCount).toBe(1);
    expect(boardOpenData.boards).toBeUndefined();

    // 2. canvas_set (with raw SVG input — output must NOT echo SVG!)
    const rawSvg = `<svg viewBox="0 0 200 100"><rect x="0" y="0" width="200" height="100" fill="currentColor"/>${" ".repeat(400)}</svg>`;
    const setCall = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "canvas_set",
        arguments: {
          boardId: "arch",
          pageId: "overview",
          title: "Bridge streams state to iPad",
          format: "svg",
          source: rawSvg,
          focus: true,
        },
      },
    });
    const setResult = setCall!.result as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text: string }>;
    };
    expect(setResult.isError).toBeUndefined();
    const setText = setResult.content[0]!.text;
    expect(setText).not.toContain("<svg");
    expect(setText).not.toContain("<rect");
    expect(Buffer.byteLength(setText, "utf8")).toBeLessThan(260);
    const setData = JSON.parse(setText);
    expect(setData).toEqual({
      ok: true,
      boardId: "arch",
      pageId: "overview",
      rev: 3,
      viewers: 1,
      nodeIdsCount: 5,
      warnings: [],
      hints: ["Reuse boardId/pageId to edit in place."],
    });
    expect(setResult.structuredContent).toEqual(setData);

    // 2b. canvas_set and canvas_focus pass choices and validate > 4 choices cleanly
    const setWithChoices = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 111,
      method: "tools/call",
      params: {
        name: "canvas_set",
        arguments: {
          boardId: "arch",
          pageId: "overview",
          format: "mermaid",
          source: "flowchart LR\nA-->B",
          choices: [
            "De acuerdo",
            { label: "Opción A", value: "Implementa la Opción A" },
          ],
        },
      },
    });
    expect(
      (setWithChoices!.result as { isError?: boolean }).isError,
    ).toBeUndefined();
    expect(
      (mock.requests.at(-1)!.body as CanvasSetRequest).choices,
    ).toEqual([
      { id: "c1", label: "De acuerdo" },
      { id: "c2", label: "Opción A", value: "Implementa la Opción A" },
    ]);

    const setTooManyChoices = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 112,
      method: "tools/call",
      params: {
        name: "canvas_set",
        arguments: {
          format: "mermaid",
          source: "flowchart LR\nA-->B",
          choices: ["1", "2", "3", "4", "5"],
        },
      },
    });
    const tooManyResult = setTooManyChoices!.result as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text: string }>;
    };
    expect(tooManyResult.isError).toBe(true);
    expect(tooManyResult.structuredContent?.code).toBe("invalid_request");

    // 3. canvas_focus
    const focusCall = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "canvas_focus",
        arguments: {
          boardId: "arch",
          pageId: "overview",
          ids: ["bridge"],
          caption: "Bridge compiles Mermaid to SVG",
          highlight: true,
          zoom: "ids",
          durationMs: 3500,
          open: true,
          choices: ["Seguir", { label: "Detener", value: "Detén el despliegue" }],
        },
      },
    });
    const focusResult = focusCall!.result as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text: string }>;
    };
    expect(focusResult.isError).toBeUndefined();
    const focusData = JSON.parse(focusResult.content[0]!.text);
    expect(focusResult.structuredContent).toEqual(focusData);
    expect(focusData.ok).toBe(true);
    expect(focusData.boardId).toBe("arch");
    expect(focusData.pageId).toBe("overview");
    expect(focusData.viewers).toBe(1);
    expect(
      (mock.requests.at(-1)!.body as CanvasFocusRequest).choices,
    ).toEqual([
      { id: "c1", label: "Seguir" },
      { id: "c2", label: "Detener", value: "Detén el despliegue" },
    ]);

    // 4. canvas_state
    const stateCall = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "canvas_state",
        arguments: { boardId: "arch", pageId: "overview", format: "summary" },
      },
    });
    const stateResult = stateCall!.result as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text: string }>;
    };
    expect(stateResult.isError).toBeUndefined();
    const stateData = JSON.parse(stateResult.content[0]!.text);
    expect(stateResult.structuredContent).toEqual(stateData);
    expect(stateData.ok).toBe(true);
    expect(stateData.page.nodeIds).toEqual(["agent", "bridge", "ipad"]);
  });

  test("returns isError: true with actionable code/hints on Bridge errors and invalid tool args", async () => {
    const client = new CanvasSocketClient({ socketPath: mock.socketPath });
    const handler = createCanvasMcpHandler(client);

    // Bridge compile_failed error
    mock.nextError = {
      status: 422,
      body: {
        ok: false,
        code: "engine_unavailable",
        message: "d2 binary is not installed on Host",
        hints: ["Use format: 'mermaid' instead."],
      },
    };
    const bridgeErr = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "canvas_set", arguments: { format: "d2", source: "a -> b" } },
    });
    const bridgeErrResult = bridgeErr!.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(bridgeErrResult.isError).toBe(true);
    expect(JSON.parse(bridgeErrResult.content[0]!.text)).toEqual({
      ok: false,
      code: "engine_unavailable",
      message: "d2 binary is not installed on Host",
      hints: ["Use format: 'mermaid' instead."],
    });

    // Invalid tool arguments (missing source)
    const argErr = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "canvas_set", arguments: { format: "mermaid" } },
    });
    const argErrResult = argErr!.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(argErrResult.isError).toBe(true);
    const parsedArgErr = JSON.parse(argErrResult.content[0]!.text);
    expect(parsedArgErr.ok).toBe(false);
    expect(parsedArgErr.code).toBe("invalid_request");

    // Unknown JSON-RPC method
    const methodErr = await handler.handleMessage({
      jsonrpc: "2.0",
      id: 22,
      method: "resources/list",
    });
    expect(methodErr!.error?.code).toBe(-32601);
  });

  test("runCanvasMcpStdio handles chunked newline-delimited JSON-RPC streams with zero stdout noise", async () => {
    const client = new CanvasSocketClient({ socketPath: mock.socketPath });
    const lines = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      "{broken-json",
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ].join("\n") + "\n";

    // Split arbitrarily across chunks to test framing
    const chunks = [lines.slice(0, 20), lines.slice(20, 75), lines.slice(75)];
    async function* inputStream() {
      for (const c of chunks) {
        yield c;
      }
    }

    const out: string[] = [];
    const err: string[] = [];
    await runCanvasMcpStdio({
      client,
      input: inputStream(),
      output: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });

    expect(err.join("")).toBe("");
    const responseLines = out
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // 3 responses (notification produced none)
    expect(responseLines).toHaveLength(3);
    expect(responseLines[0]).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(responseLines[1].error.code).toBe(-32700);
    expect(responseLines[2].id).toBe(2);
    expect(responseLines[2].result.tools).toHaveLength(4);
  });
});

describe("CLI mirror (parseCanvasCliArgs & runCanvasCli)", () => {
  let tmpDir: string;
  let mock: MockBridgeSocket;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "omaslate-canvas-cli-"));
    mock = startMockCanvasBridge(tmpDir);
  });

  afterEach(() => {
    mock.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("supports --help / -h and exits 0", async () => {
    for (const flag of ["--help", "-h"]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCanvasCli([flag], {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      expect(code).toBe(0);
      expect(err.join("")).toBe("");
      expect(out.join("")).toContain("status");
      expect(out.join("")).toContain("board");
      expect(out.join("")).toContain("set");
      expect(out.join("")).toContain("focus");
      expect(out.join("")).toContain("state");
    }
  });

  test("runs status, board list/open/clear/delete, focus, and state subcommands", async () => {
    const run = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCanvasCli(["--socket", mock.socketPath, ...argv], {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      return { code, out: out.join(""), err: err.join("") };
    };

    const status = await run(["status"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out).ok).toBe(true);

    const bList = await run(["board", "list"]);
    expect(bList.code).toBe(0);
    expect(JSON.parse(bList.out).action).toBe("list");

    const bOpen = await run([
      "board",
      "open",
      "deploy",
      "--title",
      "Deploy Pipeline",
      "--page",
      "step-1",
      "--focus",
    ]);
    expect(bOpen.code).toBe(0);
    expect(mock.requests[2]!.body).toEqual({
      action: "open",
      boardId: "deploy",
      title: "Deploy Pipeline",
      pageId: "step-1",
      focus: true,
    });

    const bClear = await run(["board", "clear", "deploy"]);
    expect(bClear.code).toBe(0);
    expect(mock.requests[3]!.body).toEqual({ action: "clear", boardId: "deploy" });

    const bDelete = await run(["board", "delete", "deploy"]);
    expect(bDelete.code).toBe(0);
    expect(mock.requests[4]!.body).toEqual({ action: "delete", boardId: "deploy" });

    const focus = await run([
      "focus",
      "--board",
      "deploy",
      "--page",
      "step-1",
      "--ids",
      "build,test",
      "--caption",
      "Running checks",
      "--no-highlight",
      "--zoom",
      "ids",
      "--duration",
      "2500",
      "--open",
    ]);
    expect(focus.code).toBe(0);
    expect(mock.requests[5]!.body).toEqual({
      boardId: "deploy",
      pageId: "step-1",
      ids: ["build", "test"],
      caption: "Running checks",
      highlight: false,
      zoom: "ids",
      durationMs: 2500,
      open: true,
    });

    const stateSummary = await run(["state", "--board", "deploy"]);
    expect(stateSummary.code).toBe(0);
    expect(JSON.parse(stateSummary.out).format).toBe("summary");

    const stateJson = await run(["state", "--board", "deploy", "--page", "step-1", "--json"]);
    expect(stateJson.code).toBe(0);
    expect(JSON.parse(stateJson.out).format).toBe("json");
  });

  test("set reads from file with inferred format and from stdin (-) with explicit or sniffed format", async () => {
    const mmdFile = join(tmpDir, "pipeline.mmd");
    writeFileSync(mmdFile, "flowchart LR\nA[Code]-->|runs|B[Tests]\n", "utf8");

    const out1: string[] = [];
    const err1: string[] = [];
    const code1 = await runCanvasCli(
      [
        "set",
        mmdFile,
        "--socket",
        mock.socketPath,
        "--board",
        "ci",
        "--page",
        "flow",
        "--title",
        "Tests gate deploys",
        "--board-title",
        "CI Overview",
        "--caption",
        "Step 1",
        "--highlight",
        "A,B",
        "--zoom",
        "ids",
        "--sketch",
        "--focus",
      ],
      { stdout: (s) => out1.push(s), stderr: (s) => err1.push(s) },
    );
    expect(code1).toBe(0);
    expect(err1.join("")).toBe("");
    expect(JSON.parse(out1.join("")).ok).toBe(true);
    expect(mock.requests[0]!.body).toEqual({
      boardId: "ci",
      pageId: "flow",
      title: "Tests gate deploys",
      boardTitle: "CI Overview",
      format: "mermaid",
      source: "flowchart LR\nA[Code]-->|runs|B[Tests]\n",
      sketch: true,
      caption: "Step 1",
      highlight: ["A", "B"],
      zoom: "ids",
      focus: true,
    });

    // Stdin with auto-detected SVG
    const out2: string[] = [];
    const code2 = await runCanvasCli(["--socket", mock.socketPath, "set", "-"], {
      stdinText: '<svg viewBox="0 0 100 50"><text>Hi</text></svg>',
      stdout: (s) => out2.push(s),
    });
    expect(code2).toBe(0);
    expect(mock.requests[1]!.body).toMatchObject({ format: "svg" });

    // Stdin with explicit --format d2
    const out3: string[] = [];
    const code3 = await runCanvasCli(
      ["--socket", mock.socketPath, "set", "-", "--format", "d2"],
      {
        stdinText: "a -> b",
        stdout: (s) => out3.push(s),
      },
    );
    expect(code3).toBe(0);
    expect(mock.requests[2]!.body).toMatchObject({ format: "d2", source: "a -> b" });

    // Stdin non-SVG without --format fails cleanly
    const err4: string[] = [];
    const code4 = await runCanvasCli(["--socket", mock.socketPath, "set", "-"], {
      stdinText: "flowchart LR\nA-->B",
      stderr: (s) => err4.push(s),
    });
    expect(code4).toBe(1);
    expect(err4.join("")).toContain("--format");
  });

  test("supports repeatable --choice <label[=value]> on set and focus and rejects > 4 choices with exit 1", async () => {
    const outSet: string[] = [];
    const errSet: string[] = [];
    const codeSet = await runCanvasCli(
      [
        "--socket",
        mock.socketPath,
        "set",
        "-",
        "--format",
        "mermaid",
        "--choice",
        "De acuerdo",
        "--choice",
        "Opción A=Implementa la Opción A con HUD flotante",
        "--choice=Opción B=Usa a=b en la fórmula",
      ],
      {
        stdinText: "flowchart LR\nA-->B\n",
        stdout: (s) => outSet.push(s),
        stderr: (s) => errSet.push(s),
      },
    );
    expect(codeSet).toBe(0);
    expect(errSet.join("")).toBe("");
    expect((mock.requests[0]!.body as CanvasSetRequest).choices).toEqual([
      { label: "De acuerdo" },
      { label: "Opción A", value: "Implementa la Opción A con HUD flotante" },
      { label: "Opción B", value: "Usa a=b en la fórmula" },
    ]);

    const outFocus: string[] = [];
    const errFocus: string[] = [];
    const codeFocus = await runCanvasCli(
      [
        "--socket",
        mock.socketPath,
        "focus",
        "--caption",
        "Elige",
        "--choice",
        "Sí",
        "--choice",
        "No=Cancela el cambio",
      ],
      {
        stdout: (s) => outFocus.push(s),
        stderr: (s) => errFocus.push(s),
      },
    );
    expect(codeFocus).toBe(0);
    expect(errFocus.join("")).toBe("");
    expect((mock.requests[1]!.body as CanvasFocusRequest).choices).toEqual([
      { label: "Sí" },
      { label: "No", value: "Cancela el cambio" },
    ]);

    // > 4 --choice flags rejected cleanly with exit 1
    const errOverflow: string[] = [];
    const codeOverflow = await runCanvasCli(
      [
        "--socket",
        mock.socketPath,
        "set",
        "-",
        "--format",
        "mermaid",
        "--choice",
        "1",
        "--choice",
        "2",
        "--choice",
        "3",
        "--choice",
        "4",
        "--choice",
        "5",
      ],
      {
        stdinText: "flowchart LR\nA-->B\n",
        stderr: (s) => errOverflow.push(s),
      },
    );
    expect(codeOverflow).toBe(1);
    expect(errOverflow.join("").trim().includes("\n")).toBe(false);

    const errFocusOverflow: string[] = [];
    const codeFocusOverflow = await runCanvasCli(
      [
        "--socket",
        mock.socketPath,
        "focus",
        "--choice",
        "1",
        "--choice",
        "2",
        "--choice",
        "3",
        "--choice",
        "4",
        "--choice",
        "5",
      ],
      { stderr: (s) => errFocusOverflow.push(s) },
    );
    expect(codeFocusOverflow).toBe(1);
    expect(errFocusOverflow.join("").trim().includes("\n")).toBe(false);
  });

  test("rejects invalid flags, missing files, and missing sockets with 1-line stderr and exit 1", async () => {
    const invalidCases: string[][] = [
      ["unknown-cmd"],
      ["status", "--bogus"],
      ["board"],
      ["board", "open"],
      ["board", "delete"],
      ["set"],
      ["set", "a.mmd", "--format", "graphviz"],
      ["set", "a.mmd", "--zoom", "wide"],
      ["focus", "--highlight", "--no-highlight"],
      ["focus", "--duration", "abc"],
      ["--socket"],
    ];

    for (const argv of invalidCases) {
      expect(() => parseCanvasCliArgs(argv)).toThrow();
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCanvasCli(argv, {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
      });
      expect(code).toBe(1);
      expect(out.join("")).toBe("");
      const errText = err.join("").trim();
      expect(errText.length).toBeGreaterThan(0);
      expect(errText.includes("\n")).toBe(false);
    }

    // Missing file
    const missingFileErr: string[] = [];
    const codeMissingFile = await runCanvasCli(
      ["--socket", mock.socketPath, "set", join(tmpDir, "nope.mmd")],
      { stderr: (s) => missingFileErr.push(s) },
    );
    expect(codeMissingFile).toBe(1);
    expect(missingFileErr.join("").trim().includes("\n")).toBe(false);

    // Missing socket
    const missingSock = join(tmpDir, "absent.sock");
    const missingSockErr: string[] = [];
    const codeMissingSock = await runCanvasCli(
      ["--socket", missingSock, "status"],
      { stderr: (s) => missingSockErr.push(s) },
    );
    expect(codeMissingSock).toBe(1);
    expect(missingSockErr.join("")).toContain(
      `OmaSlate Bridge canvas socket not reachable at ${missingSock}. Is omaslate.service running?`,
    );
  });

  test("subprocess dual-mode: zero args runs MCP stdio and with args runs CLI", async () => {
    const scriptPath = join(import.meta.dir, "..", "scripts", "omaslate-canvas.ts");

    // 1. CLI mode via subprocess (status + stdin piping for set -)
    const cliProc = Bun.spawn(
      ["bun", "run", scriptPath, "status", `--socket=${mock.socketPath}`],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [cliStdout, cliStderr, cliExit] = await Promise.all([
      new Response(cliProc.stdout).text(),
      new Response(cliProc.stderr).text(),
      cliProc.exited,
    ]);
    expect(cliExit).toBe(0);
    expect(cliStderr).toBe("");
    expect(JSON.parse(cliStdout).ok).toBe(true);

    const stdinProc = Bun.spawn(
      [
        "bun",
        "run",
        scriptPath,
        "set",
        "-",
        "--format=mermaid",
        "--board=pipe",
        "--title",
        "-5% p99 latency",
        "--socket",
        mock.socketPath,
      ],
      {
        stdin: new Response("flowchart LR\nA-->B\n"),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdinOut, stdinErr, stdinExit] = await Promise.all([
      new Response(stdinProc.stdout).text(),
      new Response(stdinProc.stderr).text(),
      stdinProc.exited,
    ]);
    expect(stdinExit).toBe(0);
    expect(stdinErr).toBe("");
    expect(JSON.parse(stdinOut)).toMatchObject({
      ok: true,
      boardId: "pipe",
      format: "mermaid",
    });

    // 2. MCP stdio mode via subprocess (zero args)
    const mcpInput =
      [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "canvas_set",
            arguments: { format: "mermaid", source: "flowchart LR\nA-->B" },
          },
        }),
      ].join("\n") + "\n";

    const mcpProc = Bun.spawn(["bun", "run", scriptPath], {
      env: { ...process.env, OMASLATE_CANVAS_SOCKET: mock.socketPath },
      stdin: new Response(mcpInput),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [mcpStdout, mcpStderr, mcpExit] = await Promise.all([
      new Response(mcpProc.stdout).text(),
      new Response(mcpProc.stderr).text(),
      mcpProc.exited,
    ]);
    expect(mcpExit).toBe(0);
    expect(mcpStderr).toBe("");

    const responses = mcpStdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(responses).toHaveLength(3);
    expect(responses[0].result.serverInfo.name).toBe("omaslate-canvas");
    expect(responses[1].result.tools).toHaveLength(4);
    expect(JSON.parse(responses[2].result.content[0].text).ok).toBe(true);
  });
});
