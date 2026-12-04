import { describe, expect, test } from "bun:test";
import {
  resolveWidgetView,
  WIDGET_REGISTRY,
} from "../src/board/widget-registry.tsx";
import {
  buildPastePayload,
  filterSnippetsByCategory,
  normalizeSnippetPreview,
  resolveActiveCategory,
  SnippetsWidget,
} from "../src/board/widgets/snippets.tsx";
import type { SnippetItem } from "../src/shared/types.ts";

const SAMPLE_SNIPPETS: SnippetItem[] = [
  {
    id: "continua",
    label: "Continúa",
    text: "continua",
    category: "dev",
    autoEnter: true,
  },
  {
    id: "review-tdd",
    label: "Revisar con TDD",
    text: "Revisa los cambios\n  siguiendo TDD\n\ny verifica con bun test.",
    category: "review",
    autoEnter: false,
  },
  {
    id: "plain",
    label: "General Note",
    text: "  Hello world  ",
  },
];

describe("Snippets Board widget & helpers", () => {
  test("registers SnippetsWidget in WIDGET_REGISTRY under 'snippets'", () => {
    expect(WIDGET_REGISTRY["snippets"]).toBe(SnippetsWidget);
    expect(resolveWidgetView("snippets")).toBe(SnippetsWidget);
  });

  test("normalizes multi-line snippet previews cleanly without losing UTF-8", () => {
    expect(normalizeSnippetPreview(SAMPLE_SNIPPETS[1]!.text)).toBe(
      "Revisa los cambios siguiendo TDD y verifica con bun test.",
    );
    expect(normalizeSnippetPreview("  áéíóú ñ\r\n  línea 2  ")).toBe(
      "áéíóú ñ línea 2",
    );
  });

  test("resolves active category and falls back to All when category disappears on reload", () => {
    expect(resolveActiveCategory(null, ["dev", "review"])).toBeNull();
    expect(resolveActiveCategory("dev", ["dev", "review"])).toBe("dev");
    expect(resolveActiveCategory("removed-cat", ["dev", "review"])).toBeNull();
    expect(resolveActiveCategory("dev", [])).toBeNull();
  });

  test("filters snippets by active category", () => {
    expect(filterSnippetsByCategory(SAMPLE_SNIPPETS, null)).toHaveLength(3);
    expect(
      filterSnippetsByCategory(SAMPLE_SNIPPETS, "dev").map((s) => s.id),
    ).toEqual(["continua"]);
    expect(
      filterSnippetsByCategory(SAMPLE_SNIPPETS, "review").map((s) => s.id),
    ).toEqual(["review-tdd"]);
    expect(filterSnippetsByCategory(SAMPLE_SNIPPETS, "missing")).toEqual([]);
  });

  test("builds paste action payloads cleanly for primary tap and secondary enter button", () => {
    expect(buildPastePayload("continua")).toEqual({ id: "continua" });
    expect("autoEnter" in buildPastePayload("continua")).toBe(false);
    expect(buildPastePayload("review-tdd", true)).toEqual({
      id: "review-tdd",
      autoEnter: true,
    });
    expect(buildPastePayload("continua", false)).toEqual({
      id: "continua",
      autoEnter: false,
    });
  });
});
