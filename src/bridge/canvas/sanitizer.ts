import {
  CANVAS_MAX_NODE_IDS,
  CANVAS_MAX_SVG_BYTES,
} from "../../shared/canvas-protocol.ts";

export interface SanitizeSvgOptions {
  /** Permit embedded `data:font/woff2;base64,...` font URLs (host-compiled D2 only). */
  allowEmbeddedFonts?: boolean;
}

export type SanitizeSvgResult =
  | {
      ok: true;
      svg: string;
      width: number;
      height: number;
      svgBytes: number;
      nodeIds: string[];
      warnings: string[];
    }
  | {
      ok: false;
      code: "sanitize_failed" | "payload_too_large";
      message: string;
    };

const DEFAULT_WIDTH = 800;
const DEFAULT_HEIGHT = 600;

const DOCTYPE_OR_ENTITY_RE = /<!(?:doctype|entity)\b/i;
const SVG_OPEN_RE = /<svg(?=[\s>/])/i;
const SVG_CLOSE_RE = /<\/svg\s*>/gi;
const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][\w-]*$/;
const EMBEDDED_WOFF2_RE =
  /^data:font\/woff2;base64,[A-Za-z0-9+/=\s]+$/i;
const CSS_URL_RE = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;

const ALLOWED_SVG_TAGS = new Set<string>([
  "svg",
  "g",
  "defs",
  "title",
  "desc",
  "symbol",
  "use",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textpath",
  "marker",
  "clippath",
  "mask",
  "pattern",
  "lineargradient",
  "radialgradient",
  "stop",
  "filter",
  "feblend",
  "fecolormatrix",
  "fecomponenttransfer",
  "fecomposite",
  "feconvolvematrix",
  "fediffuselighting",
  "fedisplacementmap",
  "fedistantlight",
  "fedropshadow",
  "feflood",
  "fefunca",
  "fefuncb",
  "fefuncg",
  "fefuncr",
  "fegaussianblur",
  "feimage",
  "femerge",
  "femergenode",
  "femorphology",
  "feoffset",
  "fepointlight",
  "fespecularlighting",
  "fespotlight",
  "fetile",
  "feturbulence",
  "style",
  "a",
]);

/** Elements whose own IDs are internal SVG definitions rather than highlightable nodes. */
const DEFINITION_TAGS = new Set<string>([
  "defs",
  "marker",
  "clippath",
  "mask",
  "pattern",
  "lineargradient",
  "radialgradient",
  "filter",
  "symbol",
]);

const URL_BEARING_ATTRS = new Set<string>([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
]);

const HREF_ATTRS = new Set<string>(["href", "xlink:href", "src"]);

function stripCssComments(css: string): string {
  // Remove complete block comments and any trailing unclosed comment.
  return css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\*[\s\S]*$/g, "");
}

function sanitizeCssUrls(value: string, allowEmbeddedFonts: boolean): string {
  return value.replace(
    CSS_URL_RE,
    (_full, dq: string | undefined, sq: string | undefined, raw: string | undefined) => {
      const target = (dq ?? sq ?? raw ?? "").trim();
      if (LOCAL_FRAGMENT_RE.test(target)) {
        return `url(${target})`;
      }
      if (allowEmbeddedFonts && EMBEDDED_WOFF2_RE.test(target)) {
        return `url("${target}")`;
      }
      return "none";
    },
  );
}

function decodeXmlNumericEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);?/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    })
    .replace(/&#([0-9]+);?/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    });
}

function decodeCssBackslashEscapes(input: string): string {
  return input
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    })
    .replace(/\\([^\r\n\f0-9a-fA-F])/g, "$1");
}

function sanitizeCss(css: string, allowEmbeddedFonts: boolean): string {
  // Decode XML character references and CSS backslash escapes before filtering so
  // encoded @import / url(...) payloads cannot smuggle past rawtext HTMLRewriter
  // and reactivate under strict XML DOMParser("image/svg+xml").
  let out = decodeCssBackslashEscapes(decodeXmlNumericEntities(css));
  out = stripCssComments(out);
  // Prevent any accidental </style> breakout or XML entity re-smuggling.
  out = out.replace(/<\/\s*style/gi, "");
  out = out.replace(/\\/g, "");
  // Strip @import rules repeatedly until none remain.
  let prev: string;
  do {
    prev = out;
    out = out.replace(/@import\b[^;]*(?:;|$)/gi, "");
  } while (out !== prev);
  // Strip IE expression(...) and legacy -moz-binding / behavior vectors.
  out = out.replace(/expression\s*\([^)]*\)/gi, "none");
  out = out.replace(/-moz-binding\s*:[^;}]*(?:;|$)/gi, "");
  out = out.replace(/\bbehavior\s*:[^;}]*(?:;|$)/gi, "");
  out = sanitizeCssUrls(out, allowEmbeddedFonts);
  return out;
}

function parseViewBox(raw: string): { width: number; height: number } | null {
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map((part) => Number(part));
  if (parts.length !== 4) return null;
  if (parts.some((n) => !Number.isFinite(n))) return null;
  const width = parts[2]!;
  const height = parts[3]!;
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function parseSvgLength(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return null;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(trimmed);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

export function sanitizeSvg(
  raw: string,
  options?: SanitizeSvgOptions,
): SanitizeSvgResult {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "sanitize_failed",
      message: "SVG input must be a string",
    };
  }

  const inputBytes = Buffer.byteLength(raw, "utf8");
  if (inputBytes > CANVAS_MAX_SVG_BYTES) {
    return {
      ok: false,
      code: "payload_too_large",
      message: `SVG input exceeds maximum size of ${CANVAS_MAX_SVG_BYTES} bytes (${inputBytes} bytes)`,
    };
  }

  if (DOCTYPE_OR_ENTITY_RE.test(raw)) {
    return {
      ok: false,
      code: "sanitize_failed",
      message: "SVG input must not contain DOCTYPE or ENTITY declarations",
    };
  }

  const openMatch = SVG_OPEN_RE.exec(raw);
  if (!openMatch) {
    return {
      ok: false,
      code: "sanitize_failed",
      message: "SVG input is missing an opening <svg> tag",
    };
  }

  let lastCloseEnd = -1;
  SVG_CLOSE_RE.lastIndex = 0;
  let closeMatch: RegExpExecArray | null;
  while ((closeMatch = SVG_CLOSE_RE.exec(raw)) !== null) {
    lastCloseEnd = closeMatch.index + closeMatch[0].length;
  }

  if (lastCloseEnd <= openMatch.index) {
    return {
      ok: false,
      code: "sanitize_failed",
      message: "SVG input is missing a closing </svg> tag",
    };
  }

  const sliced = raw.slice(openMatch.index, lastCloseEnd);
  const allowEmbeddedFonts = options?.allowEmbeddedFonts === true;

  let rootSvgSeen = false;
  let needsDefaultViewBox = false;
  let defsDepth = 0;
  let width = DEFAULT_WIDTH;
  let height = DEFAULT_HEIGHT;
  const warnings: string[] = [];
  const nodeIdsSet = new Set<string>();
  let styleBuffer = "";

  const recordNodeId = (candidate: string): void => {
    if (nodeIdsSet.size >= CANVAS_MAX_NODE_IDS) return;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      nodeIdsSet.add(trimmed);
    }
  };

  let transformed: string;
  try {
    const rewriter = new HTMLRewriter()
      .on("*", {
        element(el) {
          const tag = el.tagName.toLowerCase();
          if (!ALLOWED_SVG_TAGS.has(tag)) {
            if (el.selfClosing) {
              el.removeAndKeepContent();
            } else {
              el.remove();
            }
            return;
          }

          if (tag === "defs") {
            defsDepth += 1;
            el.onEndTag(() => {
              defsDepth = Math.max(0, defsDepth - 1);
            });
          }

          // CRITICAL: snapshot attributes before any removeAttribute/setAttribute
          // mutation so lol-html does not skip adjacent attributes.
          const attrs = [...el.attributes];

          let rawViewBox: string | null = null;
          let rawWidth: string | null = null;
          let rawHeight: string | null = null;

          const isRootSvg = tag === "svg" && !rootSvgSeen;
          if (isRootSvg) {
            rootSvgSeen = true;
          }

          const collectIdsForElement =
            defsDepth === 0 && !DEFINITION_TAGS.has(tag);

          for (const [name, value] of attrs) {
            const lowerName = name.toLowerCase();

            if (
              lowerName.startsWith("on") ||
              lowerName === "formaction" ||
              lowerName === "srcdoc" ||
              lowerName === "srcset"
            ) {
              el.removeAttribute(name);
              continue;
            }

            if (HREF_ATTRS.has(lowerName)) {
              if (!LOCAL_FRAGMENT_RE.test(value.trim())) {
                el.removeAttribute(name);
              }
              continue;
            }

            if (lowerName === "style") {
              const cleanedStyle = sanitizeCss(value, allowEmbeddedFonts).trim();
              if (cleanedStyle.length === 0) {
                el.removeAttribute(name);
              } else if (cleanedStyle !== value) {
                el.setAttribute(name, cleanedStyle);
              }
              continue;
            }

            if (
              URL_BEARING_ATTRS.has(lowerName) &&
              /url\s*\(/i.test(value)
            ) {
              const cleanedVal = sanitizeCssUrls(value, allowEmbeddedFonts);
              if (cleanedVal !== value) {
                el.setAttribute(name, cleanedVal);
              }
              continue;
            }

            if (isRootSvg) {
              if (lowerName === "viewbox") {
                if (parseViewBox(value)) {
                  rawViewBox = value;
                } else {
                  // Strip malformed viewBox so synthesized camelCase viewBox never produces duplicate XML attributes.
                  el.removeAttribute(name);
                }
              } else if (lowerName === "width") rawWidth = value;
              else if (lowerName === "height") rawHeight = value;
            }

            if (
              collectIdsForElement &&
              (lowerName === "id" || lowerName === "data-id")
            ) {
              recordNodeId(value);
            }
          }

          if (isRootSvg) {
            const parsedVb = rawViewBox ? parseViewBox(rawViewBox) : null;
            if (parsedVb) {
              width = parsedVb.width;
              height = parsedVb.height;
            } else {
              const parsedW = rawWidth ? parseSvgLength(rawWidth) : null;
              const parsedH = rawHeight ? parseSvgLength(rawHeight) : null;
              if (parsedW !== null && parsedH !== null) {
                width = parsedW;
                height = parsedH;
                needsDefaultViewBox = true;
                warnings.push(
                  `SVG omitted valid viewBox; synthesized viewBox="0 0 ${width} ${height}" from width/height`,
                );
              } else {
                width = DEFAULT_WIDTH;
                height = DEFAULT_HEIGHT;
                needsDefaultViewBox = true;
                warnings.push(
                  `SVG omitted intrinsic dimensions; defaulted viewBox to ${DEFAULT_WIDTH}x${DEFAULT_HEIGHT}`,
                );
              }
            }
          }
        },
      })
      .on("style", {
        element() {
          styleBuffer = "";
        },
        text(chunk) {
          styleBuffer += chunk.text;
          if (!chunk.lastInTextNode) {
            chunk.remove();
            return;
          }
          const cleaned = sanitizeCss(styleBuffer, allowEmbeddedFonts);
          styleBuffer = "";
          chunk.replace(cleaned, { html: true });
        },
      });

    transformed = rewriter.transform(sliced);
    if (needsDefaultViewBox) {
      // Inject exact camelCase viewBox (HTMLRewriter.setAttribute lowercases attribute names,
      // which breaks standalone image/svg+xml XML parsing).
      transformed = transformed.replace(
        SVG_OPEN_RE,
        (match) => `${match} viewBox="0 0 ${width} ${height}"`,
      );
    }
  } catch (err) {
    return {
      ok: false,
      code: "sanitize_failed",
      message: `Failed to sanitize SVG: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!rootSvgSeen || !SVG_OPEN_RE.test(transformed)) {
    return {
      ok: false,
      code: "sanitize_failed",
      message: "Sanitized output does not contain a valid <svg> root element",
    };
  }

  const svgBytes = Buffer.byteLength(transformed, "utf8");
  if (svgBytes > CANVAS_MAX_SVG_BYTES) {
    return {
      ok: false,
      code: "payload_too_large",
      message: `Sanitized SVG exceeds maximum size of ${CANVAS_MAX_SVG_BYTES} bytes (${svgBytes} bytes)`,
    };
  }

  return {
    ok: true,
    svg: transformed,
    width,
    height,
    svgBytes,
    nodeIds: Array.from(nodeIdsSet),
    warnings,
  };
}
