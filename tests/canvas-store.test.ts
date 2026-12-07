import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CANVAS_MAX_BOARDS,
  CANVAS_MAX_PAGES_PER_BOARD,
  CANVAS_MAX_SVG_BYTES,
} from "../src/shared/canvas-protocol.ts";
import { CanvasStore, type CanvasStoreChangeEvent } from "../src/bridge/canvas/store.ts";

describe("CanvasStore", () => {
  let tempDir: string;
  let canvasDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-canvas-store-"));
    canvasDir = join(tempDir, "canvas");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("creates directory with 0700 perms, atomically persists boards with 0600 perms, and reloads across restarts", () => {
    const store = new CanvasStore({ dir: canvasDir });
    expect(store.listBoards()).toEqual([]);
    expect(store.getActiveBoardId()).toBeNull();
    expect(store.getActivePageId()).toBeNull();

    const upserted = store.upsertPage({
      boardId: "arch",
      boardTitle: "Architecture",
      pageId: "overview",
      title: "Overview",
      format: "mermaid",
      source: "graph LR\n A-->B",
      svg: '<svg viewBox="0 0 100 50"><g data-id="A"/></svg>',
      width: 100,
      height: 50,
      nodeIds: ["A"],
    });

    expect(upserted.ok).toBe(true);
    if (!upserted.ok) return;
    expect(upserted.data.page.rev).toBe(1);
    expect(upserted.data.board.rev).toBe(1);

    // Check permissions: dir 0700, file 0600, no leftover .tmp files
    const dirMode = statSync(canvasDir).mode & 0o777;
    expect(dirMode).toBe(0o700);
    const boardFile = join(canvasDir, "arch.json");
    expect(existsSync(boardFile)).toBe(true);
    expect(statSync(boardFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(canvasDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Verify Schema v1 on-disk format: schemaVersion: 1 and ordered pages[] array
    const diskJson = JSON.parse(readFileSync(boardFile, "utf8")) as {
      schemaVersion?: unknown;
      pages?: unknown;
    };
    expect(diskJson.schemaVersion).toBe(1);
    expect(Array.isArray(diskJson.pages)).toBe(true);
    expect((diskJson.pages as Array<{ id: string }>).map((p) => p.id)).toEqual([
      "overview",
    ]);

    // Reload from disk in a fresh CanvasStore instance
    const reloaded = new CanvasStore({ dir: canvasDir });
    expect(reloaded.listBoards().length).toBe(1);
    expect(reloaded.getActiveBoardId()).toBe("arch");
    expect(reloaded.getActivePageId()).toBe("overview");
    const svg = reloaded.getPageSvg("arch", "overview");
    expect(svg).toEqual({
      svg: '<svg viewBox="0 0 100 50"><g data-id="A"/></svg>',
      rev: 1,
    });
  });

  test("quarantines corrupt JSON files on load without crashing and still loads healthy boards", () => {
    const store1 = new CanvasStore({ dir: canvasDir });
    store1.upsertPage({
      boardId: "good",
      pageId: "main",
      format: "svg",
      source: '<svg viewBox="0 0 10 10"/>',
      svg: '<svg viewBox="0 0 10 10"/>',
      width: 10,
      height: 10,
      nodeIds: [],
    });

    writeFileSync(join(canvasDir, "broken.json"), "{ not valid json", "utf8");
    writeFileSync(
      join(canvasDir, "bad-schema.json"),
      JSON.stringify({ id: "bad-schema", pages: "nope" }),
      "utf8",
    );

    const store2 = new CanvasStore({ dir: canvasDir });
    expect(store2.listBoards().map((b) => b.id)).toEqual(["good"]);
    const files = readdirSync(canvasDir);
    expect(files.some((f) => f.startsWith("broken.corrupt-") && f.endsWith(".json"))).toBe(true);
    expect(files.some((f) => f.startsWith("bad-schema.corrupt-") && f.endsWith(".json"))).toBe(true);
    expect(existsSync(join(canvasDir, "broken.json"))).toBe(false);
    expect(existsSync(join(canvasDir, "bad-schema.json"))).toBe(false);
  });

  test("enforces slug validation, board limit, page limit, and max SVG size", () => {
    const store = new CanvasStore({ dir: canvasDir });

    const badSlug = store.openBoard({ boardId: "../escape" });
    expect(badSlug.ok).toBe(false);
    if (!badSlug.ok) expect(badSlug.code).toBe("invalid_slug");

    const badPageSlug = store.upsertPage({
      boardId: "valid",
      pageId: "BAD_PAGE",
      format: "svg",
      source: "<svg/>",
      svg: '<svg viewBox="0 0 10 10"/>',
      width: 10,
      height: 10,
      nodeIds: [],
    });
    expect(badPageSlug.ok).toBe(false);
    if (!badPageSlug.ok) expect(badPageSlug.code).toBe("invalid_slug");

    const tooBig = store.upsertPage({
      boardId: "valid",
      pageId: "main",
      format: "svg",
      source: "<svg/>",
      svg: `<svg viewBox="0 0 10 10">${"x".repeat(CANVAS_MAX_SVG_BYTES + 1)}</svg>`,
      width: 10,
      height: 10,
      nodeIds: [],
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.code).toBe("payload_too_large");

    // Fill max pages on one board
    for (let i = 0; i < CANVAS_MAX_PAGES_PER_BOARD; i++) {
      const r = store.upsertPage({
        boardId: "board-0",
        pageId: `page-${i}`,
        format: "svg",
        source: "<svg/>",
        svg: '<svg viewBox="0 0 10 10"/>',
        width: 10,
        height: 10,
        nodeIds: [],
      });
      expect(r.ok).toBe(true);
    }
    const extraPage = store.upsertPage({
      boardId: "board-0",
      pageId: "page-overflow",
      format: "svg",
      source: "<svg/>",
      svg: '<svg viewBox="0 0 10 10"/>',
      width: 10,
      height: 10,
      nodeIds: [],
    });
    expect(extraPage.ok).toBe(false);
    if (!extraPage.ok) expect(extraPage.code).toBe("limit_exceeded");

    // Updating an existing page still succeeds when at max pages
    const updateExisting = store.upsertPage({
      boardId: "board-0",
      pageId: "page-0",
      format: "svg",
      source: "<svg/>",
      svg: '<svg viewBox="0 0 20 20"/>',
      width: 20,
      height: 20,
      nodeIds: [],
    });
    expect(updateExisting.ok).toBe(true);
    if (updateExisting.ok) expect(updateExisting.data.page.rev).toBe(2);

    // Fill remaining boards up to CANVAS_MAX_BOARDS
    for (let b = 1; b < CANVAS_MAX_BOARDS; b++) {
      const r = store.openBoard({ boardId: `board-${b}` });
      expect(r.ok).toBe(true);
    }
    const overflowBoard = store.openBoard({ boardId: "board-overflow" });
    expect(overflowBoard.ok).toBe(false);
    if (!overflowBoard.ok) expect(overflowBoard.code).toBe("limit_exceeded");
  });

  test("supports openBoard, clearBoard, deleteBoard, selectBoard/selectPage, and notifies listeners", () => {
    const store = new CanvasStore({ dir: canvasDir });
    const events: CanvasStoreChangeEvent[] = [];
    const unsubscribe = store.subscribe((ev) => events.push(ev));

    const opened = store.openBoard({ boardId: "b1", title: "Board One" });
    expect(opened.ok).toBe(true);
    expect(store.getActiveBoardId()).toBe("b1");

    store.upsertPage({
      boardId: "b1",
      pageId: "p1",
      format: "svg",
      source: "<svg/>",
      svg: '<svg viewBox="0 0 10 10"/>',
      width: 10,
      height: 10,
      nodeIds: [],
    });
    store.upsertPage({
      boardId: "b2",
      pageId: "p2",
      format: "svg",
      source: "<svg/>",
      svg: '<svg viewBox="0 0 10 10"/>',
      width: 10,
      height: 10,
      nodeIds: [],
    });
    expect(store.getActiveBoardId()).toBe("b2");
    expect(store.getActivePageId()).toBe("p2");

    // Select existing board b1
    const sel = store.selectBoard("b1");
    expect(sel.ok).toBe(true);
    expect(store.getActiveBoardId()).toBe("b1");
    expect(store.getActivePageId()).toBe("p1");

    // Clear b1 removes its pages but keeps board
    const cleared = store.clearBoard("b1");
    expect(cleared.ok).toBe(true);
    expect(store.getBoard("b1")?.pages).toEqual({});
    expect(store.getActivePageId()).toBeNull();
    expect(store.getPageSvg("b1", "p1")).toBeNull();

    // Delete b1 removes file and falls back activeBoardId to b2
    const deleted = store.deleteBoard("b1");
    expect(deleted.ok).toBe(true);
    expect(existsSync(join(canvasDir, "b1.json"))).toBe(false);
    expect(store.getActiveBoardId()).toBe("b2");
    expect(store.getActivePageId()).toBe("p2");

    // Delete nonexistent board -> not_found
    const missing = store.deleteBoard("does-not-exist");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("not_found");

    unsubscribe();
    expect(events.map((e) => e.kind)).toEqual([
      "open",
      "upsert",
      "upsert",
      "select",
      "clear",
      "delete",
    ]);
  });

  test("persists choices and lastFeedback across restarts, clears stale feedback on source/choices changes, and supports setPageChoices + recordFeedback", () => {
    const store = new CanvasStore({ dir: canvasDir });
    const events: CanvasStoreChangeEvent[] = [];
    const unsubscribe = store.subscribe((ev) => events.push(ev));

    const up1 = store.upsertPage({
      boardId: "review",
      pageId: "proposal",
      format: "svg",
      source: '<svg viewBox="0 0 100 50"/>',
      svg: '<svg viewBox="0 0 100 50"/>',
      width: 100,
      height: 50,
      nodeIds: [],
      choices: [
        { id: "c1", label: "Approve" },
        { id: "c2", label: "Option A", value: "Implement Option A" },
      ],
    });
    expect(up1.ok).toBe(true);
    if (!up1.ok) return;
    expect(up1.data.page.choices).toEqual([
      { id: "c1", label: "Approve" },
      { id: "c2", label: "Option A", value: "Implement Option A" },
    ]);
    expect(up1.data.page.lastFeedback).toBeUndefined();

    // Record feedback atomically and verify reload across restart
    const feedback = {
      choiceId: "c2",
      label: "Option A",
      text: "Implement Option A",
      autoEnter: true,
      sentAt: "2026-12-04T21:00:00.000Z",
    };
    const fbRes = store.recordFeedback("review", "proposal", feedback);
    expect(fbRes.ok).toBe(true);
    if (!fbRes.ok) return;
    expect(fbRes.data.page.lastFeedback).toEqual(feedback);

    const reloaded = new CanvasStore({ dir: canvasDir });
    const reloadedPage = reloaded.getPage("review", "proposal");
    expect(reloadedPage?.choices).toEqual([
      { id: "c1", label: "Approve" },
      { id: "c2", label: "Option A", value: "Implement Option A" },
    ]);
    expect(reloadedPage?.lastFeedback).toEqual(feedback);

    // setPageChoices replaces choices and clears stale lastFeedback
    const setChoicesRes = store.setPageChoices("review", "proposal", [
      { id: "c1", label: "Ship it" },
    ]);
    expect(setChoicesRes.ok).toBe(true);
    if (!setChoicesRes.ok) return;
    expect(setChoicesRes.data.page.choices).toEqual([
      { id: "c1", label: "Ship it" },
    ]);
    expect(setChoicesRes.data.page.lastFeedback).toBeUndefined();

    // setPageChoices([]) clears choices
    const clearChoicesRes = store.setPageChoices("review", "proposal", []);
    expect(clearChoicesRes.ok).toBe(true);
    if (!clearChoicesRes.ok) return;
    expect(clearChoicesRes.data.page.choices).toBeUndefined();

    // Re-record feedback, then upsertPage with new choices clears stale lastFeedback
    store.setPageChoices("review", "proposal", [{ id: "c1", label: "Yes" }]);
    store.recordFeedback("review", "proposal", feedback);
    const upNewChoices = store.upsertPage({
      boardId: "review",
      pageId: "proposal",
      format: "svg",
      source: '<svg viewBox="0 0 100 50"/>',
      svg: '<svg viewBox="0 0 100 50"/>',
      width: 100,
      height: 50,
      nodeIds: [],
      choices: [{ id: "c1", label: "Different choice" }],
    });
    expect(upNewChoices.ok).toBe(true);
    if (!upNewChoices.ok) return;
    expect(upNewChoices.data.page.choices).toEqual([
      { id: "c1", label: "Different choice" },
    ]);
    expect(upNewChoices.data.page.lastFeedback).toBeUndefined();

    // Upserting without choices clears previous choices; changing source clears lastFeedback
    store.recordFeedback("review", "proposal", feedback);
    const upChangedSource = store.upsertPage({
      boardId: "review",
      pageId: "proposal",
      format: "svg",
      source: '<svg viewBox="0 0 200 100"/>',
      svg: '<svg viewBox="0 0 200 100"/>',
      width: 200,
      height: 100,
      nodeIds: [],
    });
    expect(upChangedSource.ok).toBe(true);
    if (!upChangedSource.ok) return;
    expect(upChangedSource.data.page.choices).toBeUndefined();
    expect(upChangedSource.data.page.lastFeedback).toBeUndefined();

    // Error handling for missing board/page and invalid slugs
    expect(store.setPageChoices("../bad", "proposal", []).ok).toBe(false);
    expect(store.setPageChoices("review", "missing", []).ok).toBe(false);
    expect(store.recordFeedback("missing", "proposal", feedback).ok).toBe(false);

    unsubscribe();
    expect(events.map((e) => e.kind)).toContain("choices");
    expect(events.map((e) => e.kind)).toContain("feedback");
  });
});
