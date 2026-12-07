import { describe, expect, test } from "bun:test";
import {
  buildCanvasSvgUrl,
  CANVAS_INLINE_SVG_MAX_BYTES,
  CANVAS_MAX_BOARDS,
  CANVAS_MAX_CHOICE_LABEL_LEN,
  CANVAS_MAX_CHOICE_VALUE_LEN,
  CANVAS_MAX_CHOICES,
  CANVAS_MAX_PAGES_PER_BOARD,
  CANVAS_MAX_SVG_BYTES,
  isValidCanvasSlug,
  normalizeCanvasChoices,
  resolveCanvasSocketPath,
} from "../src/shared/canvas-protocol.ts";

describe("canvas-protocol shared helpers", () => {
  test("validates board and page slugs strictly", () => {
    expect(isValidCanvasSlug("default")).toBe(true);
    expect(isValidCanvasSlug("arch-v2")).toBe(true);
    expect(isValidCanvasSlug("0")).toBe(true);
    expect(isValidCanvasSlug("a".repeat(64))).toBe(true);

    expect(isValidCanvasSlug("")).toBe(false);
    expect(isValidCanvasSlug("a".repeat(65))).toBe(false);
    expect(isValidCanvasSlug("-leading-dash")).toBe(false);
    expect(isValidCanvasSlug("UpperCase")).toBe(false);
    expect(isValidCanvasSlug("has space")).toBe(false);
    expect(isValidCanvasSlug("../escape")).toBe(false);
    expect(isValidCanvasSlug("foo/bar")).toBe(false);
    expect(isValidCanvasSlug("foo.bar")).toBe(false);
    expect(isValidCanvasSlug(null)).toBe(false);
    expect(isValidCanvasSlug(123)).toBe(false);
  });

  test("builds encoded read-only SVG URL with revision query parameter", () => {
    expect(buildCanvasSvgUrl("default", "main", 3)).toBe(
      "/api/canvas/default/main.svg?rev=3",
    );
    expect(buildCanvasSvgUrl("arch-1", "step-2", 42)).toBe(
      "/api/canvas/arch-1/step-2.svg?rev=42",
    );
  });

  test("resolves canvas Unix socket path with deterministic precedence", () => {
    expect(
      resolveCanvasSocketPath({
        OMASLATE_CANVAS_SOCKET: "/custom/dir/canvas.sock",
        XDG_RUNTIME_DIR: "/run/user/1000",
      }),
    ).toBe("/custom/dir/canvas.sock");

    expect(
      resolveCanvasSocketPath({
        XDG_RUNTIME_DIR: "/run/user/1000/",
      }),
    ).toBe("/run/user/1000/omaslate-canvas.sock");

    expect(resolveCanvasSocketPath({}, 1001)).toBe(
      "/tmp/omaslate-canvas-1001.sock",
    );
  });

  test("enforces expected protocol size and count ceilings", () => {
    expect(CANVAS_MAX_BOARDS).toBe(20);
    expect(CANVAS_MAX_PAGES_PER_BOARD).toBe(20);
    expect(CANVAS_MAX_SVG_BYTES).toBe(256 * 1024);
    expect(CANVAS_INLINE_SVG_MAX_BYTES).toBe(32 * 1024);
    expect(CANVAS_INLINE_SVG_MAX_BYTES).toBeLessThan(CANVAS_MAX_SVG_BYTES);
    expect(CANVAS_MAX_CHOICES).toBe(4);
    expect(CANVAS_MAX_CHOICE_LABEL_LEN).toBe(48);
    expect(CANVAS_MAX_CHOICE_VALUE_LEN).toBe(500);
  });

  test("normalizeCanvasChoices normalizes strings and objects with deterministic IDs and trims/omits redundant values", () => {
    expect(normalizeCanvasChoices([])).toEqual({ ok: true, choices: [] });

    const mixed = normalizeCanvasChoices([
      "  De acuerdo  ",
      { label: " Opción A ", value: "  Implementa la Opción A con HUD flotante  " },
      { id: "opt-b", label: "Opción B", value: "Opción B" },
      { label: "Cancelar", value: "   " },
    ]);
    expect(mixed).toEqual({
      ok: true,
      choices: [
        { id: "c1", label: "De acuerdo" },
        {
          id: "c2",
          label: "Opción A",
          value: "Implementa la Opción A con HUD flotante",
        },
        { id: "opt-b", label: "Opción B" },
        { id: "c3", label: "Cancelar" },
      ],
    });

    // Explicit c1 does not collide with auto-generated IDs
    const nonColliding = normalizeCanvasChoices([
      { label: "First" },
      { id: "c1", label: "Second" },
    ]);
    expect(nonColliding).toEqual({
      ok: true,
      choices: [
        { id: "c2", label: "First" },
        { id: "c1", label: "Second" },
      ],
    });
  });

  test("normalizeCanvasChoices rejects invalid shapes, overflow counts, empty labels, over-limit lengths, and duplicate IDs", () => {
    expect(normalizeCanvasChoices("not-an-array").ok).toBe(false);
    expect(normalizeCanvasChoices(null).ok).toBe(false);
    expect(
      normalizeCanvasChoices(["1", "2", "3", "4", "5"]).ok,
    ).toBe(false);
    expect(normalizeCanvasChoices([""]).ok).toBe(false);
    expect(normalizeCanvasChoices(["   "]).ok).toBe(false);
    expect(normalizeCanvasChoices([{ label: "   " }]).ok).toBe(false);
    expect(normalizeCanvasChoices([123]).ok).toBe(false);
    expect(normalizeCanvasChoices([null]).ok).toBe(false);
    expect(
      normalizeCanvasChoices(["x".repeat(CANVAS_MAX_CHOICE_LABEL_LEN + 1)]).ok,
    ).toBe(false);
    expect(
      normalizeCanvasChoices([
        { label: "Valid", value: "v".repeat(CANVAS_MAX_CHOICE_VALUE_LEN + 1) },
      ]).ok,
    ).toBe(false);
    expect(
      normalizeCanvasChoices([{ label: "Valid", value: 42 }]).ok,
    ).toBe(false);
    expect(
      normalizeCanvasChoices([{ id: "   ", label: "Valid" }]).ok,
    ).toBe(false);
    expect(
      normalizeCanvasChoices([
        { id: "dup", label: "One" },
        { id: "dup", label: "Two" },
      ]).ok,
    ).toBe(false);
  });
});
