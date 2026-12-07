import { describe, expect, test } from "bun:test";
import {
  CANVAS_MAX_NODE_IDS,
  CANVAS_MAX_SVG_BYTES,
} from "../src/shared/canvas-protocol.ts";
import { sanitizeSvg } from "../src/bridge/canvas/sanitizer.ts";

describe("sanitizeSvg", () => {
  test("accepts valid SVG, preserves allowed elements, extracts viewBox dimensions and nodeIds", () => {
    const raw = `<?xml version="1.0" encoding="UTF-8"?>
<!-- leading comment -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 240" width="420" height="240">
  <defs>
    <linearGradient id="grad-bg"><stop offset="0%" stop-color="#111"/></linearGradient>
    <marker id="arrow"><path d="M0,0 L10,5 L0,10 Z"/></marker>
  </defs>
  <g class="node" data-id="api-gateway">
    <rect id="rect-1" x="10" y="10" width="100" height="50" fill="url(#grad-bg)"/>
    <text x="20" y="35">API</text>
  </g>
  <path d="M110,35 L200,35" marker-end="url(#arrow)"/>
  <g class="node" data-id="db-primary" id="db-node">
    <circle cx="240" cy="35" r="24"/>
  </g>
</svg>
trailing text`;

    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg.startsWith("<svg")).toBe(true);
    expect(res.svg.endsWith("</svg>")).toBe(true);
    expect(res.svg).not.toContain("<?xml");
    expect(res.svg).not.toContain("trailing text");
    expect(res.svg).toContain("<linearGradient");
    expect(res.svg).toContain('fill="url(#grad-bg)"');
    expect(res.svg).toContain('marker-end="url(#arrow)"');
    expect(res.width).toBe(420);
    expect(res.height).toBe(240);
    expect(res.svgBytes).toBe(Buffer.byteLength(res.svg, "utf8"));
    expect(res.warnings).toEqual([]);
    expect(res.nodeIds).toContain("api-gateway");
    expect(res.nodeIds).toContain("rect-1");
    expect(res.nodeIds).toContain("db-primary");
    expect(res.nodeIds).toContain("db-node");
    // Defs internal IDs should not pollute highlightable nodeIds
    expect(res.nodeIds).not.toContain("grad-bg");
    expect(res.nodeIds).not.toContain("arrow");
  });

  test("rejects <!DOCTYPE and <!ENTITY fail-closed (case-insensitive)", () => {
    const withDoctype = `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://evil"><svg></svg>`;
    const r1 = sanitizeSvg(withDoctype);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe("sanitize_failed");

    const withEntity = `<!entity xxe SYSTEM "file:///etc/passwd"><svg>&xxe;</svg>`;
    const r2 = sanitizeSvg(withEntity);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("sanitize_failed");
  });

  test("fails when <svg> or </svg> wrapper is missing", () => {
    const r1 = sanitizeSvg("<div>not an svg</div>");
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe("sanitize_failed");

    const r2 = sanitizeSvg("<svg><rect width='10' height='10'/>");
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("sanitize_failed");
  });

  test("enforces CANVAS_MAX_SVG_BYTES on input and output", () => {
    const oversized = `<svg viewBox="0 0 10 10">${"a".repeat(CANVAS_MAX_SVG_BYTES + 10)}</svg>`;
    const res = sanitizeSvg(oversized);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("payload_too_large");
  });

  test("strips disallowed elements including script, foreignObject, iframe, image, animate, handler", () => {
    const raw = `<svg viewBox="0 0 100 100">
      <script>alert(1)</script>
      <foreignObject><div><img src="x" onerror="alert(2)"/></div></foreignObject>
      <iframe src="https://evil.example"></iframe>
      <object data="https://evil.example"></object>
      <embed src="https://evil.example"/>
      <image href="https://evil.example/tracker.png"/>
      <animate attributeName="x" from="0" to="10"/>
      <set attributeName="fill" to="red"/>
      <animateTransform attributeName="transform" type="rotate"/>
      <animateMotion path="M0,0 L10,10"/>
      <handler>evil()</handler>
      <rect id="safe" width="20" height="20"/>
    </svg>`;

    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg).not.toContain("<script");
    expect(res.svg).not.toContain("alert(1)");
    expect(res.svg).not.toContain("foreignObject");
    expect(res.svg).not.toContain("<iframe");
    expect(res.svg).not.toContain("<object");
    expect(res.svg).not.toContain("<embed");
    expect(res.svg).not.toContain("<image");
    expect(res.svg).not.toContain("<animate");
    expect(res.svg).not.toContain("<set");
    expect(res.svg).not.toContain("<handler");
    expect(res.svg).toContain('id="safe"');
  });

  test("strips all adjacent on* event handlers without skipping attributes (lol-html snapshot guard)", () => {
    const raw = `<svg viewBox="0 0 100 100" onload="a()" onclick="b()" onmouseover="c()" onfocus="d()">
      <rect onclick="x()" onmousedown="y()" onmouseup="z()" onerror="w()" id="box" width="10" height="10"/>
    </svg>`;

    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg).not.toMatch(/\son[a-z]+\s*=/i);
    expect(res.svg).toContain('id="box"');
    expect(res.svg).toContain('width="10"');
  });

  test("restricts href, xlink:href, and src strictly to local fragment refs", () => {
    const raw = `<svg viewBox="0 0 100 100" xmlns:xlink="http://www.w3.org/1999/xlink">
      <a href="javascript:alert(1)" xlink:href="https://evil.example"><text>bad1</text></a>
      <a href="data:text/html,<script>alert(1)</script>"><text>bad2</text></a>
      <use href="#valid_id-1" xlink:href="#another-2" src="https://evil.example/x"/>
      <use href="#123invalid"/>
    </svg>`;

    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg).not.toContain("javascript:");
    expect(res.svg).not.toContain("https://evil.example");
    expect(res.svg).not.toContain("data:text/html");
    expect(res.svg).not.toContain("#123invalid");
    expect(res.svg).toContain('href="#valid_id-1"');
    expect(res.svg).toContain('xlink:href="#another-2"');
  });

  test("sanitizes <style> blocks and inline style attributes, preserving local url(#id) and optional D2 woff2 fonts", () => {
    const fontData = "data:font/woff2;base64,d09GMgABAAAAAA==";
    const raw = `<svg viewBox="0 0 200 100">
      <style>
        /* malicious comment */
        @import url("https://evil.example/a.css");
        @font-face { font-family: D2; src: url("${fontData}"); }
        .evil { background: url(https://evil.example/bg.png); width: expression(alert(1)); -moz-binding: url(https://evil.example/xbl); }
        .ok { fill: url(#local-grad); color: var(--canvas-fg); }
      </style>
      <rect style="fill: url(https://evil.example/r.png); stroke: url(#s1); width: expression(1);" fill="url(https://evil.example/attr.png)" width="10" height="10"/>
    </svg>`;

    const withoutFonts = sanitizeSvg(raw);
    expect(withoutFonts.ok).toBe(true);
    if (!withoutFonts.ok) return;

    expect(withoutFonts.svg).not.toContain("malicious comment");
    expect(withoutFonts.svg).not.toContain("@import");
    expect(withoutFonts.svg).not.toContain("https://evil.example");
    expect(withoutFonts.svg).not.toContain("expression(");
    expect(withoutFonts.svg).not.toContain("-moz-binding");
    expect(withoutFonts.svg).not.toContain(fontData);
    expect(withoutFonts.svg).toContain("url(#local-grad)");
    expect(withoutFonts.svg).toContain("url(#s1)");
    expect(withoutFonts.svg).toContain("var(--canvas-fg)");

    const withFonts = sanitizeSvg(raw, { allowEmbeddedFonts: true });
    expect(withFonts.ok).toBe(true);
    if (!withFonts.ok) return;

    expect(withFonts.svg).toContain(fontData);
    expect(withFonts.svg).not.toContain("https://evil.example");
    expect(withFonts.svg).not.toContain("@import");
  });

  test("defaults dimensions to 800x600 and injects viewBox + warning when dimensions are omitted", () => {
    const raw = `<svg xmlns="http://www.w3.org/2000/svg"><rect width="50" height="50"/></svg>`;
    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.width).toBe(800);
    expect(res.height).toBe(600);
    expect(res.svg).toContain('viewBox="0 0 800 600"');
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  test("extracts width and height attributes and synthesizes viewBox + warning when viewBox is absent", () => {
    const raw = `<svg width="640px" height="360px"><rect width="50" height="50"/></svg>`;
    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.width).toBe(640);
    expect(res.height).toBe(360);
    expect(res.svg).toContain('viewBox="0 0 640 360"');
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  test("caps collected unique nodeIds at CANVAS_MAX_NODE_IDS", () => {
    const rects = Array.from(
      { length: CANVAS_MAX_NODE_IDS + 25 },
      (_, i) => `<rect id="n-${i}" width="5" height="5"/>`,
    ).join("");
    const raw = `<svg viewBox="0 0 100 100">${rects}</svg>`;
    const res = sanitizeSvg(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.nodeIds.length).toBe(CANVAS_MAX_NODE_IDS);
    expect(res.nodeIds[0]).toBe("n-0");
    expect(res.nodeIds[CANVAS_MAX_NODE_IDS - 1]).toBe(
      `n-${CANVAS_MAX_NODE_IDS - 1}`,
    );
  });

  test("preserves CSS child combinators inside <style>, permits unquoted D2 woff2 fonts, and enforces output byte limit", () => {
    const fontData = "data:font/woff2;base64,d09GMgABAAAAAA==";
    const raw = `<svg viewBox="0 0 100 100"><style>.node > rect { stroke: var(--canvas-border); } @font-face { src: url(${fontData}); }</style><g class="node"><rect width="10" height="10"/></g></svg>`;
    const res = sanitizeSvg(raw, { allowEmbeddedFonts: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg).toContain(".node > rect");
    expect(res.svg).toContain(fontData);

    // Input just under limit, but injecting viewBox="0 0 800 600" pushes output over CANVAS_MAX_SVG_BYTES
    const prefix = "<svg><desc>";
    const suffix = "</desc></svg>";
    const padLen = CANVAS_MAX_SVG_BYTES - prefix.length - suffix.length - 4;
    const edgeCase = `${prefix}${"a".repeat(padLen)}${suffix}`;
    expect(Buffer.byteLength(edgeCase, "utf8")).toBeLessThanOrEqual(
      CANVAS_MAX_SVG_BYTES,
    );
    const overflow = sanitizeSvg(edgeCase);
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.code).toBe("payload_too_large");
  });

  test("blocks CSS backslash escapes and XML character references inside <style> and enforces single valid viewBox", () => {
    const smuggled = `<svg viewBox="invalid-vb"><style>&#x40;import &#x75;rl("https://evil.example/a.css"); .x { background: \\75 rl(https://evil.example/b.png); }</style><rect width="10" height="10"/></svg>`;
    const res = sanitizeSvg(smuggled);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.svg).not.toContain("evil.example");
    expect(res.svg).not.toContain("@import");
    expect(res.svg).not.toContain("invalid-vb");
    expect(res.svg.match(/viewBox=/gi)?.length).toBe(1);
    expect(res.svg).toContain('viewBox="0 0 800 600"');
    expect(res.warnings.length).toBeGreaterThan(0);

    // width/height without viewBox synthesizes exact viewBox + warning
    const sized = sanitizeSvg(`<svg width="320" height="180"><rect width="10" height="10"/></svg>`);
    expect(sized.ok).toBe(true);
    if (!sized.ok) return;
    expect(sized.svg).toContain('viewBox="0 0 320 180"');
    expect(sized.warnings.some((w) => w.includes("320 180"))).toBe(true);
  });
});
