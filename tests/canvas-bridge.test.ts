import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionExecutor, type RunCommand } from "../src/bridge/action-executor.ts";
import { CanvasCompiler } from "../src/bridge/canvas/compiler.ts";
import { CanvasSocketServer } from "../src/bridge/canvas/socket-server.ts";
import { CanvasStore } from "../src/bridge/canvas/store.ts";
import { DeckConfigModule } from "../src/bridge/deck-config.ts";
import { PasteEngine } from "../src/bridge/paste-engine.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import { SnippetsConfigModule } from "../src/bridge/snippets-config.ts";
import { createBuiltInWidgetFactories } from "../src/bridge/widget-factories.ts";
import { CanvasProvider } from "../src/bridge/widgets/canvas.ts";
import {
  CANVAS_INLINE_SVG_MAX_BYTES,
  CANVAS_MAX_CUE_DURATION_MS,
  CANVAS_MIN_CUE_DURATION_MS,
  type CanvasBoardResponse,
  type CanvasFocusResponse,
  type CanvasSetResponse,
  type CanvasSocketErrorResponse,
  type CanvasSocketHealth,
  type CanvasStateResponse,
} from "../src/shared/canvas-protocol.ts";
import type { CanvasState, ServerMessage } from "../src/shared/types.ts";

function createFakeCompiler(): CanvasCompiler {
  return new CanvasCompiler({
    mermaidRenderer: {
      render(source) {
        if (source.includes("SYNTAX_ERROR")) {
          throw new Error("Mermaid parse failure");
        }
        return `<svg viewBox="0 0 320 180"><g data-id="alpha"><rect width="80" height="40"/></g><g data-id="beta"><rect x="120" width="80" height="40"/></g></svg>`;
      },
    },
    whichD2: () => null,
  });
}

describe("CanvasProvider & CanvasSocketServer & BridgeServer integration", () => {
  let tempDir: string;
  let canvasDir: string;
  let socketPath: string;
  let socketServer: CanvasSocketServer | null = null;
  let bridgeServer: BridgeServer | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-canvas-bridge-"));
    canvasDir = join(tempDir, "canvas");
    socketPath = join(tempDir, "canvas.sock");
  });

  afterEach(() => {
    socketServer?.stop();
    socketServer = null;
    bridgeServer?.stop();
    bridgeServer = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("CanvasProvider enforces lock guard on clear/deleteBoard while allowing selectBoard/selectPage when locked", async () => {
    let locked = true;
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = createFakeCompiler();
    const actionExecutor = new ActionExecutor({
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      isLocked: async () => locked,
    });
    const provider = new CanvasProvider({ store, compiler, actionExecutor });
    expect(provider.id).toBe("canvas");
    expect(provider.onDemand).toBe(true);

    const emitted: CanvasState[] = [];
    provider.start((s) => emitted.push(s), { id: "canvas", type: "canvas" });
    provider.setActive(false);
    provider.setActive(true);

    store.upsertPage({
      boardId: "b1",
      pageId: "p1",
      format: "svg",
      source: '<svg viewBox="0 0 10 10"/>',
      svg: '<svg viewBox="0 0 10 10"/>',
      width: 10,
      height: 10,
      nodeIds: [],
    });
    store.upsertPage({
      boardId: "b2",
      pageId: "p2",
      format: "svg",
      source: '<svg viewBox="0 0 20 20"/>',
      svg: '<svg viewBox="0 0 20 20"/>',
      width: 20,
      height: 20,
      nodeIds: [],
    });

    // Read/nav actions MUST work while host is locked
    const selBoard = await provider.execute("selectBoard", { boardId: "b1" });
    expect(selBoard.ok).toBe(true);
    expect(provider.snapshot().activeBoardId).toBe("b1");

    const selPage = await provider.execute("selectPage", {
      boardId: "b2",
      pageId: "p2",
    });
    expect(selPage.ok).toBe(true);
    expect(provider.snapshot().activeBoardId).toBe("b2");
    expect(provider.snapshot().activePageId).toBe("p2");

    // Destructive actions MUST be blocked while locked
    const clearLocked = await provider.execute("clear", { boardId: "b2" });
    expect(clearLocked.ok).toBe(false);
    expect(clearLocked.code).toBe("locked");

    const delLocked = await provider.execute("deleteBoard", { boardId: "b2" });
    expect(delLocked.ok).toBe(false);
    expect(delLocked.code).toBe("locked");

    // Unlock and retry destructive actions
    locked = false;
    const clearUnlocked = await provider.execute("clear", { boardId: "b2" });
    expect(clearUnlocked.ok).toBe(true);
    expect(provider.snapshot().activePage).toBeNull();

    const delUnlocked = await provider.execute("deleteBoard", { boardId: "b2" });
    expect(delUnlocked.ok).toBe(true);
    expect(provider.snapshot().boards.map((b) => b.id)).toEqual(["b1"]);

    provider.stop();
  });

  test("CanvasProvider inlines SVGs <= 32KB and omits inlineSvg when > 32KB while always providing svgUrl", () => {
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = createFakeCompiler();
    const actionExecutor = new ActionExecutor({
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      isLocked: async () => false,
    });
    const provider = new CanvasProvider({ store, compiler, actionExecutor });

    const smallSvg = '<svg viewBox="0 0 100 50"><rect width="10" height="10"/></svg>';
    store.upsertPage({
      boardId: "demo",
      pageId: "small",
      format: "svg",
      source: smallSvg,
      svg: smallSvg,
      width: 100,
      height: 50,
      nodeIds: [],
    });

    const snapSmall = provider.snapshot();
    expect(snapSmall.activePage?.inlineSvg).toBe(smallSvg);
    expect(snapSmall.activePage?.svgUrl).toBe("/api/canvas/demo/small.svg?rev=1");

    const largeSvg = `<svg viewBox="0 0 100 50"><desc>${"z".repeat(CANVAS_INLINE_SVG_MAX_BYTES + 200)}</desc></svg>`;
    store.upsertPage({
      boardId: "demo",
      pageId: "large",
      format: "svg",
      source: largeSvg,
      svg: largeSvg,
      width: 100,
      height: 50,
      nodeIds: [],
    });

    const snapLarge = provider.snapshot();
    expect(snapLarge.activePage?.inlineSvg).toBeUndefined();
    expect(snapLarge.activePage?.svgUrl).toBe("/api/canvas/demo/large.svg?rev=1");
  });

  test("CanvasSocketServer binds 0600 Unix socket, recovers stale socket, rejects live socket collision, and serves full v1 wire protocol", async () => {
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = createFakeCompiler();
    const actionExecutor = new ActionExecutor({
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      isLocked: async () => false,
    });
    const provider = new CanvasProvider({ store, compiler, actionExecutor });

    // Create a stale file at socketPath to verify clean stale recovery
    writeFileSync(socketPath, "stale", "utf8");

    socketServer = new CanvasSocketServer({
      socketPath,
      store,
      compiler,
      provider,
      getClientCount: () => 2,
    });
    await socketServer.start();
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    // A second server pointing at the live socket MUST throw instead of stealing it
    const colliding = new CanvasSocketServer({
      socketPath,
      store,
      compiler,
      provider,
    });
    await expect(colliding.start()).rejects.toThrow(/already in use/i);

    const unixFetch = (path: string, init?: RequestInit) =>
      fetch(`http://localhost${path}`, { ...init, unix: socketPath });

    // GET /health
    const healthRes = await unixFetch("/health");
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as CanvasSocketHealth;
    expect(health.ok).toBe(true);
    expect(health.viewers).toBe(2);
    expect(health.boards).toBe(0);
    expect(health.d2Available).toBe(false);
    expect(health.socketPath).toBe(socketPath);

    // POST /v1/set (with focus: false -> contentSeq increments, focusSeq stays 0)
    const setRes = await unixFetch("/v1/set", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "system",
        boardTitle: "System Flow",
        pageId: "flow",
        title: "Main Flow",
        format: "mermaid",
        source: "graph LR\n alpha --> beta",
        caption: "Initial flow",
        highlight: ["alpha", "missing-node"],
        zoom: "ids",
      }),
    });
    expect(setRes.status).toBe(200);
    const setData = (await setRes.json()) as CanvasSetResponse;
    expect(setData.ok).toBe(true);
    expect(setData.boardId).toBe("system");
    expect(setData.pageId).toBe("flow");
    expect(setData.rev).toBe(1);
    expect(setData.nodeIdsCount).toBe(2);
    expect(setData.viewers).toBe(2);
    expect(setData.warnings.some((w) => w.includes("missing-node"))).toBe(true);

    const snapAfterSet = provider.snapshot();
    expect(snapAfterSet.contentSeq).toBe(1);
    expect(snapAfterSet.focusSeq).toBe(0);
    expect(snapAfterSet.cue?.caption).toBe("Initial flow");
    expect(snapAfterSet.cue?.ids).toEqual(["alpha", "missing-node"]);

    // POST /v1/focus with open: true -> increments focusSeq, clamps durationMs, warns unknown id
    const focusRes = await unixFetch("/v1/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "system",
        pageId: "flow",
        ids: ["beta", "ghost"],
        caption: "Look at beta",
        highlight: true,
        zoom: "ids",
        durationMs: 999_999,
        open: true,
      }),
    });
    expect(focusRes.status).toBe(200);
    const focusData = (await focusRes.json()) as CanvasFocusResponse;
    expect(focusData.ok).toBe(true);
    expect(focusData.cue.durationMs).toBe(CANVAS_MAX_CUE_DURATION_MS);
    expect(focusData.warnings.some((w) => w.includes("ghost"))).toBe(true);
    expect(provider.snapshot().focusSeq).toBe(1);

    // POST /v1/focus with tiny durationMs clamps to CANVAS_MIN_CUE_DURATION_MS
    const minFocusRes = await unixFetch("/v1/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ durationMs: 10, open: false }),
    });
    expect(minFocusRes.status).toBe(200);
    const minFocusData = (await minFocusRes.json()) as CanvasFocusResponse;
    expect(minFocusData.cue.durationMs).toBe(CANVAS_MIN_CUE_DURATION_MS);
    expect(provider.snapshot().focusSeq).toBe(1);

    // GET /v1/state?format=summary & format=json
    const summaryRes = await unixFetch("/v1/state?format=summary");
    expect(summaryRes.status).toBe(200);
    const summaryData = (await summaryRes.json()) as CanvasStateResponse;
    expect(summaryData.format).toBe("summary");
    expect(summaryData.activeBoardId).toBe("system");
    expect(summaryData.activePageId).toBe("flow");
    expect(summaryData.summaryText).toContain("system");
    expect(summaryData.page?.nodeIds).toEqual(["alpha", "beta"]);
    expect(summaryData.page?.source).toBeUndefined();

    const jsonRes = await unixFetch("/v1/state?boardId=system&pageId=flow&format=json");
    expect(jsonRes.status).toBe(200);
    const jsonData = (await jsonRes.json()) as CanvasStateResponse;
    expect(jsonData.format).toBe("json");
    expect(jsonData.page?.source).toBe("graph LR\n alpha --> beta");

    // POST /v1/set error codes: 503 engine_unavailable (d2), 422 compile_failed, 400 invalid_slug
    const d2ErrRes = await unixFetch("/v1/set", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "d2", source: "a -> b" }),
    });
    expect(d2ErrRes.status).toBe(503);
    const d2Err = (await d2ErrRes.json()) as CanvasSocketErrorResponse;
    expect(d2Err.code).toBe("engine_unavailable");

    const compileErrRes = await unixFetch("/v1/set", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format: "mermaid", source: "SYNTAX_ERROR" }),
    });
    expect(compileErrRes.status).toBe(422);
    const compileErr = (await compileErrRes.json()) as CanvasSocketErrorResponse;
    expect(compileErr.code).toBe("compile_failed");

    const slugErrRes = await unixFetch("/v1/board", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "open", boardId: "BAD SLUG!" }),
    });
    expect(slugErrRes.status).toBe(400);
    const slugErr = (await slugErrRes.json()) as CanvasSocketErrorResponse;
    expect(slugErr.code).toBe("invalid_slug");

    const hugeErrRes = await unixFetch("/v1/set", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        format: "svg",
        source: `<svg viewBox="0 0 10 10">${"a".repeat(300 * 1024)}</svg>`,
      }),
    });
    expect(hugeErrRes.status).toBe(413);
    const hugeErr = (await hugeErrRes.json()) as CanvasSocketErrorResponse;
    expect(hugeErr.code).toBe("payload_too_large");

    // POST /v1/board list, open(focus:true), clear, delete
    const openRes = await unixFetch("/v1/board", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "open", boardId: "scratch", title: "Scratch", focus: true }),
    });
    expect(openRes.status).toBe(200);
    const openData = (await openRes.json()) as CanvasBoardResponse;
    expect(openData.boardId).toBe("scratch");
    expect(provider.snapshot().focusSeq).toBe(2);

    const listRes = await unixFetch("/v1/board", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    const listData = (await listRes.json()) as CanvasBoardResponse;
    expect(listData.boards.length).toBe(2);

    const clearRes = await unixFetch("/v1/board", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "clear", boardId: "system" }),
    });
    expect(clearRes.status).toBe(200);

    const delRes = await unixFetch("/v1/board", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", boardId: "scratch" }),
    });
    expect(delRes.status).toBe(200);

    socketServer.stop();
    socketServer = null;
    expect(existsSync(socketPath)).toBe(false);
  });

  test("BridgeServer serves /api/canvas/:boardId/:pageId.svg with strict headers, registers onDemand canvas factory, and pushes WS patches on Unix socket /v1/set", async () => {
    const configPath = join(tempDir, "config.yaml");
    const snippetsPath = join(tempDir, "snippets.yaml");
    writeFileSync(
      configPath,
      `
face: airport
grid:
  columns: 2
widgets: []
`,
      "utf8",
    );

    const runCommand: RunCommand = async () => ({
      exitCode: 0,
      stdout: "ok\n",
      stderr: "",
    });
    const deckConfig = new DeckConfigModule({ configPath });
    const snippetsConfig = new SnippetsConfigModule({ configPath: snippetsPath });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => false,
    });
    const pasteEngine = new PasteEngine({ runCommand, actionExecutor });
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = createFakeCompiler();
    const canvasProvider = new CanvasProvider({ store, compiler, actionExecutor });

    const factories = createBuiltInWidgetFactories({
      deckConfig,
      snippetsConfig,
      runCommand,
      actionExecutor,
      pasteEngine,
      canvasProvider,
    });
    const canvasFactory = factories.find((f) => f.type === "canvas");
    expect(canvasFactory).toBeDefined();
    expect(canvasFactory?.onDemand).toBe(true);

    bridgeServer = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      publicDir: join(tempDir, "public"),
      deckConfig,
      factories,
      getCanvasSvg: (boardId, pageId) => store.getPageSvg(boardId, pageId),
    });
    const info = bridgeServer.start();
    expect(bridgeServer.getClientCount()).toBe(0);

    socketServer = new CanvasSocketServer({
      socketPath,
      store,
      compiler,
      provider: canvasProvider,
      getClientCount: () => bridgeServer?.getClientCount() ?? 0,
    });
    await socketServer.start();

    // Connect a WS client and wait for initial snapshot
    const messages: ServerMessage[] = [];
    const ws = new WebSocket(info.wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS open timeout")), 2000);
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data)) as ServerMessage;
        messages.push(msg);
        if (msg.type === "snapshot") {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("WS error"));
      };
    });

    expect(bridgeServer.getClientCount()).toBe(1);

    // Push a diagram over the Unix socket and expect a live WS patch
    const patchPromise = new Promise<CanvasState>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS patch timeout")), 2000);
      ws.onmessage = (event) => {
        const msg = JSON.parse(String(event.data)) as ServerMessage;
        messages.push(msg);
        if (msg.type === "patch" && msg.patch.widgets?.canvas) {
          clearTimeout(timer);
          resolve(msg.patch.widgets.canvas as CanvasState);
        }
      };
    });

    const setRes = await fetch("http://localhost/v1/set", {
      unix: socketPath,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "live",
        pageId: "diagram",
        format: "mermaid",
        source: "graph LR\n alpha --> beta",
        focus: true,
      }),
    });
    expect(setRes.status).toBe(200);
    const setPayload = (await setRes.json()) as CanvasSetResponse;
    expect(setPayload.viewers).toBe(1);

    const patchedCanvas = await patchPromise;
    expect(patchedCanvas.activeBoardId).toBe("live");
    expect(patchedCanvas.activePageId).toBe("diagram");
    expect(patchedCanvas.focusSeq).toBe(1);
    expect(patchedCanvas.contentSeq).toBe(1);
    expect(patchedCanvas.activePage?.svgUrl).toBe(
      "/api/canvas/live/diagram.svg?rev=1",
    );

    // Fetch SVG via Bridge HTTP endpoint
    const svgRes = await fetch(`${info.url}/api/canvas/live/diagram.svg?rev=1`);
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe(
      "image/svg+xml; charset=utf-8",
    );
    expect(svgRes.headers.get("cache-control")).toBe("no-store");
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    );
    const svgBody = await svgRes.text();
    expect(svgBody).toContain('data-id="alpha"');

    // Missing page -> 404
    const missingRes = await fetch(`${info.url}/api/canvas/live/nope.svg`);
    expect(missingRes.status).toBe(404);

    // Invalid slug -> 400 or 404
    const badSlugRes = await fetch(`${info.url}/api/canvas/BAD_SLUG/diagram.svg`);
    expect(badSlugRes.status).toBe(404);

    // Disallowed Host header -> 403
    const badHostRes = await fetch(`${info.url}/api/canvas/live/diagram.svg`, {
      headers: { Host: "evil.example.com" },
    });
    expect(badHostRes.status).toBe(403);

    ws.close();
  });

  test("CanvasSocketServer validates choices on /v1/set and /v1/focus and surfaces choices + lastFeedback in /v1/state", async () => {
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = createFakeCompiler();
    const actionExecutor = new ActionExecutor({
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      isLocked: async () => false,
    });
    const provider = new CanvasProvider({ store, compiler, actionExecutor });

    socketServer = new CanvasSocketServer({
      socketPath,
      store,
      compiler,
      provider,
      getClientCount: () => 1,
    });
    await socketServer.start();

    const unixFetch = (path: string, init?: RequestInit) =>
      fetch(`http://localhost${path}`, { ...init, unix: socketPath });

    // > 4 choices on /v1/set -> 400 invalid_request
    const overflowSet = await unixFetch("/v1/set", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "ux",
        pageId: "decision",
        format: "mermaid",
        source: "graph LR\n alpha --> beta",
        choices: ["1", "2", "3", "4", "5"],
      }),
    });
    expect(overflowSet.status).toBe(400);
    const overflowErr = (await overflowSet.json()) as CanvasSocketErrorResponse;
    expect(overflowErr.code).toBe("invalid_request");

    // Valid choices on /v1/set
    const okSet = await unixFetch("/v1/set", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "ux",
        pageId: "decision",
        format: "mermaid",
        source: "graph LR\n alpha --> beta",
        caption: "Pick an option",
        choices: [
          "De acuerdo",
          { label: "Opción A", value: "Implementa la Opción A con HUD flotante" },
        ],
      }),
    });
    expect(okSet.status).toBe(200);
    expect(store.getPage("ux", "decision")?.choices).toEqual([
      { id: "c1", label: "De acuerdo" },
      {
        id: "c2",
        label: "Opción A",
        value: "Implementa la Opción A con HUD flotante",
      },
    ]);

    // Record feedback and check /v1/state (both summary and json)
    store.recordFeedback("ux", "decision", {
      choiceId: "c2",
      label: "Opción A",
      text: "Implementa la Opción A con HUD flotante",
      autoEnter: true,
      sentAt: "2026-12-04T21:10:00.000Z",
    });

    const summaryRes = await unixFetch("/v1/state?format=summary");
    expect(summaryRes.status).toBe(200);
    const summaryData = (await summaryRes.json()) as CanvasStateResponse;
    expect(summaryData.page?.choices).toEqual([
      { id: "c1", label: "De acuerdo" },
      {
        id: "c2",
        label: "Opción A",
        value: "Implementa la Opción A con HUD flotante",
      },
    ]);
    expect(summaryData.page?.lastFeedback).toEqual({
      choiceId: "c2",
      label: "Opción A",
      text: "Implementa la Opción A con HUD flotante",
      autoEnter: true,
      sentAt: "2026-12-04T21:10:00.000Z",
    });
    expect(summaryData.summaryText).toContain("Opción A");
    expect(summaryData.summaryText).toContain("Implementa la Opción A con HUD flotante");

    const jsonRes = await unixFetch("/v1/state?format=json");
    expect(jsonRes.status).toBe(200);
    const jsonData = (await jsonRes.json()) as CanvasStateResponse;
    expect(jsonData.page?.choices).toHaveLength(2);
    expect(jsonData.page?.lastFeedback?.choiceId).toBe("c2");

    // Invalid choices on /v1/focus -> 400 invalid_request
    const badFocus = await unixFetch("/v1/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "ux",
        pageId: "decision",
        choices: [{ label: "" }],
      }),
    });
    expect(badFocus.status).toBe(400);
    expect(((await badFocus.json()) as CanvasSocketErrorResponse).code).toBe(
      "invalid_request",
    );

    // Valid /v1/focus replaces choices and attaches them to cue
    const replaceFocus = await unixFetch("/v1/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "ux",
        pageId: "decision",
        caption: "Confirm?",
        choices: ["Confirmar"],
      }),
    });
    expect(replaceFocus.status).toBe(200);
    const replaceData = (await replaceFocus.json()) as CanvasFocusResponse;
    expect(replaceData.cue.choices).toEqual([{ id: "c1", label: "Confirmar" }]);
    expect(store.getPage("ux", "decision")?.choices).toEqual([
      { id: "c1", label: "Confirmar" },
    ]);
    expect(store.getPage("ux", "decision")?.lastFeedback).toBeUndefined();

    // /v1/focus with choices: [] clears choices
    const clearFocus = await unixFetch("/v1/focus", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        boardId: "ux",
        pageId: "decision",
        choices: [],
      }),
    });
    expect(clearFocus.status).toBe(200);
    expect(store.getPage("ux", "decision")?.choices).toBeUndefined();
  });

  test("CanvasProvider.execute('reply') validates payloads, enforces hyprlock guard, pastes via PasteEngine, and persists/broadcasts lastFeedback", async () => {
    let locked = false;
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = createFakeCompiler();
    const actionExecutor = new ActionExecutor({
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      isLocked: async () => locked,
    });

    const pasteCalls: Array<{ text: string; autoEnter?: boolean }> = [];
    let nextPasteResult: { ok: boolean; code?: "ok" | "error" | "focus_lost"; message?: string } = {
      ok: true,
      code: "ok",
    };
    const mockPasteEngine = {
      async paste(text: string, options?: { autoEnter?: boolean }) {
        pasteCalls.push({ text, autoEnter: options?.autoEnter });
        return nextPasteResult;
      },
    };

    const fixedNow = new Date("2026-12-04T21:30:00.000Z");
    const provider = new CanvasProvider({
      store,
      compiler,
      actionExecutor,
      pasteEngine: mockPasteEngine,
      now: () => fixedNow,
    });

    const emitted: CanvasState[] = [];
    provider.start((state) => emitted.push(state), { id: "canvas", type: "canvas" });

    store.upsertPage({
      boardId: "design",
      pageId: "hud",
      format: "svg",
      source: '<svg viewBox="0 0 100 50"/>',
      svg: '<svg viewBox="0 0 100 50"/>',
      width: 100,
      height: 50,
      nodeIds: [],
      choices: [
        { id: "c1", label: "De acuerdo" },
        {
          id: "c2",
          label: "Opción A",
          value: "Implementa la Opción A con HUD flotante",
        },
      ],
    });

    // Snapshot exposes choices and null lastFeedback initially
    const initialSnap = provider.snapshot();
    expect(initialSnap.activePage?.choices).toEqual([
      { id: "c1", label: "De acuerdo" },
      {
        id: "c2",
        label: "Opción A",
        value: "Implementa la Opción A con HUD flotante",
      },
    ]);
    expect(initialSnap.activePage?.lastFeedback).toBeNull();

    // Invalid payloads -> invalid_action without touching pasteEngine
    expect((await provider.execute("reply", null)).code).toBe("invalid_action");
    expect((await provider.execute("reply", {})).code).toBe("invalid_action");
    expect((await provider.execute("reply", { text: "   " })).code).toBe(
      "invalid_action",
    );
    expect(
      (await provider.execute("reply", { text: "x".repeat(501) })).code,
    ).toBe("invalid_action");
    expect(
      (await provider.execute("reply", { text: "ok", autoEnter: "yes" })).code,
    ).toBe("invalid_action");
    expect((await provider.execute("reply", { choiceId: "missing" })).code).toBe(
      "not_found",
    );
    expect(pasteCalls).toHaveLength(0);

    // Session lock boundary: locked blocks reply BEFORE pasting and does not record lastFeedback
    locked = true;
    const lockedRes = await provider.execute("reply", {
      choiceId: "c2",
      autoEnter: true,
    });
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.code).toBe("locked");
    expect(pasteCalls).toHaveLength(0);
    expect(provider.snapshot().activePage?.lastFeedback).toBeNull();

    // Unlocked: paste failure returns error without recording false feedback
    locked = false;
    nextPasteResult = {
      ok: false,
      code: "focus_lost",
      message: "Active window focus changed before pasting",
    };
    const failedRes = await provider.execute("reply", {
      choiceId: "c2",
      autoEnter: false,
    });
    expect(failedRes.ok).toBe(false);
    expect(failedRes.code).toBe("focus_lost");
    expect(pasteCalls).toEqual([
      { text: "Implementa la Opción A con HUD flotante", autoEnter: false },
    ]);
    expect(provider.snapshot().activePage?.lastFeedback).toBeNull();

    // Paste success via choiceId (resolves choice.value ?? choice.label) with autoEnter: true
    emitted.length = 0;
    nextPasteResult = { ok: true, code: "ok" };
    const okChoiceRes = await provider.execute("reply", {
      choiceId: "c2",
      autoEnter: true,
    });
    const expectedFeedback = {
      choiceId: "c2",
      label: "Opción A",
      text: "Implementa la Opción A con HUD flotante",
      autoEnter: true,
      sentAt: "2026-12-04T21:30:00.000Z",
    };
    expect(okChoiceRes.ok).toBe(true);
    expect(okChoiceRes.code).toBe("ok");
    expect(okChoiceRes.data).toEqual(expectedFeedback);
    expect(pasteCalls[1]).toEqual({
      text: "Implementa la Opción A con HUD flotante",
      autoEnter: true,
    });
    expect(provider.snapshot().activePage?.lastFeedback).toEqual(
      expectedFeedback,
    );
    // Store emission broadcast updated lastFeedback immediately
    expect(emitted.at(-1)?.activePage?.lastFeedback).toEqual(expectedFeedback);

    // Choice without explicit value falls back to label, with autoEnter: false
    const okLabelRes = await provider.execute("reply", {
      choiceId: "c1",
      autoEnter: false,
    });
    expect(okLabelRes.ok).toBe(true);
    expect(pasteCalls[2]).toEqual({ text: "De acuerdo", autoEnter: false });
    expect(okLabelRes.data).toEqual({
      choiceId: "c1",
      label: "De acuerdo",
      text: "De acuerdo",
      autoEnter: false,
      sentAt: "2026-12-04T21:30:00.000Z",
    });

    // Explicit custom text reply also works cleanly
    const okCustomRes = await provider.execute("reply", {
      label: "Custom",
      text: "  Use compact HUD  ",
      autoEnter: false,
    });
    expect(okCustomRes.ok).toBe(true);
    expect(pasteCalls[3]).toEqual({ text: "Use compact HUD", autoEnter: false });
    expect(provider.snapshot().activePage?.lastFeedback).toMatchObject({
      label: "Custom",
      text: "Use compact HUD",
      autoEnter: false,
    });

    // Graceful error when pasteEngine is omitted in isolated unit tests
    const isolatedProvider = new CanvasProvider({
      store,
      compiler,
      actionExecutor,
    });
    const noEngineRes = await isolatedProvider.execute("reply", {
      choiceId: "c1",
    });
    expect(noEngineRes.ok).toBe(false);
    expect(noEngineRes.code).toBe("error");

    // widget-factories wires ctx.pasteEngine when creating CanvasProvider from canvasStore
    const configPath = join(tempDir, "factory-config.yaml");
    const snippetsPath = join(tempDir, "factory-snippets.yaml");
    writeFileSync(configPath, "face: airport\ngrid:\n  columns: 2\nwidgets: []\n");
    const factoryPasteEngine = new PasteEngine({
      runCommand: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }),
      actionExecutor,
      sleep: async () => {},
      lockFilePath: null,
    });
    const factories = createBuiltInWidgetFactories({
      deckConfig: new DeckConfigModule({ configPath }),
      snippetsConfig: new SnippetsConfigModule({ configPath: snippetsPath }),
      runCommand: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "" }),
      actionExecutor,
      pasteEngine: factoryPasteEngine,
      canvasStore: store,
      canvasCompiler: compiler,
    });
    const createdCanvas = factories
      .find((f) => f.type === "canvas")!
      .create("canvas");
    const factoryReply = await createdCanvas.execute("reply", {
      choiceId: "c1",
      autoEnter: false,
    });
    expect(factoryReply.ok).toBe(true);

    provider.stop();
  });
});
