import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CanvasSocketClient,
  createCanvasMcpHandler,
  runCanvasCli,
} from "../scripts/omaslate-canvas.ts";
import { ActionExecutor } from "../src/bridge/action-executor.ts";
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
  type CanvasSetResponse,
} from "../src/shared/canvas-protocol.ts";
import type { CanvasState, ServerMessage } from "../src/shared/types.ts";

function createWsCollector(url: string) {
  const messages: ServerMessage[] = [];
  const waiters: Array<{
    pred: (msg: ServerMessage) => boolean;
    resolve: (msg: ServerMessage) => void;
  }> = [];

  const ws = new WebSocket(url);

  const openPromise = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", (err) => reject(err));
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as ServerMessage;
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]!;
      if (waiter.pred(msg)) {
        waiters.splice(i, 1);
        waiter.resolve(msg);
      }
    }
  });

  async function nextMessage(
    pred: (msg: ServerMessage) => boolean,
    timeoutMs = 2000,
  ): Promise<ServerMessage> {
    const existing = messages.find(pred);
    if (existing) {
      messages.splice(messages.indexOf(existing), 1);
      return existing;
    }
    return new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for WebSocket message"));
      }, timeoutMs);
      waiters.push({
        pred,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
  }

  return { ws, openPromise, nextMessage };
}

describe("Agent Canvas full end-to-end integration (CLI + MCP -> Unix socket -> Bridge -> WS + HTTP)", () => {
  let tempDir: string;
  let canvasDir: string;
  let socketPath: string;
  let socketServer: CanvasSocketServer | null = null;
  let bridgeServer: BridgeServer | null = null;
  let locked = false;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-canvas-e2e-"));
    canvasDir = join(tempDir, "canvas");
    socketPath = join(tempDir, "canvas.sock");
    locked = false;
  });

  afterEach(() => {
    socketServer?.stop();
    socketServer = null;
    bridgeServer?.stop();
    bridgeServer = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function startRealStack(options?: {
    pasteEngine?: Pick<PasteEngine, "paste">;
  }) {
    const configPath = join(tempDir, "config.yaml");
    const snippetsPath = join(tempDir, "snippets.yaml");
    writeFileSync(
      configPath,
      [
        "face: airport",
        "grid:",
        "  columns: 2",
        "widgets:",
        "  - id: system-clock",
        "    enabled: true",
      ].join("\n"),
    );

    const deckConfig = new DeckConfigModule({ configPath });
    const snippetsConfig = new SnippetsConfigModule({
      configPath: snippetsPath,
    });
    const runCommand = async () => ({ exitCode: 0, stdout: "", stderr: "" });
    const actionExecutor = new ActionExecutor({
      runCommand,
      isLocked: async () => locked,
    });
    const pasteEngine = new PasteEngine({
      runCommand,
      actionExecutor,
      sleep: async () => {},
      lockFilePath: null,
    });
    const store = new CanvasStore({ dir: canvasDir });
    const compiler = new CanvasCompiler({ whichD2: () => null });
    const provider = new CanvasProvider({
      store,
      compiler,
      actionExecutor,
      pasteEngine: options?.pasteEngine ?? pasteEngine,
    });

    const factories = createBuiltInWidgetFactories({
      deckConfig,
      snippetsConfig,
      runCommand,
      actionExecutor,
      pasteEngine,
      canvasProvider: provider,
    });

    bridgeServer = new BridgeServer({
      hostname: "127.0.0.1",
      port: 0,
      deckConfig,
      factories,
      getCanvasSvg: (boardId, pageId) => store.getPageSvg(boardId, pageId),
    });
    const started = bridgeServer.start();

    socketServer = new CanvasSocketServer({
      socketPath,
      store,
      compiler,
      provider,
      getClientCount: () => bridgeServer?.getClientCount() ?? 0,
    });
    await socketServer.start();

    return {
      port: started.port,
      store,
      provider,
    };
  }

  test("CLI Mermaid push, MCP >32KB SVG HTTP route, hyprlock boundary, and restart persistence work end-to-end", async () => {
    const { port } = await startRealStack();
    const { ws, openPromise, nextMessage } = createWsCollector(
      `ws://127.0.0.1:${port}/ws`,
    );

    try {
      await openPromise;
      const snapshotMsg = await nextMessage((m) => m.type === "snapshot");
      expect(snapshotMsg.type).toBe("snapshot");
      if (snapshotMsg.type !== "snapshot") throw new Error("unreachable");
      const initialCanvas = snapshotMsg.state.widgets.canvas as CanvasState;
      expect(initialCanvas.available).toBe(true);
      expect(initialCanvas.activePage).toBeNull();
      expect(initialCanvas.focusSeq).toBe(0);
      expect(initialCanvas.contentSeq).toBe(0);

      // 1. CLI pushes a real Mermaid flowchart (without --focus)
      const diagramFile = join(tempDir, "arch.mmd");
      writeFileSync(
        diagramFile,
        "graph LR\n  Agent[Coding Agent] -->|Unix 0600| Bridge[OmaSlate Bridge]\n  Bridge -->|WS| Pad[iPad Canvas]\n",
      );

      let cliOut = "";
      let cliErr = "";
      const exitCode = await runCanvasCli(
        [
          "--socket",
          socketPath,
          "set",
          diagramFile,
          "--board",
          "arch",
          "--page",
          "overview",
          "--title",
          "OmaSlate Pipeline",
        ],
        {
          stdout: (text) => {
            cliOut += text;
          },
          stderr: (text) => {
            cliErr += text;
          },
        },
      );

      expect(cliErr).toBe("");
      expect(exitCode).toBe(0);
      const setRes = JSON.parse(cliOut) as CanvasSetResponse;
      expect(setRes.ok).toBe(true);
      expect(setRes.boardId).toBe("arch");
      expect(setRes.pageId).toBe("overview");
      expect(setRes.format).toBe("mermaid");
      expect(setRes.rev).toBe(1);
      expect(setRes.viewers).toBe(1);

      const patch1 = await nextMessage(
        (m) =>
          m.type === "patch" &&
          Boolean((m.patch.widgets?.canvas as CanvasState | undefined)?.activePage),
      );
      if (patch1.type !== "patch") throw new Error("unreachable");
      const canvas1 = patch1.patch.widgets!.canvas as CanvasState;
      expect(canvas1.contentSeq).toBe(1);
      expect(canvas1.focusSeq).toBe(0);
      expect(canvas1.activePage?.inlineSvg).toContain("<svg");
      expect(canvas1.activePage?.inlineSvg).toContain("var(--canvas-bg)");
      expect(canvas1.activePage?.inlineSvg).not.toContain("@import");

      // 2. MCP pushes a >32 KB raw SVG with focus:true & caption -> inlineSvg omitted, served via HTTP route
      const bigChunks = Array.from(
        { length: 450 },
        (_, i) =>
          `<rect id="cell-${i}" x="${(i % 20) * 40}" y="${Math.floor(i / 20) * 30}" width="32" height="22" fill="var(--canvas-surface)" stroke="var(--canvas-border)"/>`,
      ).join("");
      const largeRawSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 720"><script>alert(1)</script>${bigChunks}</svg>`;
      expect(Buffer.byteLength(largeRawSvg, "utf8")).toBeGreaterThan(
        CANVAS_INLINE_SVG_MAX_BYTES,
      );

      const client = new CanvasSocketClient({ socketPath });
      const mcp = createCanvasMcpHandler(client);
      const mcpResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "canvas_set",
          arguments: {
            boardId: "arch",
            pageId: "large-grid",
            title: "Dense Matrix",
            format: "svg",
            source: largeRawSvg,
            caption: "Inspecting cell-0",
            highlight: ["cell-0"],
            focus: true,
          },
        },
      });
      expect(mcpResp?.error).toBeUndefined();
      const mcpResult = mcpResp?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(mcpResult.isError).not.toBe(true);
      const compactText = mcpResult.content[0]!.text;
      // Compact response must NEVER echo raw SVG back into LLM context
      expect(compactText.length).toBeLessThan(600);
      expect(compactText).not.toContain("<svg");

      const patch2 = await nextMessage(
        (m) =>
          m.type === "patch" &&
          (m.patch.widgets?.canvas as CanvasState | undefined)?.activePage?.id ===
            "large-grid",
      );
      if (patch2.type !== "patch") throw new Error("unreachable");
      const canvas2 = patch2.patch.widgets!.canvas as CanvasState;
      expect(canvas2.focusSeq).toBe(1);
      expect(canvas2.cue?.caption).toBe("Inspecting cell-0");
      expect(canvas2.cue?.ids).toEqual(["cell-0"]);
      expect(canvas2.activePage?.inlineSvg).toBeUndefined();
      expect(canvas2.activePage?.svgUrl).toBe(
        "/api/canvas/arch/large-grid.svg?rev=1",
      );

      // Fetch the sanitized large SVG over Bridge HTTP
      const svgHttpRes = await fetch(
        `http://127.0.0.1:${port}${canvas2.activePage!.svgUrl}`,
      );
      expect(svgHttpRes.status).toBe(200);
      expect(svgHttpRes.headers.get("content-type")).toBe(
        "image/svg+xml; charset=utf-8",
      );
      expect(svgHttpRes.headers.get("cache-control")).toBe("no-store");
      expect(svgHttpRes.headers.get("x-content-type-options")).toBe("nosniff");
      const fetchedSvg = await svgHttpRes.text();
      expect(fetchedSvg).toContain("<svg");
      expect(fetchedSvg).toContain('id="cell-0"');
      expect(fetchedSvg).not.toContain("<script");

      // 3. Session lock boundary: locked allows selectPage, blocks clear
      locked = true;
      ws.send(
        JSON.stringify({
          type: "action",
          requestId: "nav-1",
          target: "canvas",
          action: "selectPage",
          payload: { boardId: "arch", pageId: "overview" },
        }),
      );
      const navAck = await nextMessage(
        (m) => m.type === "action_ack" && m.requestId === "nav-1",
      );
      if (navAck.type !== "action_ack") throw new Error("unreachable");
      expect(navAck.result.ok).toBe(true);

      ws.send(
        JSON.stringify({
          type: "action",
          requestId: "clr-locked",
          target: "canvas",
          action: "clear",
          payload: { boardId: "arch" },
        }),
      );
      const lockedAck = await nextMessage(
        (m) => m.type === "action_ack" && m.requestId === "clr-locked",
      );
      if (lockedAck.type !== "action_ack") throw new Error("unreachable");
      expect(lockedAck.result.ok).toBe(false);
      expect(lockedAck.result.code).toBe("locked");

      // 4. Persistence across store restart (before clearing)
      const reloadedStore = new CanvasStore({ dir: canvasDir });
      const persistedBoard = reloadedStore.getBoard("arch");
      expect(persistedBoard).not.toBeNull();
      expect(Object.keys(persistedBoard!.pages)).toEqual([
        "overview",
        "large-grid",
      ]);

      // Unlock and verify clear succeeds
      locked = false;
      ws.send(
        JSON.stringify({
          type: "action",
          requestId: "clr-ok",
          target: "canvas",
          action: "clear",
          payload: { boardId: "arch" },
        }),
      );
      const clearAck = await nextMessage(
        (m) => m.type === "action_ack" && m.requestId === "clr-ok",
      );
      if (clearAck.type !== "action_ack") throw new Error("unreachable");
      expect(clearAck.result.ok).toBe(true);
    } finally {
      ws.close();
    }
  });

  test("Quick-reply choices pipeline: CLI --choice -> WS canvas.reply (autoEnter false/true + hyprlock) -> mocked PasteEngine -> MCP canvas_state lastFeedback", async () => {
    const pasted: Array<{ text: string; autoEnter?: boolean }> = [];
    const mockPasteEngine: Pick<PasteEngine, "paste"> = {
      async paste(text, options) {
        pasted.push({ text, autoEnter: options?.autoEnter });
        return { ok: true, code: "ok" };
      },
    };

    const { port } = await startRealStack({ pasteEngine: mockPasteEngine });
    const { ws, openPromise, nextMessage } = createWsCollector(
      `ws://127.0.0.1:${port}/ws`,
    );

    try {
      await openPromise;
      await nextMessage((m) => m.type === "snapshot");

      // 1. CLI pushes Mermaid diagram with --choice flags
      let cliOut = "";
      let cliErr = "";
      const cliCode = await runCanvasCli(
        [
          "--socket",
          socketPath,
          "set",
          "-",
          "--format",
          "mermaid",
          "--board",
          "ux-v2",
          "--page",
          "options",
          "--title",
          "Choose HUD layout",
          "--choice",
          "De acuerdo",
          "--choice",
          "Opción A=Implementa la Opción A con HUD flotante",
          "--focus",
        ],
        {
          stdinText: "graph LR\n  A[HUD] --> B[Chips]\n",
          stdout: (s) => {
            cliOut += s;
          },
          stderr: (s) => {
            cliErr += s;
          },
        },
      );
      expect(cliErr).toBe("");
      expect(cliCode).toBe(0);
      expect(JSON.parse(cliOut).ok).toBe(true);

      const choicesPatch = await nextMessage(
        (m) =>
          m.type === "patch" &&
          (m.patch.widgets?.canvas as CanvasState | undefined)?.activePage?.id ===
            "options",
      );
      if (choicesPatch.type !== "patch") throw new Error("unreachable");
      const canvasAfterSet = choicesPatch.patch.widgets!.canvas as CanvasState;
      expect(canvasAfterSet.activePage?.choices).toEqual([
        { id: "c1", label: "De acuerdo" },
        {
          id: "c2",
          label: "Opción A",
          value: "Implementa la Opción A con HUD flotante",
        },
      ]);
      expect(canvasAfterSet.activePage?.lastFeedback).toBeNull();

      // 2. Tap choice c1 with autoEnter: false over Bridge WS
      ws.send(
        JSON.stringify({
          type: "action",
          requestId: "reply-paste",
          target: "canvas",
          action: "reply",
          payload: { choiceId: "c1", autoEnter: false },
        }),
      );
      const pasteAck = await nextMessage(
        (m) => m.type === "action_ack" && m.requestId === "reply-paste",
      );
      if (pasteAck.type !== "action_ack") throw new Error("unreachable");
      expect(pasteAck.result.ok).toBe(true);
      expect(pasted[0]).toEqual({ text: "De acuerdo", autoEnter: false });

      const fbPatch1 = await nextMessage(
        (m) =>
          m.type === "patch" &&
          (m.patch.widgets?.canvas as CanvasState | undefined)?.activePage
            ?.lastFeedback?.choiceId === "c1",
      );
      if (fbPatch1.type !== "patch") throw new Error("unreachable");
      expect(
        (fbPatch1.patch.widgets!.canvas as CanvasState).activePage?.lastFeedback,
      ).toMatchObject({
        choiceId: "c1",
        label: "De acuerdo",
        text: "De acuerdo",
        autoEnter: false,
      });

      // 3. Tap choice c2 with autoEnter: true over Bridge WS
      ws.send(
        JSON.stringify({
          type: "action",
          requestId: "reply-send",
          target: "canvas",
          action: "reply",
          payload: { choiceId: "c2", autoEnter: true },
        }),
      );
      const sendAck = await nextMessage(
        (m) => m.type === "action_ack" && m.requestId === "reply-send",
      );
      if (sendAck.type !== "action_ack") throw new Error("unreachable");
      expect(sendAck.result.ok).toBe(true);
      expect(pasted[1]).toEqual({
        text: "Implementa la Opción A con HUD flotante",
        autoEnter: true,
      });

      const fbPatch2 = await nextMessage(
        (m) =>
          m.type === "patch" &&
          (m.patch.widgets?.canvas as CanvasState | undefined)?.activePage
            ?.lastFeedback?.choiceId === "c2",
      );
      if (fbPatch2.type !== "patch") throw new Error("unreachable");
      expect(
        (fbPatch2.patch.widgets!.canvas as CanvasState).activePage?.lastFeedback,
      ).toMatchObject({
        choiceId: "c2",
        label: "Opción A",
        text: "Implementa la Opción A con HUD flotante",
        autoEnter: true,
      });

      // 4. Session lock boundary: hyprlock rejects canvas.reply without pasting or overwriting lastFeedback
      locked = true;
      ws.send(
        JSON.stringify({
          type: "action",
          requestId: "reply-locked",
          target: "canvas",
          action: "reply",
          payload: { choiceId: "c1", autoEnter: true },
        }),
      );
      const lockedAck = await nextMessage(
        (m) => m.type === "action_ack" && m.requestId === "reply-locked",
      );
      if (lockedAck.type !== "action_ack") throw new Error("unreachable");
      expect(lockedAck.result.ok).toBe(false);
      expect(lockedAck.result.code).toBe("locked");
      expect(pasted).toHaveLength(2);

      // 5. MCP canvas_state readback returns lastFeedback in structuredContent, text JSON, and summaryText
      locked = false;
      const client = new CanvasSocketClient({ socketPath });
      const mcp = createCanvasMcpHandler(client);

      const stateResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "canvas_state",
          arguments: { boardId: "ux-v2", pageId: "options", format: "summary" },
        },
      });
      expect(stateResp?.error).toBeUndefined();
      const stateResult = stateResp?.result as {
        isError?: boolean;
        structuredContent?: {
          page?: {
            choices?: Array<{ id: string; label: string; value?: string }>;
            lastFeedback?: {
              choiceId: string;
              label: string;
              text: string;
              autoEnter: boolean;
              sentAt: string;
            } | null;
          };
          summaryText?: string;
        };
        content: Array<{ type: string; text: string }>;
      };
      expect(stateResult.isError).toBeUndefined();
      expect(stateResult.structuredContent?.page?.lastFeedback).toMatchObject({
        choiceId: "c2",
        label: "Opción A",
        text: "Implementa la Opción A con HUD flotante",
        autoEnter: true,
      });
      expect(stateResult.structuredContent?.summaryText).toContain("Opción A");
      expect(stateResult.structuredContent?.summaryText).toContain(
        "Implementa la Opción A con HUD flotante",
      );
      expect(JSON.parse(stateResult.content[0]!.text)).toEqual(
        stateResult.structuredContent,
      );

      // 6. MCP canvas_focus updates choices and clears stale lastFeedback
      const focusResp = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: {
          name: "canvas_focus",
          arguments: {
            boardId: "ux-v2",
            pageId: "options",
            caption: "Ready to ship?",
            choices: ["Ship it"],
          },
        },
      });
      expect(focusResp?.error).toBeUndefined();
      const focusPatch = await nextMessage(
        (m) =>
          m.type === "patch" &&
          (m.patch.widgets?.canvas as CanvasState | undefined)?.cue?.caption ===
            "Ready to ship?",
      );
      if (focusPatch.type !== "patch") throw new Error("unreachable");
      const canvasAfterFocus = focusPatch.patch.widgets!.canvas as CanvasState;
      expect(canvasAfterFocus.activePage?.choices).toEqual([
        { id: "c1", label: "Ship it" },
      ]);
      expect(canvasAfterFocus.activePage?.lastFeedback).toBeNull();
    } finally {
      ws.close();
    }
  });
});
