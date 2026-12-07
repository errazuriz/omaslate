/**
 * Storage preferences and fail-closed SVG DOM helpers for OmaSlate Agent Canvas.
 * Separated from `src/board/widgets/canvas.tsx` to keep the Preact view focused on UI state.
 */

import type { CanvasRect, CanvasTransform } from "./canvas-pan-zoom.ts";

export type CanvasTheme = "paper" | "face";

const CANVAS_THEME_STORAGE_KEY = "omaslate:canvas-theme";
const CANVAS_AUTO_OPEN_MUTED_KEY = "omaslate:canvas-auto-open-muted";

// In-memory fallbacks so preferences still work in Safari Private Mode when localStorage throws.
let memoryCanvasTheme: CanvasTheme | null = null;
let memoryAutoOpenMuted: boolean | null = null;

// Bounded LRU cache for fetched >32KB SVGs keyed by `boardId:pageId:rev:svgUrl`
// so flipping back and forth between large D2/SVG pages renders instantaneously without refetch flashes.
const MAX_CACHED_CANVAS_SVGS = 16;
const canvasSvgCache = new Map<string, string>();

export function readCachedCanvasSvg(key: string): string | null {
  const hit = canvasSvgCache.get(key);
  if (hit === undefined) return null;
  // Refresh LRU recency
  canvasSvgCache.delete(key);
  canvasSvgCache.set(key, hit);
  return hit;
}

export function writeCachedCanvasSvg(key: string, svgText: string): void {
  if (canvasSvgCache.has(key)) {
    canvasSvgCache.delete(key);
  }
  canvasSvgCache.set(key, svgText);
  while (canvasSvgCache.size > MAX_CACHED_CANVAS_SVGS) {
    const oldest = canvasSvgCache.keys().next().value;
    if (oldest === undefined) break;
    canvasSvgCache.delete(oldest);
  }
}

export function readCanvasTheme(): CanvasTheme {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(CANVAS_THEME_STORAGE_KEY);
      if (raw === "paper" || raw === "face") {
        memoryCanvasTheme = raw;
        return raw;
      }
    }
  } catch {
    // Safari Private Mode or restricted storage
  }
  return memoryCanvasTheme ?? "paper";
}

export function writeCanvasTheme(theme: CanvasTheme): void {
  memoryCanvasTheme = theme;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CANVAS_THEME_STORAGE_KEY, theme);
    }
  } catch {
    // Ignore storage errors in Private Mode
  }
}

export function readCanvasAutoOpenMuted(): boolean {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(CANVAS_AUTO_OPEN_MUTED_KEY);
      if (raw === "1" || raw === "true") {
        memoryAutoOpenMuted = true;
        return true;
      }
      if (raw === "0" || raw === "false") {
        memoryAutoOpenMuted = false;
        return false;
      }
    }
  } catch {
    // Safari Private Mode or restricted storage
  }
  return memoryAutoOpenMuted ?? false;
}

export function writeCanvasAutoOpenMuted(muted: boolean): void {
  memoryAutoOpenMuted = muted;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CANVAS_AUTO_OPEN_MUTED_KEY, muted ? "1" : "0");
    }
  } catch {
    // Ignore storage errors in Private Mode
  }
}

export function resetCanvasPrefsForTest(): void {
  memoryCanvasTheme = null;
  memoryAutoOpenMuted = null;
  canvasSvgCache.clear();
}

export type ParseSvgResult =
  | { ok: true; element: SVGSVGElement }
  | { ok: false; error: string };

function elementTagLower(node: { localName?: string; tagName?: string }): string {
  return (node.localName || node.tagName || "").toLowerCase();
}

function findParserErrorNode(
  root: Element | null,
  parsedDoc: Document,
): Element | null {
  if (typeof parsedDoc.getElementsByTagName === "function") {
    const byTag = parsedDoc.getElementsByTagName("parsererror");
    if (byTag && byTag.length > 0) return byTag[0] ?? null;
  }
  if (typeof parsedDoc.getElementsByTagNameNS === "function") {
    const byNs = parsedDoc.getElementsByTagNameNS("*", "parsererror");
    if (byNs && byNs.length > 0) return byNs[0] ?? null;
  }
  if (!root) return null;

  const stack: Element[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (elementTagLower(cur) === "parsererror") {
      return cur;
    }
    const children = cur.childNodes;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        const child = children[i] as Element | undefined;
        if (child && child.nodeType === 1) {
          stack.push(child);
        }
      }
    }
  }
  return null;
}

/**
 * Safely parse an SVG string into a detached DOM subtree using DOMParser (NEVER innerHTML),
 * checking for <parsererror> across XML/HTML namespaces and enforcing an <svg> root element,
 * then importing into `doc` via `doc.importNode(root, true)`.
 */
export function parseSafeSvgElement(
  svgText: string,
  doc: Document,
): ParseSvgResult {
  const trimmed = typeof svgText === "string" ? svgText.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Empty SVG document" };
  }
  if (typeof DOMParser === "undefined") {
    return { ok: false, error: "DOMParser is unavailable in this environment" };
  }

  let parsed: Document;
  try {
    parsed = new DOMParser().parseFromString(trimmed, "image/svg+xml");
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to parse SVG",
    };
  }

  const root = parsed.documentElement;
  const parserErr = findParserErrorNode(root, parsed);
  if (parserErr) {
    const rawMsg = (parserErr.textContent ?? "").trim().replace(/\s+/g, " ");
    return {
      ok: false,
      error: rawMsg
        ? `Invalid SVG markup: ${rawMsg.slice(0, 180)}`
        : "Invalid SVG markup",
    };
  }

  if (!root || elementTagLower(root) !== "svg") {
    const found = root ? `<${elementTagLower(root)}>` : "none";
    return {
      ok: false,
      error: `Expected <svg> root element, received ${found}`,
    };
  }

  const imported =
    typeof doc.importNode === "function"
      ? (doc.importNode(root, true) as unknown as SVGSVGElement)
      : (root as unknown as SVGSVGElement);

  return { ok: true, element: imported };
}

/**
 * Find SVG elements matching cue target IDs by traversing attributes directly
 * (immune to CSS selector injection from arbitrary IDs).
 */
export function findCanvasCueTargets(
  svgRoot: Element,
  ids: readonly string[],
): Element[] {
  if (!ids || ids.length === 0) return [];
  const wanted = new Set(
    ids.filter((id) => typeof id === "string" && id.length > 0),
  );
  if (wanted.size === 0) return [];

  const matched: Element[] = [];
  const stack: Element[] = [svgRoot];
  while (stack.length > 0) {
    const el = stack.pop()!;
    const idAttr = el.getAttribute("id");
    const dataIdAttr = el.getAttribute("data-id");
    if (
      (idAttr !== null && wanted.has(idAttr)) ||
      (dataIdAttr !== null && wanted.has(dataIdAttr))
    ) {
      matched.push(el);
    }
    const children = el.childNodes;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i] as Element | undefined;
        if (child && child.nodeType === 1) {
          stack.push(child);
        }
      }
    }
  }
  return matched;
}

export function addClassToken(el: Element, cls: string): void {
  if (el.classList && typeof el.classList.add === "function") {
    el.classList.add(cls);
    return;
  }
  const existing = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  if (!existing.includes(cls)) {
    existing.push(cls);
    el.setAttribute("class", existing.join(" "));
  }
}

export function removeClassToken(el: Element, cls: string): void {
  if (el.classList && typeof el.classList.remove === "function") {
    el.classList.remove(cls);
    return;
  }
  const next = (el.getAttribute("class") ?? "")
    .split(/\s+/)
    .filter((token) => token && token !== cls);
  if (next.length > 0) el.setAttribute("class", next.join(" "));
  else el.removeAttribute("class");
}

export function computeCombinedTargetsBBox(
  targets: readonly Element[],
  viewportEl: HTMLElement | null,
  transform: CanvasTransform,
): CanvasRect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const viewportRect = viewportEl?.getBoundingClientRect() ?? null;

  for (const el of targets) {
    let box: CanvasRect | null = null;
    try {
      const candidate = el as unknown as { getBBox?: () => CanvasRect };
      if (typeof candidate.getBBox === "function") {
        const b = candidate.getBBox();
        if (
          b &&
          Number.isFinite(b.x) &&
          Number.isFinite(b.y) &&
          Number.isFinite(b.width) &&
          Number.isFinite(b.height) &&
          (b.width > 0 || b.height > 0)
        ) {
          box = { x: b.x, y: b.y, width: b.width, height: b.height };
        }
      }
    } catch {
      // Fallback to client rect below
    }

    if (
      !box &&
      viewportRect &&
      transform.scale > 0 &&
      typeof el.getBoundingClientRect === "function"
    ) {
      try {
        const r = el.getBoundingClientRect();
        if (r && (r.width > 0 || r.height > 0)) {
          box = {
            x: (r.left - viewportRect.left - transform.tx) / transform.scale,
            y: (r.top - viewportRect.top - transform.ty) / transform.scale,
            width: r.width / transform.scale,
            height: r.height / transform.scale,
          };
        }
      } catch {
        // Ignore
      }
    }

    if (box) {
      minX = Math.min(minX, box.x);
      minY = Math.min(minY, box.y);
      maxX = Math.max(maxX, box.x + box.width);
      maxY = Math.max(maxY, box.y + box.height);
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  return { x: minX, y: minY, width, height };
}

export function clearElementChildren(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}
