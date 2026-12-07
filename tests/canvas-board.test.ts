import { describe, expect, test } from "bun:test";
import { h, options as preactOptions, render } from "preact";
import { useRef } from "preact/hooks";
import {
  App,
  evaluateCanvasFocusAutoOpen,
  useCanvasAutoOpen,
} from "../src/board/app.tsx";
import {
  applyFocalZoom,
  clampScale,
  computeFitTransform,
  computePinchStep,
  useCanvasPanZoom,
  type CanvasTransform,
} from "../src/board/canvas-pan-zoom.ts";
import { TopBar } from "../src/board/top-bar.tsx";
import {
  resolveDrawerWidgets,
  resolveWidgetView,
  WIDGET_DEFINITIONS,
  WIDGET_REGISTRY,
} from "../src/board/widget-registry.tsx";
import {
  CanvasView,
  CanvasWidget,
  parseSafeSvgElement,
  readCanvasAutoOpenMuted,
  resetCanvasPrefsForTest,
  writeCanvasAutoOpenMuted,
} from "../src/board/widgets/canvas.tsx";
import type {
  ActionResult,
  BoardState,
  CanvasCue,
  CanvasPageView,
  CanvasState,
  DeckConfig,
  ServerMessage,
} from "../src/shared/types.ts";

class MiniNode {
  nodeType: number;
  tagName: string;
  localName: string;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attributes = new Map<string, string>();
  listeners = new Map<
    string,
    Array<{ fn: (e: any) => void; options: any }>
  >();
  style: Record<string, any> = {
    setProperty(k: string, v: string) {
      (this as any)[k] = v;
    },
  };
  data = "";
  value = "";
  disabled = false;
  className = "";
  capturedPointers = new Set<number>();
  rect = { left: 0, top: 0, width: 1000, height: 600 };
  bbox: { x: number; y: number; width: number; height: number } | null = null;
  innerHTMLWriteCount = 0;
  onclick: any = null;
  onchange: any = null;
  oninput: any = null;
  onpointerdown: any = null;
  onpointermove: any = null;
  onpointerup: any = null;
  onpointercancel: any = null;
  onkeydown: any = null;

  constructor(nodeType: number, tagName: string) {
    this.nodeType = nodeType;
    this.tagName = tagName;
    this.localName = tagName.toLowerCase();
  }

  get innerHTML(): string {
    return "";
  }

  set innerHTML(_v: string) {
    this.innerHTMLWriteCount += 1;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.data;
    return this.childNodes.map((c) => c.textContent).join("");
  }

  set textContent(v: string) {
    if (this.nodeType === 3) {
      this.data = v;
    } else {
      this.childNodes = v ? [new MiniNode(3, "#text")] : [];
      if (this.childNodes[0]) {
        this.childNodes[0].data = v;
        this.childNodes[0].parentNode = this;
      }
    }
  }

  get classList() {
    const getTokens = () =>
      (this.attributes.get("class") ?? this.className ?? "")
        .split(/\s+/)
        .filter(Boolean);
    const setTokens = (tokens: string[]) => {
      const joined = tokens.join(" ");
      this.className = joined;
      if (joined) this.attributes.set("class", joined);
      else this.attributes.delete("class");
    };
    return {
      add: (...cls: string[]) => {
        const set = new Set(getTokens());
        for (const c of cls) if (c) set.add(c);
        setTokens([...set]);
      },
      remove: (...cls: string[]) => {
        const removeSet = new Set(cls);
        setTokens(getTokens().filter((c) => !removeSet.has(c)));
      },
      contains: (c: string) => getTokens().includes(c),
    };
  }

  appendChild(child: MiniNode) {
    return this.insertBefore(child, null);
  }

  insertBefore(child: MiniNode, ref: MiniNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (ref === null) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
    }
    return child;
  }

  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k === "class") this.className = String(v);
  }

  removeAttribute(k: string) {
    this.attributes.delete(k);
    if (k === "class") this.className = "";
  }

  getAttribute(k: string) {
    if (k === "class") return this.attributes.get("class") ?? (this.className || null);
    return this.attributes.get(k) ?? null;
  }

  getBoundingClientRect() {
    return {
      ...this.rect,
      right: this.rect.left + this.rect.width,
      bottom: this.rect.top + this.rect.height,
    };
  }

  getBBox() {
    if (!this.bbox) {
      throw new Error("no bbox");
    }
    return this.bbox;
  }

  setPointerCapture(id: number) {
    this.capturedPointers.add(id);
  }

  releasePointerCapture(id: number) {
    this.capturedPointers.delete(id);
  }

  addEventListener(type: string, fn: (e: any) => void, options?: any) {
    const key = type.toLowerCase();
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key)!.push({ fn, options });
  }

  removeEventListener(type: string, fn: (e: any) => void) {
    const key = type.toLowerCase();
    const list = this.listeners.get(key);
    if (!list) return;
    this.listeners.set(
      key,
      list.filter((entry) => entry.fn !== fn),
    );
  }

  dispatch(type: string, event: any = {}) {
    let defaultPrevented = false;
    const ev = {
      type,
      target: this,
      currentTarget: this,
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {},
      get defaultPrevented() {
        return defaultPrevented;
      },
      ...event,
    };
    const key = type.toLowerCase();
    const list = this.listeners.get(key);
    if (list) {
      for (const entry of Array.from(list)) {
        entry.fn.call(this, ev);
      }
    }
    return ev;
  }

  cloneDeep(): MiniNode {
    const copy = new MiniNode(this.nodeType, this.tagName);
    copy.data = this.data;
    copy.className = this.className;
    copy.bbox = this.bbox ? { ...this.bbox } : null;
    for (const [k, v] of this.attributes) {
      copy.attributes.set(k, v);
    }
    for (const child of this.childNodes) {
      copy.appendChild(child.cloneDeep());
    }
    return copy;
  }

  find(pred: (n: MiniNode) => boolean): MiniNode | null {
    if (pred(this)) return this;
    for (const c of this.childNodes) {
      const found = c.find(pred);
      if (found) return found;
    }
    return null;
  }

  findAll(pred: (n: MiniNode) => boolean): MiniNode[] {
    const out: MiniNode[] = [];
    const walk = (n: MiniNode) => {
      if (pred(n)) out.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this);
    return out;
  }

  contains(target: MiniNode | null): boolean {
    if (!target) return false;
    let cur: MiniNode | null = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

function parseMiniXml(xml: string): {
  documentElement: MiniNode | null;
  getElementsByTagName(name: string): MiniNode[];
  getElementsByTagNameNS(ns: string, name: string): MiniNode[];
} {
  const trimmed = xml.trim();
  const buildResult = (root: MiniNode | null) => ({
    documentElement: root,
    getElementsByTagName(name: string) {
      if (!root) return [];
      const lower = name.toLowerCase();
      return root.findAll(
        (n) =>
          n.nodeType === 1 &&
          (lower === "*" || n.tagName.toLowerCase() === lower),
      );
    },
    getElementsByTagNameNS(_ns: string, name: string) {
      if (!root) return [];
      const lower = name.toLowerCase();
      return root.findAll(
        (n) =>
          n.nodeType === 1 &&
          (lower === "*" || n.localName.toLowerCase() === lower),
      );
    },
  });

  if (!trimmed || trimmed.includes("<<<BROKEN>>>") || !trimmed.startsWith("<")) {
    const errRoot = new MiniNode(1, "parsererror");
    errRoot.textContent = "XML Parsing Error: malformed markup";
    return buildResult(errRoot);
  }

  // Minimal deterministic XML tag parser sufficient for unit testing SVGs, nested <parsererror>, and non-SVG roots
  const stack: MiniNode[] = [];
  let root: MiniNode | null = null;
  const tagRegex = /<\/?([a-zA-Z0-9:_-]+)([^>]*)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(trimmed)) !== null) {
    const [full, tagName, attrsRaw, text] = match;
    if (text !== undefined) {
      const parent = stack[stack.length - 1];
      if (parent && text.trim()) {
        const tn = new MiniNode(3, "#text");
        tn.data = text;
        parent.appendChild(tn);
      }
      continue;
    }
    if (!tagName) continue;
    const isClose = full.startsWith("</");
    const isSelfClose = full.endsWith("/>");
    if (isClose) {
      const top = stack.pop();
      if (!top || top.tagName.toLowerCase() !== tagName.toLowerCase()) {
        const errRoot = new MiniNode(1, "parsererror");
        errRoot.textContent = `Mismatched closing tag </${tagName}>`;
        return buildResult(errRoot);
      }
      continue;
    }

    const node = new MiniNode(1, tagName);
    const attrRegex = /([a-zA-Z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let am: RegExpExecArray | null;
    while ((am = attrRegex.exec(attrsRaw ?? "")) !== null) {
      node.setAttribute(am[1]!, am[2] ?? am[3] ?? "");
    }
    if (node.getAttribute("data-bbox")) {
      const [x, y, w, h] = node.getAttribute("data-bbox")!.split(",").map(Number);
      node.bbox = { x: x!, y: y!, width: w!, height: h! };
    }
    if (stack.length === 0) {
      root = node;
    } else {
      stack[stack.length - 1]!.appendChild(node);
    }
    if (!isSelfClose) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    const errRoot = new MiniNode(1, "parsererror");
    errRoot.textContent = "Unclosed tag";
    return buildResult(errRoot);
  }
  return buildResult(root);
}

class FakeDOMParser {
  parseFromString(str: string, _type: string) {
    return parseMiniXml(str);
  }
}

function setupMiniDom(opts?: { throwingStorage?: boolean; innerWidth?: number }) {
  const prevDoc = (globalThis as any).document;
  const prevWin = (globalThis as any).window;
  const prevDOMParser = (globalThis as any).DOMParser;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevWebSocket = (globalThis as any).WebSocket;
  const prevFetch = globalThis.fetch;

  const viewportWidth = opts?.innerWidth ?? 1024;
  const windowListeners = new Map<string, Set<(e: any) => void>>();
  const docListeners = new Map<string, Set<(e: any) => void>>();
  let importNodeCalls = 0;

  let activeWs: FakeWebSocket | null = null;
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 1;
    url: string;
    sent: string[] = [];
    wsListeners = new Map<string, Set<(e: any) => void>>();

    constructor(url: string) {
      this.url = url;
      activeWs = this;
    }

    addEventListener(type: string, fn: (e: any) => void) {
      if (!this.wsListeners.has(type)) this.wsListeners.set(type, new Set());
      this.wsListeners.get(type)!.add(fn);
    }

    removeEventListener(type: string, fn: (e: any) => void) {
      this.wsListeners.get(type)?.delete(fn);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.readyState = 3;
    }

    emit(type: string, event: any = {}) {
      const set = this.wsListeners.get(type);
      if (set) {
        for (const fn of Array.from(set)) fn(event);
      }
    }
  }

  const docElement = new MiniNode(1, "HTML");
  (docElement as any).dataset = {};

  const doc = {
    documentElement: docElement,
    visibilityState: "visible",
    createElement(tag: string) {
      return new MiniNode(1, tag.toUpperCase());
    },
    createElementNS(_ns: string, tag: string) {
      return new MiniNode(1, tag.toUpperCase());
    },
    createTextNode(text: string) {
      const n = new MiniNode(3, "#text");
      n.data = String(text);
      return n;
    },
    importNode(node: MiniNode, deep: boolean) {
      importNodeCalls += 1;
      return deep ? node.cloneDeep() : new MiniNode(node.nodeType, node.tagName);
    },
    querySelector(_sel: string) {
      return null;
    },
    addEventListener(type: string, fn: (e: any) => void) {
      const k = type.toLowerCase();
      if (!docListeners.has(k)) docListeners.set(k, new Set());
      docListeners.get(k)!.add(fn);
    },
    removeEventListener(type: string, fn: (e: any) => void) {
      docListeners.get(type.toLowerCase())?.delete(fn);
    },
    dispatch(type: string, event: any = {}) {
      const set = docListeners.get(type.toLowerCase());
      if (set) {
        for (const fn of Array.from(set)) fn({ type, ...event });
      }
    },
  };

  const storageMap = new Map<string, string>();
  const fakeStorage = opts?.throwingStorage
    ? {
        getItem() {
          throw new Error("SecurityError: storage disabled");
        },
        setItem() {
          throw new Error("QuotaExceededError: private mode");
        },
        removeItem() {
          throw new Error("SecurityError");
        },
      }
    : {
        getItem(k: string) {
          return storageMap.get(k) ?? null;
        },
        setItem(k: string, v: string) {
          storageMap.set(k, String(v));
        },
        removeItem(k: string) {
          storageMap.delete(k);
        },
      };

  const win = {
    innerWidth: viewportWidth,
    location: { protocol: "http:", host: "127.0.0.1:8765", reload() {} },
    localStorage: fakeStorage,
    matchMedia(query: string) {
      const maxMatch = /max-width:\s*(\d+)px/.exec(query);
      const matches = maxMatch ? viewportWidth <= Number(maxMatch[1]) : false;
      return {
        matches,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      };
    },
    addEventListener(type: string, fn: (e: any) => void) {
      const k = type.toLowerCase();
      if (!windowListeners.has(k)) windowListeners.set(k, new Set());
      windowListeners.get(k)!.add(fn);
    },
    removeEventListener(type: string, fn: (e: any) => void) {
      windowListeners.get(type.toLowerCase())?.delete(fn);
    },
    dispatch(type: string, event: any = {}) {
      let defaultPrevented = false;
      const ev = {
        type,
        preventDefault() {
          defaultPrevented = true;
        },
        get defaultPrevented() {
          return defaultPrevented;
        },
        ...event,
      };
      const set = windowListeners.get(type.toLowerCase());
      if (set) {
        for (const fn of Array.from(set)) fn(ev);
      }
      return ev;
    },
  };

  (globalThis as any).document = doc;
  (globalThis as any).window = win;
  (globalThis as any).DOMParser = FakeDOMParser;
  (globalThis as any).localStorage = fakeStorage;
  (globalThis as any).WebSocket = FakeWebSocket;

  const container = new MiniNode(1, "DIV");
  const prevDebounce = preactOptions.debounceRendering;
  const renderQueue: Array<() => void> = [];
  preactOptions.debounceRendering = (cb) => {
    renderQueue.push(cb);
  };
  const prevRaf = preactOptions.requestAnimationFrame;
  const rafQueue: Array<() => void> = [];
  preactOptions.requestAnimationFrame = (cb) => {
    rafQueue.push(cb);
  };
  const flushEffects = () => {
    let guard = 0;
    while ((renderQueue.length > 0 || rafQueue.length > 0) && guard < 30) {
      guard += 1;
      if (renderQueue.length > 0) {
        const renders = renderQueue.splice(0, renderQueue.length);
        for (const cb of renders) cb();
        continue;
      }
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const cb of batch) cb();
    }
  };

  let nowMs = 100_000;
  let nextId = 1;
  const timeouts = new Map<number, { at: number; fn: () => void }>();

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origDateNow = Date.now;

  Date.now = () => nowMs;
  (globalThis as any).setTimeout = (fn: () => void, ms = 0) => {
    const id = nextId++;
    timeouts.set(id, { at: nowMs + Math.max(0, ms), fn });
    return id;
  };
  (globalThis as any).clearTimeout = (id: any) => {
    timeouts.delete(Number(id));
  };

  resetCanvasPrefsForTest();

  return {
    doc,
    win,
    container,
    storageMap,
    getImportNodeCalls: () => importNodeCalls,
    flushEffects,
    async flushAsync() {
      await new Promise<void>((resolve) => origSetTimeout(resolve, 0));
      flushEffects();
    },
    renderNode(vnode: any) {
      render(vnode, container as any);
      flushEffects();
    },
    pushWsMessage(msg: ServerMessage) {
      activeWs?.emit("message", { data: JSON.stringify(msg) });
      flushEffects();
    },
    advanceBy(ms: number) {
      const target = nowMs + Math.max(0, ms);
      while (true) {
        let earliest = Infinity;
        let id = -1;
        for (const [k, v] of timeouts) {
          if (v.at <= target && v.at < earliest) {
            earliest = v.at;
            id = k;
          }
        }
        if (id < 0) break;
        nowMs = earliest;
        const entry = timeouts.get(id);
        timeouts.delete(id);
        entry?.fn();
        flushEffects();
      }
      nowMs = target;
      flushEffects();
    },
    teardown() {
      render(null, container as any);
      flushEffects();
      preactOptions.debounceRendering = prevDebounce;
      preactOptions.requestAnimationFrame = prevRaf;
      (globalThis as any).document = prevDoc;
      (globalThis as any).window = prevWin;
      (globalThis as any).DOMParser = prevDOMParser;
      (globalThis as any).localStorage = prevLocalStorage;
      (globalThis as any).WebSocket = prevWebSocket;
      globalThis.fetch = prevFetch;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      Date.now = origDateNow;
      resetCanvasPrefsForTest();
    },
  };
}

function makeCanvasState(overrides?: Partial<CanvasState>): CanvasState {
  const defaultPage: CanvasPageView = {
    id: "p1",
    title: "Architecture",
    format: "mermaid",
    width: 800,
    height: 400,
    rev: 1,
    updatedAt: "2026-01-01T00:00:00Z",
    inlineSvg:
      '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400" viewBox="0 0 800 400"><g id="node-a" data-bbox="100,100,120,60"><rect width="120" height="60"/></g><g data-id="special[1]" data-bbox="300,150,100,50"><rect width="100" height="50"/></g></svg>',
    svgUrl: "/api/canvas/b1/p1.svg?rev=1",
  };
  return {
    available: true,
    boards: [
      {
        id: "b1",
        title: "Main Board",
        pageCount: 1,
        activePageId: "p1",
        rev: 1,
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    activeBoardId: "b1",
    activePageId: "p1",
    activeBoardPages: [
      {
        id: "p1",
        title: "Architecture",
        format: "mermaid",
        rev: 1,
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    activePage: defaultPage,
    focusSeq: 0,
    contentSeq: 1,
    cue: null,
    d2Available: false,
    ...overrides,
  };
}

describe("Canvas Pan/Zoom pure math helpers", () => {
  test("clampScale clamps to [0.25, 6] by default and handles non-finite inputs", () => {
    expect(clampScale(1)).toBe(1);
    expect(clampScale(0.1)).toBe(0.25);
    expect(clampScale(12)).toBe(6);
    expect(clampScale(0.5, 0.5, 2)).toBe(0.5);
    expect(clampScale(3, 0.5, 2)).toBe(2);
    expect(clampScale(Number.NaN)).toBe(1);
    expect(clampScale(Number.POSITIVE_INFINITY)).toBe(1);
  });

  test("computeFitTransform centers content with padding and clamps scale", () => {
    const fit = computeFitTransform(
      { width: 1000, height: 600 },
      { width: 2000, height: 1000 },
      24,
    );
    // availW = 952 -> 952/2000 = 0.476; availH = 552 -> 552/1000 = 0.552
    expect(fit.scale).toBeCloseTo(0.476, 6);
    expect(fit.tx).toBeCloseTo(24, 6);
    expect(fit.ty).toBeCloseTo((600 - 1000 * 0.476) / 2, 6);

    // Invalid/zero dimensions fall back cleanly
    expect(computeFitTransform({ width: 0, height: 600 }, { width: 400, height: 300 })).toEqual({
      tx: 0,
      ty: 0,
      scale: 1,
    });
  });

  test("applyFocalZoom keeps the content point under the focal point stationary", () => {
    const start: CanvasTransform = { tx: 40, ty: -20, scale: 1.5 };
    const focal = { x: 340, y: 280 };
    const contentBeforeX = (focal.x - start.tx) / start.scale;
    const contentBeforeY = (focal.y - start.ty) / start.scale;

    const next = applyFocalZoom(start, 3.0, focal);
    expect(next.scale).toBe(3);

    const screenAfterX = next.tx + contentBeforeX * next.scale;
    const screenAfterY = next.ty + contentBeforeY * next.scale;
    expect(screenAfterX).toBeCloseTo(focal.x, 6);
    expect(screenAfterY).toBeCloseTo(focal.y, 6);
  });

  test("computePinchStep simultaneously zooms around midpoint and pans with midpoint shift", () => {
    const start: CanvasTransform = { tx: 10, ty: 20, scale: 1 };
    // Two fingers 100px apart centered at (200, 200) move to 200px apart centered at (230, 210)
    const next = computePinchStep(
      { x: 150, y: 200 },
      { x: 250, y: 200 },
      { x: 130, y: 210 },
      { x: 330, y: 210 },
      start,
    );
    expect(next.scale).toBeCloseTo(2, 6);
    // Content point under prevMid (200, 200) is (190, 180). After pinch it must land at nextMid (230, 210).
    expect(next.tx + 190 * next.scale).toBeCloseTo(230, 6);
    expect(next.ty + 180 * next.scale).toBeCloseTo(210, 6);
  });
});

describe("useCanvasPanZoom hook behavior", () => {
  test("auto-fits on pageKey change, preserves pan/zoom across rev updates, and blocks iPadOS Safari gesturestart/gesturechange", () => {
    const dom = setupMiniDom();
    try {
      let latestApi: ReturnType<typeof useCanvasPanZoom> | null = null;
      let stageNode: MiniNode | null = null;

      function Harness(props: {
        pageKey: string | null;
        width: number;
        height: number;
        rev: number;
      }) {
        const ref = useRef<any>(null);
        const api = useCanvasPanZoom({
          viewportRef: ref,
          contentWidth: props.width,
          contentHeight: props.height,
          pageKey: props.pageKey,
        });
        latestApi = api;
        return h("div", {
          ref: (el: any) => {
            ref.current = el;
            stageNode = el;
          },
          class: "test-stage",
          "data-rev": String(props.rev),
        });
      }

      dom.renderNode(
        h(Harness, { pageKey: "b1:p1", width: 2000, height: 1000, rev: 1 }),
      );
      expect(stageNode).not.toBeNull();

      // Initial mount auto-fits 2000x1000 into 1000x600 viewport
      const fitted = { ...latestApi!.transform };
      expect(fitted.scale).toBeCloseTo(0.476, 3);

      // Safari gesturestart and gesturechange listeners are attached with passive: false and preventDefault
      const gsListeners = stageNode!.listeners.get("gesturestart") ?? [];
      const gcListeners = stageNode!.listeners.get("gesturechange") ?? [];
      expect(gsListeners.length).toBeGreaterThan(0);
      expect(gcListeners.length).toBeGreaterThan(0);
      expect(gsListeners[0]!.options?.passive).toBe(false);
      expect(gcListeners[0]!.options?.passive).toBe(false);
      const gsEv = stageNode!.dispatch("gesturestart");
      const gcEv = stageNode!.dispatch("gesturechange");
      expect(gsEv.defaultPrevented).toBe(true);
      expect(gcEv.defaultPrevented).toBe(true);

      // 1-finger pan shifts tx/ty and captures pointer
      stageNode!.dispatch("pointerdown", {
        pointerId: 1,
        pointerType: "touch",
        button: 0,
        clientX: 100,
        clientY: 100,
      });
      expect(stageNode!.capturedPointers.has(1)).toBe(true);
      stageNode!.dispatch("pointermove", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 150,
        clientY: 130,
      });
      stageNode!.dispatch("pointerup", {
        pointerId: 1,
        pointerType: "touch",
        clientX: 150,
        clientY: 130,
      });
      dom.flushEffects();
      expect(latestApi!.transform.tx).toBeCloseTo(fitted.tx + 50, 4);
      expect(latestApi!.transform.ty).toBeCloseTo(fitted.ty + 30, 4);

      const panned = { ...latestApi!.transform };

      // In-place rev update on SAME pageKey MUST preserve user pan/zoom!
      dom.renderNode(
        h(Harness, { pageKey: "b1:p1", width: 2000, height: 1000, rev: 2 }),
      );
      expect(latestApi!.transform.tx).toBeCloseTo(panned.tx, 4);
      expect(latestApi!.transform.ty).toBeCloseTo(panned.ty, 4);
      expect(latestApi!.transform.scale).toBeCloseTo(panned.scale, 4);

      // Switching to a NEW pageKey auto-fits the new page
      dom.renderNode(
        h(Harness, { pageKey: "b1:p2", width: 500, height: 500, rev: 1 }),
      );
      expect(latestApi!.transform.scale).toBeCloseTo(552 / 500, 3);

      // 2-finger pinch zoom scales up around midpoint
      const beforePinchScale = latestApi!.transform.scale;
      stageNode!.dispatch("pointerdown", {
        pointerId: 10,
        pointerType: "touch",
        button: 0,
        clientX: 400,
        clientY: 300,
      });
      stageNode!.dispatch("pointerdown", {
        pointerId: 11,
        pointerType: "touch",
        button: 0,
        clientX: 500,
        clientY: 300,
      });
      stageNode!.dispatch("pointermove", {
        pointerId: 11,
        pointerType: "touch",
        clientX: 600,
        clientY: 300,
      });
      stageNode!.dispatch("pointerup", {
        pointerId: 10,
        pointerType: "touch",
        clientX: 400,
        clientY: 300,
      });
      stageNode!.dispatch("pointerup", {
        pointerId: 11,
        pointerType: "touch",
        clientX: 600,
        clientY: 300,
      });
      dom.flushEffects();
      expect(latestApi!.transform.scale).toBeGreaterThan(beforePinchScale * 1.5);

      // Mouse wheel zooms at cursor and prevents default
      const beforeWheelScale = latestApi!.transform.scale;
      const wheelEv = stageNode!.dispatch("wheel", {
        deltaY: -120,
        clientX: 500,
        clientY: 300,
        ctrlKey: false,
      });
      dom.flushEffects();
      expect(wheelEv.defaultPrevented).toBe(true);
      expect(latestApi!.transform.scale).toBeGreaterThan(beforeWheelScale);

      // Double-tap resets to Fit
      stageNode!.dispatch("pointerdown", {
        pointerId: 20,
        pointerType: "touch",
        button: 0,
        clientX: 500,
        clientY: 300,
      });
      stageNode!.dispatch("pointerup", {
        pointerId: 20,
        pointerType: "touch",
        clientX: 500,
        clientY: 300,
      });
      dom.advanceBy(100);
      stageNode!.dispatch("pointerdown", {
        pointerId: 21,
        pointerType: "touch",
        button: 0,
        clientX: 502,
        clientY: 301,
      });
      stageNode!.dispatch("pointerup", {
        pointerId: 21,
        pointerType: "touch",
        clientX: 502,
        clientY: 301,
      });
      dom.flushEffects();
      expect(latestApi!.transform.scale).toBeCloseTo(552 / 500, 3);
    } finally {
      dom.teardown();
    }
  });
});

describe("parseSafeSvgElement (Fail-Closed SVG Parsing)", () => {
  test("parses valid SVG via DOMParser and imports via doc.importNode", () => {
    const dom = setupMiniDom();
    try {
      const res = parseSafeSvgElement(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100"/></svg>',
        dom.doc as any,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.element.tagName.toLowerCase()).toBe("svg");
      }
      expect(dom.getImportNodeCalls()).toBe(1);
    } finally {
      dom.teardown();
    }
  });

  test("fails closed on malformed SVG (<parsererror>) and nested parsererror", () => {
    const dom = setupMiniDom();
    try {
      const malformed = parseSafeSvgElement("<<<BROKEN>>>", dom.doc as any);
      expect(malformed.ok).toBe(false);

      const nestedErr = parseSafeSvgElement(
        "<svg><PARSERERROR>bad xml</PARSERERROR></svg>",
        dom.doc as any,
      );
      expect(nestedErr.ok).toBe(false);
    } finally {
      dom.teardown();
    }
  });

  test("fails closed on non-SVG root elements and empty strings", () => {
    const dom = setupMiniDom();
    try {
      const htmlRes = parseSafeSvgElement("<html><body>hi</body></html>", dom.doc as any);
      expect(htmlRes.ok).toBe(false);

      const divRes = parseSafeSvgElement("<div>nope</div>", dom.doc as any);
      expect(divRes.ok).toBe(false);

      const emptyRes = parseSafeSvgElement("   ", dom.doc as any);
      expect(emptyRes.ok).toBe(false);
    } finally {
      dom.teardown();
    }
  });
});

describe("CanvasView minimalist stage, title tag, floating HUD pill, svgUrl fetch, and Cue walkthrough", () => {
  test("renders non-modal CanvasView without secondary header/Back button, mounts inlineSvg safely, shows discreet top-left title tag, and toggles Paper/Face without re-mounting SVG", () => {
    const dom = setupMiniDom({ throwingStorage: true });
    try {
      const sent: Array<{ action: string; payload: unknown }> = [];

      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: makeCanvasState(),
          sendAction: async (action, payload) => {
            sent.push({ action, payload });
            return { ok: true, code: "ok" };
          },
        }),
      );

      // No legacy modal drawer, secondary header, or ← Board button
      expect(dom.container.find((n) => n.className.includes("canvas-drawer"))).toBeNull();
      expect(dom.container.find((n) => n.className.includes("canvas-header"))).toBeNull();
      expect(dom.container.find((n) => n.className.includes("canvas-back-btn"))).toBeNull();
      expect(dom.container.find((n) => n.className.includes("canvas-view"))).not.toBeNull();

      // Discreet top-left paper title tag shows board badge (non-default board "b1") + page title
      const titleTag = dom.container.find((n) =>
        n.className.includes("canvas-paper-title"),
      )!;
      expect(titleTag).not.toBeNull();
      expect(titleTag.textContent).toContain("Main Board");
      expect(titleTag.textContent).toContain("Architecture");

      // Single-page board omits page stepper in HUD pill, keeping Fit, Paper/Face, and ⋯
      const hudPill = dom.container.find((n) =>
        n.className.includes("canvas-hud-pill"),
      )!;
      expect(hudPill).not.toBeNull();
      expect(hudPill.find((n) => n.getAttribute("aria-label") === "Next page")).toBeNull();
      expect(hudPill.find((n) => n.getAttribute("aria-label") === "Fit diagram to screen")).not.toBeNull();
      const moreBtn = hudPill.find(
        (n) => n.tagName === "BUTTON" && n.getAttribute("aria-haspopup") === "menu",
      )!;
      expect(moreBtn).not.toBeNull();
      expect(moreBtn.getAttribute("aria-expanded")).toBe("false");

      const stage = dom.container.find((n) => n.className.includes("canvas-stage"))!;
      expect(stage.getAttribute("data-canvas-theme")).toBe("paper");

      // SVG mounted via importNode, never innerHTML
      const svgHost = dom.container.find((n) => n.className.includes("canvas-svg-host"))!;
      expect(svgHost.innerHTMLWriteCount).toBe(0);
      expect(dom.getImportNodeCalls()).toBe(1);
      expect(svgHost.find((n) => n.tagName.toLowerCase() === "svg")).not.toBeNull();

      // Toggle Paper -> Face via HUD pill: updates data-canvas-theme with ZERO re-mount of SVG
      const themeBtn = hudPill.find(
        (n) =>
          n.tagName === "BUTTON" &&
          (n.getAttribute("aria-label") ?? "").toLowerCase().includes("theme"),
      )!;
      expect(themeBtn.textContent).toContain("Paper");
      themeBtn.dispatch("click");
      dom.flushEffects();
      expect(stage.getAttribute("data-canvas-theme")).toBe("face");
      expect(themeBtn.textContent).toContain("Face");
      expect(dom.getImportNodeCalls()).toBe(1);

      // Default single board hides compact board badge in title tag
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: makeCanvasState({
            activeBoardId: "default",
            boards: [
              {
                id: "default",
                title: "Default",
                pageCount: 1,
                activePageId: "p1",
                rev: 1,
                updatedAt: "2026-01-01T00:00:00Z",
              },
            ],
          }),
          sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
        }),
      );
      expect(
        dom.container.find((n) => n.className.includes("canvas-paper-board-badge")),
      ).toBeNull();
      expect(
        dom.container.find((n) => n.className.includes("canvas-paper-title"))!.textContent,
      ).toContain("Architecture");
    } finally {
      dom.teardown();
    }
  });

  test("shows conditional ← 1/N → page controls inside floating HUD pill when active board has multiple pages", () => {
    const dom = setupMiniDom();
    try {
      const sent: Array<{ action: string; payload: unknown }> = [];
      const multiPageState = makeCanvasState({
        activeBoardPages: [
          { id: "p1", title: "Step 1", format: "mermaid", rev: 1, updatedAt: "2026-01-01T00:00:00Z" },
          { id: "p2", title: "Step 2", format: "mermaid", rev: 1, updatedAt: "2026-01-01T00:00:00Z" },
        ],
      });

      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: multiPageState,
          sendAction: async (action, payload) => {
            sent.push({ action, payload });
            return { ok: true, code: "ok" };
          },
        }),
      );

      const hudPill = dom.container.find((n) =>
        n.className.includes("canvas-hud-pill"),
      )!;
      expect(hudPill.textContent).toContain("1/2");
      const prevBtn = hudPill.find(
        (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Previous page",
      )!;
      const nextBtn = hudPill.find(
        (n) => n.tagName === "BUTTON" && n.getAttribute("aria-label") === "Next page",
      )!;
      expect(prevBtn.disabled).toBe(true);
      expect(nextBtn.disabled).toBe(false);

      nextBtn.dispatch("click");
      expect(sent).toEqual([
        { action: "selectPage", payload: { boardId: "b1", pageId: "p2" } },
      ]);
    } finally {
      dom.teardown();
    }
  });

  test("fetches svgUrl with cache: no-store when inlineSvg is omitted and renders error card on failure", async () => {
    const dom = setupMiniDom();
    try {
      const fetchCalls: Array<{ url: string; cache?: string; signal?: AbortSignal }> = [];
      globalThis.fetch = (async (url: any, init?: any) => {
        fetchCalls.push({
          url: String(url),
          cache: init?.cache,
          signal: init?.signal,
        });
        return new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><circle cx="50" cy="50" r="40"/></svg>',
          { status: 200, headers: { "Content-Type": "image/svg+xml" } },
        );
      }) as any;

      const stateNoInline = makeCanvasState({
        activePage: {
          id: "p-large",
          title: "Large Diagram",
          format: "d2",
          width: 600,
          height: 300,
          rev: 2,
          updatedAt: "2026-01-01T00:00:00Z",
          svgUrl: "/api/canvas/b1/p-large.svg?rev=2",
        },
      });

      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: stateNoInline,
          sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
        }),
      );

      await dom.flushAsync();

      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.url).toBe("/api/canvas/b1/p-large.svg?rev=2");
      expect(fetchCalls[0]!.cache).toBe("no-store");
      expect(fetchCalls[0]!.signal).toBeDefined();

      const svgHost = dom.container.find((n) => n.className.includes("canvas-svg-host"))!;
      expect(svgHost.find((n) => n.tagName.toLowerCase() === "circle")).not.toBeNull();

      // HTTP error renders readable error card
      globalThis.fetch = (async () =>
        new Response("Internal Error", { status: 500 })) as any;

      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: makeCanvasState({
            activePage: {
              id: "p-fail",
              title: "Broken Fetch",
              format: "svg",
              width: 400,
              height: 300,
              rev: 1,
              updatedAt: "2026-01-01T00:00:00Z",
              svgUrl: "/api/canvas/b1/p-fail.svg?rev=1",
            },
          }),
          sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
        }),
      );
      await dom.flushAsync();
      const errCard = dom.container.find((n) => n.className.includes("canvas-error-card"));
      expect(errCard).not.toBeNull();
      expect(errCard!.textContent).toContain("500");
    } finally {
      dom.teardown();
    }
  });

  test("replaces transform layer cleanly on page switch and caches fetched svgUrl by rev without refetch jitter", async () => {
    const dom = setupMiniDom();
    try {
      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount += 1;
        return new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 400"><rect id="big-box" width="1200" height="400"/></svg>',
          { status: 200, headers: { "Content-Type": "image/svg+xml" } },
        );
      }) as any;

      const noopAction = async (): Promise<ActionResult> => ({ ok: true, code: "ok" });
      const page1State = makeCanvasState({
        activePageId: "p1",
        activePage: {
          id: "p1",
          title: "Small Page",
          format: "mermaid",
          width: 400,
          height: 200,
          rev: 1,
          updatedAt: "2026-01-01T00:00:00Z",
          inlineSvg:
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect id="p1-box" width="400" height="200"/></svg>',
          svgUrl: "/api/canvas/b1/p1.svg?rev=1",
        },
      });
      const page2State = makeCanvasState({
        activePageId: "p2",
        activePage: {
          id: "p2",
          title: "Large Fetched Page",
          format: "d2",
          width: 1200,
          height: 400,
          rev: 1,
          updatedAt: "2026-01-01T00:00:00Z",
          svgUrl: "/api/canvas/b1/p2.svg?rev=1",
        },
      });

      dom.renderNode(
        h(CanvasView, { compact: false, locked: false, state: page1State, sendAction: noopAction }),
      );
      const layer1 = dom.container.find((n) => n.className.includes("canvas-transform-layer"))!;

      // Switch to fetched >32KB page 2 -> fresh transform layer node & 1 fetch
      dom.renderNode(
        h(CanvasView, { compact: false, locked: false, state: page2State, sendAction: noopAction }),
      );
      await dom.flushAsync();
      const layer2 = dom.container.find((n) => n.className.includes("canvas-transform-layer"))!;
      expect(layer2).not.toBe(layer1);
      expect(fetchCount).toBe(1);
      expect(layer2.find((n) => n.getAttribute("id") === "big-box")).not.toBeNull();

      // Switch back to page 1, then return to page 2 -> instant cache hit (still 1 fetch!)
      dom.renderNode(
        h(CanvasView, { compact: false, locked: false, state: page1State, sendAction: noopAction }),
      );
      dom.renderNode(
        h(CanvasView, { compact: false, locked: false, state: page2State, sendAction: noopAction }),
      );
      expect(fetchCount).toBe(1);
      const layer2Again = dom.container.find((n) =>
        n.className.includes("canvas-transform-layer"),
      )!;
      expect(layer2Again.find((n) => n.getAttribute("id") === "big-box")).not.toBeNull();
    } finally {
      dom.teardown();
    }
  });

  test("applies cue highlight to matching id/data-id nodes safely, shows dismissible caption above HUD pill, and cleans up after durationMs", () => {
    const dom = setupMiniDom();
    try {
      const cue: CanvasCue = {
        seq: 1,
        boardId: "b1",
        pageId: "p1",
        ids: ["node-a", "special[1]"],
        caption: "Traffic enters here",
        highlight: true,
        zoom: "ids",
        durationMs: 3000,
        issuedAt: "2026-01-01T00:00:00Z",
      };

      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: makeCanvasState({ cue }),
          sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
        }),
      );

      const nodeA = dom.container.find((n) => n.getAttribute("id") === "node-a")!;
      const special = dom.container.find((n) => n.getAttribute("data-id") === "special[1]")!;
      expect(nodeA.classList.contains("canvas-cue-highlight")).toBe(true);
      expect(special.classList.contains("canvas-cue-highlight")).toBe(true);

      const captionEl = dom.container.find((n) =>
        n.className.includes("canvas-cue-caption"),
      );
      expect(captionEl).not.toBeNull();
      expect(captionEl!.textContent).toContain("Traffic enters here");

      // After durationMs, highlight and caption clean up automatically
      dom.advanceBy(3000);
      expect(nodeA.classList.contains("canvas-cue-highlight")).toBe(false);
      expect(special.classList.contains("canvas-cue-highlight")).toBe(false);
      expect(
        dom.container.find((n) => n.className.includes("canvas-cue-caption")),
      ).toBeNull();
    } finally {
      dom.teardown();
    }
  });

  test("renders clean empty state with CLI command and CanvasWidget grid summary", () => {
    const dom = setupMiniDom();
    try {
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: makeCanvasState({
            boards: [],
            activeBoardId: null,
            activePageId: null,
            activeBoardPages: [],
            activePage: null,
            contentSeq: 0,
          }),
          sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
        }),
      );
      expect(dom.container.textContent).toContain(
        'omaslate-canvas set diagram.mmd --board arch --title "Flow" --focus',
      );
      expect(
        dom.container.find((n) => n.className.includes("canvas-paper-title")),
      ).toBeNull();

      dom.renderNode(
        h(CanvasWidget, {
          config: { id: "canvas", type: "canvas", title: "Agent Canvas" },
          state: makeCanvasState(),
          locked: false,
          sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
        }),
      );
      expect(dom.container.textContent).toContain("Architecture");
    } finally {
      dom.teardown();
    }
  });

  test("⋯ overflow popover handles board select, 1:1 zoom reset, auto-open mute toggle, 2-tap Clear with lock guard, outside-click dismiss, and Escape layering", () => {
    const dom = setupMiniDom();
    try {
      const sent: Array<{ action: string; payload: unknown }> = [];
      let exitCalls = 0;

      const multiBoardState = makeCanvasState({
        boards: [
          {
            id: "b1",
            title: "Board One",
            pageCount: 2,
            activePageId: "p1",
            rev: 1,
            updatedAt: "2026-01-01T00:00:00Z",
          },
          {
            id: "b2",
            title: "Board Two",
            pageCount: 1,
            activePageId: "p3",
            rev: 1,
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
        activePage: {
          id: "p1",
          title: "Large Arch",
          format: "mermaid",
          width: 2000,
          height: 1000,
          rev: 1,
          updatedAt: "2026-01-01T00:00:00Z",
          inlineSvg: '<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="1000"><rect width="2000" height="1000"/></svg>',
          svgUrl: "/api/canvas/b1/p1.svg?rev=1",
        },
      });

      const renderView = (locked: boolean, state = multiBoardState) => {
        dom.renderNode(
          h(CanvasView, {
            compact: false,
            locked,
            state,
            onExit: () => {
              exitCalls += 1;
            },
            sendAction: async (action, payload) => {
              sent.push({ action, payload });
              return { ok: true, code: "ok" };
            },
          }),
        );
      };

      renderView(false);

      const getMoreBtn = () =>
        dom.container.find(
          (n) => n.tagName === "BUTTON" && n.getAttribute("aria-haspopup") === "menu",
        )!;
      const getPopover = () =>
        dom.container.find((n) => n.className.includes("canvas-more-popover"));

      expect(getPopover()).toBeNull();

      // Open popover
      getMoreBtn().dispatch("click");
      dom.flushEffects();
      expect(getMoreBtn().getAttribute("aria-expanded")).toBe("true");
      expect(getPopover()).not.toBeNull();

      // Board selector dispatches selectBoard
      const select = getPopover()!.find((n) => n.tagName === "SELECT")!;
      expect(select).not.toBeNull();
      select.value = "b2";
      select.dispatch("change", { currentTarget: select, target: select });
      dom.flushEffects();
      expect(sent[0]).toEqual({ action: "selectBoard", payload: { boardId: "b2" } });

      // Reopen popover if selecting board closed it
      if (!getPopover()) {
        getMoreBtn().dispatch("click");
        dom.flushEffects();
      }

      // Actual size (1:1) resets scale to 1 and closes popover
      const oneToOneBtn = getPopover()!.find(
        (n) => n.tagName === "BUTTON" && n.textContent.includes("1:1"),
      )!;
      expect(oneToOneBtn).not.toBeNull();
      oneToOneBtn.dispatch("click");
      dom.flushEffects();
      expect(getPopover()).toBeNull();
      const transformLayer = dom.container.find((n) =>
        n.className.includes("canvas-transform-layer"),
      )!;
      expect(String(transformLayer.style.transform)).toContain("scale(1)");

      // Reopen popover -> toggle Auto-open on focus -> persists mute preference
      getMoreBtn().dispatch("click");
      dom.flushEffects();
      const muteBtn = getPopover()!.find(
        (n) =>
          n.tagName === "BUTTON" &&
          n.textContent.toLowerCase().includes("auto-open"),
      )!;
      expect(readCanvasAutoOpenMuted()).toBe(false);
      muteBtn.dispatch("click");
      dom.flushEffects();
      expect(readCanvasAutoOpenMuted()).toBe(true);
      expect(dom.storageMap.get("omaslate:canvas-auto-open-muted")).toBe("1");

      // 2-tap Clear: tap 1 arms Confirm?, auto-resets after 4s
      const clearBtn = () =>
        getPopover()!.find((n) => n.className.includes("canvas-clear-btn"))!;
      expect(clearBtn().textContent).toContain("Clear");
      clearBtn().dispatch("click");
      dom.flushEffects();
      expect(clearBtn().textContent).toContain("Confirm?");
      expect(sent).toHaveLength(1);

      dom.advanceBy(4000);
      expect(clearBtn().textContent).toContain("Clear");

      // Tap 1 + Tap 2 within 4s sends clear action
      clearBtn().dispatch("click");
      dom.flushEffects();
      expect(clearBtn().textContent).toContain("Confirm?");
      clearBtn().dispatch("click");
      dom.flushEffects();
      expect(sent[1]).toEqual({ action: "clear", payload: { boardId: "b1" } });

      // Outside click closes popover
      if (!getPopover()) {
        getMoreBtn().dispatch("click");
        dom.flushEffects();
      }
      expect(getPopover()).not.toBeNull();
      const stage = dom.container.find((n) => n.className.includes("canvas-stage"))!;
      dom.doc.dispatch("pointerdown", { target: stage });
      dom.flushEffects();
      expect(getPopover()).toBeNull();

      // Escape closes popover FIRST without calling onExit; second Escape calls onExit
      getMoreBtn().dispatch("click");
      dom.flushEffects();
      expect(getPopover()).not.toBeNull();
      dom.win.dispatch("keydown", { key: "Escape" });
      dom.flushEffects();
      expect(getPopover()).toBeNull();
      expect(exitCalls).toBe(0);

      dom.win.dispatch("keydown", { key: "Escape" });
      dom.flushEffects();
      expect(exitCalls).toBe(1);

      // Locked disables Clear button with clear lock title
      renderView(true);
      getMoreBtn().dispatch("click");
      dom.flushEffects();
      expect(clearBtn().disabled).toBe(true);
      expect((clearBtn().getAttribute("title") ?? "").toLowerCase()).toContain("locked");
    } finally {
      dom.teardown();
    }
  });
});

describe("Canvas Registration and Focus Auto-Open", () => {
  test("keeps canvas in WIDGET_DEFINITIONS for resolveWidgetView without registering an on-touch drawer", () => {
    expect(WIDGET_REGISTRY["canvas"]).toBe(CanvasWidget);
    expect(resolveWidgetView("canvas")).toBe(CanvasWidget);

    const def = WIDGET_DEFINITIONS["canvas"];
    expect(def).toBeDefined();
    expect(def!.drawer).toBeUndefined();

    const config: DeckConfig = {
      face: "airport",
      grid: { columns: 2 },
      widgets: [{ id: "system-clock", enabled: true }],
    };
    const drawers = resolveDrawerWidgets(config);
    expect(drawers.map((d) => d.id)).toEqual([
      "numpad",
      "snippets",
      "superwhisper",
    ]);
  });

  test("evaluateCanvasFocusAutoOpen & useCanvasAutoOpen never auto-open on initial reload, open on increment, and respect mute", () => {
    // Pure state transitions
    expect(evaluateCanvasFocusAutoOpen(null, undefined, false)).toEqual({
      nextLastHandled: null,
      shouldOpen: false,
    });
    // Reload with existing focusSeq: 5 -> baseline only, never opens!
    expect(evaluateCanvasFocusAutoOpen(null, 5, false)).toEqual({
      nextLastHandled: 5,
      shouldOpen: false,
    });
    // Same focusSeq -> no open
    expect(evaluateCanvasFocusAutoOpen(5, 5, false)).toEqual({
      nextLastHandled: 5,
      shouldOpen: false,
    });
    // Incremented focusSeq -> opens when unmuted
    expect(evaluateCanvasFocusAutoOpen(5, 6, false)).toEqual({
      nextLastHandled: 6,
      shouldOpen: true,
    });
    // Incremented focusSeq while muted -> does not open, advances baseline
    expect(evaluateCanvasFocusAutoOpen(6, 7, true)).toEqual({
      nextLastHandled: 7,
      shouldOpen: false,
    });

    // Hook integration check
    const dom = setupMiniDom();
    try {
      let openCount = 0;
      let muted = false;
      function AutoOpenHarness({ focusSeq }: { focusSeq: number | undefined }) {
        useCanvasAutoOpen({
          focusSeq,
          isMuted: () => muted,
          onAutoOpen: () => {
            openCount += 1;
          },
        });
        return h("div", null);
      }

      // Reload starts with focusSeq: 5 -> MUST NOT auto-open
      dom.renderNode(h(AutoOpenHarness, { focusSeq: 5 }));
      expect(openCount).toBe(0);

      // Explicit agent focus increments to 6 -> auto-opens!
      dom.renderNode(h(AutoOpenHarness, { focusSeq: 6 }));
      expect(openCount).toBe(1);

      // Mute enabled -> increment to 7 does NOT auto-open
      muted = true;
      dom.renderNode(h(AutoOpenHarness, { focusSeq: 7 }));
      expect(openCount).toBe(1);

      // Unmute later without new focusSeq -> still does NOT replay old focusSeq 7
      muted = false;
      dom.renderNode(h(AutoOpenHarness, { focusSeq: 7 }));
      expect(openCount).toBe(1);
    } finally {
      dom.teardown();
    }
  });
});

function makeBoardState(canvasOverrides?: Partial<CanvasState>): BoardState {
  return {
    serverTime: "2026-01-01T00:00:00Z",
    locked: false,
    hyprland: {
      available: true,
      activeWorkspaceId: 1,
      activeWindow: null,
      workspaces: [
        { id: 1, name: "1", windows: 2, active: true },
        { id: 2, name: "2", windows: 0, active: false },
      ],
    },
    theme: {
      name: "catppuccin",
      isFallback: true,
      tokens: {
        bg: "#111214",
        surface: "#181a1f",
        fg: "#f4f4f5",
        muted: "#9ca3af",
        accent: "#38bdf8",
        border: "#2a2e38",
      },
    },
    config: {
      face: "airport",
      grid: { columns: 2, gap: 12 },
      widgets: [
        { id: "system-clock", type: "system-clock", title: "Clock", enabled: true },
      ],
    },
    configError: null,
    widgets: {
      "system-clock": {
        timestamp: "2026-01-01T12:00:00Z",
        cpuPercent: 12,
        memPercent: 34,
        memUsedMb: 4096,
        memTotalMb: 16384,
      },
      superwhisper: {
        available: true,
        phase: "idle",
        ready: true,
        recordingSeconds: null,
        activeMicMuted: false,
        devices: [],
        cloudUsage: null,
      },
      canvas: makeCanvasState(canvasOverrides),
    },
  };
}

describe("App first-class BOARD <-> CANVAS integration", () => {
  test("starts on BOARD on reload even with existing focusSeq, clears unread dot on CANVAS visit, allows SW drawer on top of CANVAS, and layers Escape cleanly", () => {
    const dom = setupMiniDom({ innerWidth: 1024 });
    try {
      dom.renderNode(h(App, null));
      dom.pushWsMessage({
        type: "snapshot",
        state: makeBoardState({ focusSeq: 5, contentSeq: 2 }),
      });

      const getTab = (label: "BOARD" | "CANVAS") =>
        dom.container.find(
          (n) =>
            n.tagName === "BUTTON" &&
            n.getAttribute("role") === "tab" &&
            n.textContent.trim() === label,
        )!;

      // Reload starts on BOARD with unread dot on CANVAS tab
      expect(getTab("BOARD").getAttribute("aria-selected")).toBe("true");
      expect(getTab("CANVAS").getAttribute("aria-selected")).toBe("false");
      expect(
        getTab("CANVAS").find((n) => n.className.includes("mode-tab-unread-dot")),
      ).not.toBeNull();
      expect(dom.container.find((n) => n.className.includes("widget-grid"))).not.toBeNull();
      expect(dom.container.find((n) => n.className.includes("canvas-view"))).toBeNull();

      // Switch to CANVAS -> renders CanvasView inside <main class="board-main board-main-canvas">, clears unread dot
      getTab("CANVAS").dispatch("click");
      dom.flushEffects();

      expect(getTab("CANVAS").getAttribute("aria-selected")).toBe("true");
      expect(
        getTab("CANVAS").find((n) => n.className.includes("mode-tab-unread-dot")),
      ).toBeNull();
      const mainEl = dom.container.find((n) => n.tagName === "MAIN")!;
      expect(mainEl.className).toContain("board-main-canvas");
      expect(mainEl.find((n) => n.className.includes("canvas-view"))).not.toBeNull();

      // Persistent TopBar drawers (123 / TXT / SW) stay accessible while in CANVAS
      const swBtn = dom.container.find(
        (n) => n.tagName === "BUTTON" && n.className.includes("sw-toggle-btn"),
      )!;
      expect(swBtn).not.toBeNull();
      swBtn.dispatch("click");
      dom.flushEffects();

      // SW drawer opens ON TOP without leaving CANVAS
      expect(dom.container.find((n) => n.className.includes("sw-drawer"))).not.toBeNull();
      expect(getTab("CANVAS").getAttribute("aria-selected")).toBe("true");
      expect(dom.container.find((n) => n.className.includes("canvas-view"))).not.toBeNull();

      // First Escape closes SW drawer ONLY, staying in CANVAS
      dom.win.dispatch("keydown", { key: "Escape" });
      dom.flushEffects();
      expect(dom.container.find((n) => n.className.includes("sw-drawer"))).toBeNull();
      expect(getTab("CANVAS").getAttribute("aria-selected")).toBe("true");

      // Second Escape (no drawer, no popover) returns to BOARD
      dom.win.dispatch("keydown", { key: "Escape" });
      dom.flushEffects();
      expect(getTab("BOARD").getAttribute("aria-selected")).toBe("true");
      expect(dom.container.find((n) => n.className.includes("widget-grid"))).not.toBeNull();
    } finally {
      dom.teardown();
    }
  });

  test("focusSeq increment auto-switches to CANVAS when unmuted, and respects local mute while showing unread dot", () => {
    const dom = setupMiniDom({ innerWidth: 1024 });
    try {
      dom.renderNode(h(App, null));
      dom.pushWsMessage({
        type: "snapshot",
        state: makeBoardState({ focusSeq: 5, contentSeq: 2 }),
      });

      const getTab = (label: "BOARD" | "CANVAS") =>
        dom.container.find(
          (n) =>
            n.tagName === "BUTTON" &&
            n.getAttribute("role") === "tab" &&
            n.textContent.trim() === label,
        )!;

      // Agent focus increment -> switches to CANVAS and clears unread dot
      dom.pushWsMessage({
        type: "patch",
        patch: {
          widgets: {
            canvas: makeCanvasState({ focusSeq: 6, contentSeq: 3 }),
          },
        },
      });
      expect(getTab("CANVAS").getAttribute("aria-selected")).toBe("true");
      expect(
        getTab("CANVAS").find((n) => n.className.includes("mode-tab-unread-dot")),
      ).toBeNull();

      // Switch back to BOARD and mute auto-open
      getTab("BOARD").dispatch("click");
      dom.flushEffects();
      writeCanvasAutoOpenMuted(true);

      // Next agent focus increment while muted -> stays on BOARD with unread dot
      dom.pushWsMessage({
        type: "patch",
        patch: {
          widgets: {
            canvas: makeCanvasState({ focusSeq: 7, contentSeq: 4 }),
          },
        },
      });
      expect(getTab("BOARD").getAttribute("aria-selected")).toBe("true");
      expect(
        getTab("CANVAS").find((n) => n.className.includes("mode-tab-unread-dot")),
      ).not.toBeNull();
    } finally {
      dom.teardown();
    }
  });

  test("compact viewport keeps [ BOARD | CANVAS ] visible in TopBar and hides .bottom-tabs while in CANVAS", () => {
    const dom = setupMiniDom({ innerWidth: 390 });
    try {
      dom.renderNode(h(App, null));
      dom.pushWsMessage({
        type: "snapshot",
        state: makeBoardState({ focusSeq: 0, contentSeq: 1 }),
      });

      // On compact BOARD: bottom-tabs visible
      expect(dom.container.find((n) => n.className.includes("bottom-tabs"))).not.toBeNull();
      const canvasTab = dom.container.find(
        (n) =>
          n.tagName === "BUTTON" &&
          n.getAttribute("role") === "tab" &&
          n.textContent.trim() === "CANVAS",
      )!;
      expect(canvasTab).not.toBeNull();

      // Switch to CANVAS -> bottom-tabs hidden, CanvasView gets full height below TopBar
      canvasTab.dispatch("click");
      dom.flushEffects();

      expect(dom.container.find((n) => n.className.includes("bottom-tabs"))).toBeNull();
      expect(dom.container.find((n) => n.className.includes("mode-switcher"))).not.toBeNull();
      expect(dom.container.find((n) => n.className.includes("canvas-view"))).not.toBeNull();
    } finally {
      dom.teardown();
    }
  });
});

describe("TopBar first-class [ BOARD | CANVAS ] segmented view switcher", () => {
  test("renders role=tablist [BOARD | CANVAS] on far left before Workspaces, toggles views, and displays unread pulse dot only while on BOARD", () => {
    const dom = setupMiniDom();
    try {
      const selectedViews: string[] = [];
      const toggledDrawers: string[] = [];

      const renderTopBar = (
        activeView: "board" | "canvas",
        canvasUnread: boolean,
      ) => {
        dom.renderNode(
          h(TopBar, {
            hyprland: {
              available: true,
              activeWorkspaceId: 1,
              activeWindow: null,
              workspaces: [
                { id: 1, name: "1", windows: 2, active: true },
                { id: 2, name: "2", windows: 0, active: false },
              ],
            },
            locked: false,
            status: "connected",
            reconnectAttempt: 0,
            activeView,
            onSelectView: (view: "board" | "canvas") => selectedViews.push(view),
            canvasUnread,
            drawers: [
              { id: "numpad", label: "123", tooltip: "Open Numpad" },
              { id: "snippets", label: "TXT", tooltip: "Open Snippets" },
              { id: "superwhisper", label: "SW", tooltip: "Open Superwhisper" },
            ],
            activeDrawerId: null,
            onToggleDrawer: (id) => toggledDrawers.push(id),
            sendAction: async (): Promise<ActionResult> => ({ ok: true, code: "ok" }),
          }),
        );
      };

      renderTopBar("board", true);

      const leftGroup = dom.container.find((n) =>
        n.className.includes("top-bar-left"),
      )!;
      expect(leftGroup).not.toBeNull();
      // Segmented control is the first element in .top-bar-left
      const firstChild = leftGroup.childNodes[0]!;
      expect(firstChild.getAttribute("role")).toBe("tablist");
      expect(firstChild.className).toContain("mode-switcher");

      const tabs = firstChild.findAll(
        (n) => n.tagName === "BUTTON" && n.getAttribute("role") === "tab",
      );
      expect(tabs).toHaveLength(2);
      const boardTab = tabs[0]!;
      const canvasTab = tabs[1]!;
      expect(boardTab.textContent.trim()).toBe("BOARD");
      expect(canvasTab.textContent.trim()).toBe("CANVAS");
      expect(boardTab.getAttribute("aria-selected")).toBe("true");
      expect(canvasTab.getAttribute("aria-selected")).toBe("false");

      // Unread pulse dot inside CANVAS tab when canvasUnread is true on BOARD
      expect(
        canvasTab.find((n) => n.className.includes("mode-tab-unread-dot")),
      ).not.toBeNull();

      // Workspaces follow divider after mode-switcher
      expect(
        leftGroup.find((n) => n.className.includes("workspace-strip")),
      ).not.toBeNull();

      // Click CANVAS switches view
      canvasTab.dispatch("click");
      expect(selectedViews).toEqual(["canvas"]);

      // On CANVAS view: aria-selected flips, unread dot hidden, and 123/TXT/SW remain visible & interactive
      renderTopBar("canvas", false);
      const tabsInCanvas = dom.container.findAll(
        (n) => n.tagName === "BUTTON" && n.getAttribute("role") === "tab",
      );
      expect(tabsInCanvas[0]!.getAttribute("aria-selected")).toBe("false");
      expect(tabsInCanvas[1]!.getAttribute("aria-selected")).toBe("true");
      expect(
        tabsInCanvas[1]!.find((n) => n.className.includes("mode-tab-unread-dot")),
      ).toBeNull();

      const swBtn = dom.container.find(
        (n) => n.tagName === "BUTTON" && n.textContent.trim() === "SW",
      )!;
      expect(swBtn).not.toBeNull();
      swBtn.dispatch("click");
      expect(toggledDrawers).toEqual(["superwhisper"]);

      // Click BOARD switches back
      tabsInCanvas[0]!.dispatch("click");
      expect(selectedViews).toEqual(["canvas", "board"]);
    } finally {
      dom.teardown();
    }
  });
});

describe("CanvasView conditional quick-reply chips", () => {
  test("renders zero chips when page has no choices, dispatches autoEnter false/true on body vs enter button, reflects lastFeedback, and respects locked state", async () => {
    const dom = setupMiniDom({ innerWidth: 1024 });
    try {
      const actions: Array<{ action: string; payload: unknown }> = [];
      const sendAction = async (action: string, payload?: unknown) => {
        actions.push({ action, payload });
        return { ok: true, code: "ok" as const };
      };

      // 1. Informational diagram without choices -> zero quick-reply chips rendered
      const infoState = makeCanvasState();
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: infoState,
          sendAction,
        }),
      );
      expect(
        dom.container.find(
          (n) => n.getAttribute("aria-label") === "Quick replies",
        ),
      ).toBeNull();

      // 2. Diagram with choices -> renders chips with body (autoEnter: false) and inline ↵ (autoEnter: true)
      const choicesState = makeCanvasState({
        activePage: {
          ...makeCanvasState().activePage!,
          choices: [
            { id: "c1", label: "De acuerdo" },
            { id: "c2", label: "Opción A", value: "Implementa la Opción A" },
          ],
          lastFeedback: null,
        },
      });
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: choicesState,
          sendAction,
        }),
      );

      const group = dom.container.find(
        (n) => n.getAttribute("aria-label") === "Quick replies",
      )!;
      expect(group).not.toBeNull();

      const chip1Body = group.find(
        (n) =>
          n.tagName === "BUTTON" &&
          n.textContent.includes("De acuerdo") &&
          !n.textContent.includes("↵"),
      )!;
      const chip2Enter = group.find(
        (n) =>
          n.tagName === "BUTTON" &&
          (n.getAttribute("aria-label") ?? "").includes("Opción A") &&
          n.textContent.includes("↵"),
      )!;
      expect(chip1Body).not.toBeNull();
      expect(chip2Enter).not.toBeNull();

      chip1Body.dispatch("click");
      chip2Enter.dispatch("click");
      await Promise.resolve();

      expect(actions).toEqual([
        {
          action: "reply",
          payload: {
            boardId: "b1",
            pageId: "p1",
            choiceId: "c1",
            label: "De acuerdo",
            text: "De acuerdo",
            autoEnter: false,
          },
        },
        {
          action: "reply",
          payload: {
            boardId: "b1",
            pageId: "p1",
            choiceId: "c2",
            label: "Opción A",
            text: "Implementa la Opción A",
            autoEnter: true,
          },
        },
      ]);

      // 3. Server broadcasts lastFeedback matching c2 -> chip c2 shows sent state
      const sentState = makeCanvasState({
        activePage: {
          ...choicesState.activePage!,
          lastFeedback: {
            choiceId: "c2",
            label: "Opción A",
            text: "Implementa la Opción A",
            autoEnter: true,
            sentAt: "2026-12-04T21:10:00.000Z",
          },
        },
      });
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: sentState,
          sendAction,
        }),
      );
      const sentChip = dom.container.find(
        (n) => n.getAttribute("data-sent") === "true",
      )!;
      expect(sentChip).not.toBeNull();
      expect(sentChip.textContent).toContain("Opción A");
      expect(sentChip.textContent).toContain("✓");

      // 4. Locked host disables chips and blocks dispatch
      actions.length = 0;
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: true,
          state: choicesState,
          sendAction,
        }),
      );
      const lockedButtons = dom.container
        .find((n) => n.getAttribute("aria-label") === "Quick replies")!
        .findAll((n) => n.tagName === "BUTTON");
      expect(lockedButtons.length).toBe(4);
      for (const btn of lockedButtons) {
        expect(btn.disabled).toBe(true);
        btn.dispatch("click");
      }
      expect(actions).toEqual([]);
    } finally {
      dom.teardown();
    }
  });

  test("does not replay an already-expired ephemeral cue when CanvasView remounts", () => {
    const dom = setupMiniDom({ innerWidth: 1024 });
    try {
      const expiredCueState = makeCanvasState({
        cue: {
          seq: 9,
          boardId: "b1",
          pageId: "p1",
          ids: ["node-a"],
          caption: "Expired narration",
          highlight: true,
          durationMs: 4000,
          issuedAt: new Date(Date.now() - 10_000).toISOString(),
        },
      });
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: expiredCueState,
          sendAction: async () => ({ ok: true, code: "ok" as const }),
        }),
      );
      expect(
        dom.container.find((n) => n.className.includes("canvas-cue-caption")),
      ).toBeNull();
    } finally {
      dom.teardown();
    }
  });

  test("gives .canvas-svg-host explicit intrinsic pixel dimensions so viewBox-only SVGs (e.g. D2) never collapse to 0x0", () => {
    const dom = setupMiniDom({ innerWidth: 1024 });
    try {
      const d2PageState = makeCanvasState({
        activePage: {
          ...makeCanvasState().activePage!,
          format: "d2",
          width: 1546,
          height: 477,
          inlineSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1546 477"><rect width="100" height="40"/></svg>',
        },
      });
      dom.renderNode(
        h(CanvasView, {
          compact: false,
          locked: false,
          state: d2PageState,
          sendAction: async () => ({ ok: true, code: "ok" as const }),
        }),
      );
      const host = dom.container.find((n) =>
        n.className.includes("canvas-svg-host"),
      )!;
      expect(host).not.toBeNull();
      expect(host.style.width).toBe("1546px");
      expect(host.style.height).toBe("477px");
    } finally {
      dom.teardown();
    }
  });
});
