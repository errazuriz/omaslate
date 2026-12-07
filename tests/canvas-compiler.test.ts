import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import {
  CANVAS_MERMAID_THEME_OPTIONS,
  CanvasCompiler,
  type D2Runner,
  type MermaidRenderer,
} from "../src/bridge/canvas/compiler.ts";

describe("CanvasCompiler", () => {
  test("renders real Mermaid diagrams with ELK + canvas CSS custom properties and sanitizes output", async () => {
    const compiler = new CanvasCompiler({ whichD2: () => null });
    const res = await compiler.compile({
      format: "mermaid",
      source: "graph LR\n  Client[iPad Board] --> Bridge[Host Bridge]\n  Bridge --> Hypr[Hyprland]",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.format).toBe("mermaid");
    expect(res.svg.startsWith("<svg")).toBe(true);
    expect(res.svg).toContain("--bg:var(--canvas-bg)");
    expect(res.svg).toContain("--fg:var(--canvas-fg)");
    expect(res.svg).toContain("--accent:var(--canvas-accent)");
    expect(res.svg).toContain("--muted:var(--canvas-muted)");
    expect(res.svg).toContain("--surface:var(--canvas-surface)");
    expect(res.svg).toContain("--border:var(--canvas-border)");
    expect(res.width).toBeGreaterThan(0);
    expect(res.height).toBeGreaterThan(0);
    expect(res.nodeIds).toContain("Client");
    expect(res.nodeIds).toContain("Bridge");
    expect(res.nodeIds).toContain("Hypr");
  });

  test("uses swappable MermaidRenderer, passes exact theme options, and sanitizes renderer output", async () => {
    let receivedOptions: unknown = null;
    const fakeRenderer: MermaidRenderer = {
      render(_source, options) {
        receivedOptions = options;
        return `<svg viewBox="0 0 120 80"><script>evil()</script><g data-id="NodeA"><rect onclick="x()" width="40" height="20"/></g></svg>`;
      },
    };

    const compiler = new CanvasCompiler({
      mermaidRenderer: fakeRenderer,
      whichD2: () => null,
    });

    const res = await compiler.compile({ format: "mermaid", source: "graph TD\n A-->B" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(receivedOptions).toEqual(CANVAS_MERMAID_THEME_OPTIONS);
    expect(res.svg).not.toContain("<script");
    expect(res.svg).not.toContain("onclick");
    expect(res.nodeIds).toEqual(["NodeA"]);
  });

  test("returns compile_failed with redacted home path when Mermaid renderer throws", async () => {
    const fakeHome = homedir();
    const failingRenderer: MermaidRenderer = {
      render() {
        throw new Error(`Parse error at ${fakeHome}/secret/diagram.mmd`);
      },
    };
    const compiler = new CanvasCompiler({
      mermaidRenderer: failingRenderer,
      whichD2: () => null,
    });

    const res = await compiler.compile({ format: "mermaid", source: "bad syntax" });
    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect(res.code).toBe("compile_failed");
    expect(res.message).not.toContain(fakeHome);
    expect(res.message).toContain("~/secret/diagram.mmd");
  });

  test("returns engine_unavailable with install hint when d2 is not found", async () => {
    const compiler = new CanvasCompiler({ whichD2: () => null });
    expect(compiler.isD2Available()).toBe(false);

    const res = await compiler.compile({
      format: "d2",
      source: "a -> b",
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect(res.code).toBe("engine_unavailable");
    expect(res.hints).toContain(
      'Install d2 (e.g. pacman -S d2) or use format: "mermaid"',
    );
  });

  test("invokes d2 with exact flags (including optional --sketch), permits woff2 fonts, and sanitizes malicious tags", async () => {
    const calls: Array<{ binary: string; args: string[]; source: string; timeoutMs: number }> = [];
    const fontData = "data:font/woff2;base64,d09GMgABAAAAAA==";
    const runD2: D2Runner = async (binary, args, source, timeoutMs) => {
      calls.push({ binary, args, source, timeoutMs });
      return {
        exitCode: 0,
        stdout: `<svg viewBox="0 0 300 200"><style>@font-face{src:url("${fontData}");}@import url("https://evil.example/x.css");</style><script>bad()</script><g id="svc-a"><rect width="40" height="20"/></g></svg>`,
        stderr: "",
      };
    };

    const compiler = new CanvasCompiler({
      whichD2: () => "/usr/bin/d2",
      runD2,
      d2TimeoutMs: 5000,
    });
    expect(compiler.isD2Available()).toBe(true);

    const res = await compiler.compile({
      format: "d2",
      source: "svc-a -> svc-b",
      sketch: true,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(calls.length).toBe(1);
    expect(calls[0]!.binary).toBe("/usr/bin/d2");
    expect(calls[0]!.args).toEqual([
      "--layout=elk",
      "--pad=40",
      "--no-xml-tag",
      "--omit-version",
      "--sketch",
      "-",
      "-",
    ]);
    expect(calls[0]!.timeoutMs).toBe(5000);
    expect(res.svg).toContain(fontData);
    expect(res.svg).not.toContain("@import");
    expect(res.svg).not.toContain("<script");
    expect(res.nodeIds).toContain("svc-a");
  });

  test("redacts homedir paths in d2 stderr errors and handles timeout", async () => {
    const fakeHome = homedir();
    const failingD2: D2Runner = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: `err: ${fakeHome}/work/arch.d2:3: invalid edge`,
    });
    const compiler = new CanvasCompiler({
      whichD2: () => "/usr/bin/d2",
      runD2: failingD2,
    });

    const res = await compiler.compile({ format: "d2", source: "a ->" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("compile_failed");
      expect(res.message).not.toContain(fakeHome);
      expect(res.message).toContain("~/work/arch.d2");
    }

    const timeoutCompiler = new CanvasCompiler({
      whichD2: () => "/usr/bin/d2",
      runD2: async () => ({
        exitCode: 124,
        stdout: "",
        stderr: "d2 timed out after 5000ms",
        timedOut: true,
      }),
    });
    const tRes = await timeoutCompiler.compile({ format: "d2", source: "a -> b" });
    expect(tRes.ok).toBe(false);
    if (!tRes.ok) {
      expect(tRes.code).toBe("compile_failed");
      expect(tRes.message).toContain("timed out");
    }
  });

  test("passes raw SVG format through sanitizer and blocks embedded woff2 fonts", async () => {
    const compiler = new CanvasCompiler({ whichD2: () => null });
    const fontData = "data:font/woff2;base64,d09GMgABAAAAAA==";
    const res = await compiler.compile({
      format: "svg",
      source: `<svg viewBox="0 0 100 50"><style>@font-face{src:url("${fontData}");}</style><g id="raw-box"><rect onclick="x()" width="20" height="20"/></g></svg>`,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.format).toBe("svg");
    expect(res.svg).not.toContain("onclick");
    expect(res.svg).not.toContain(fontData);
    expect(res.nodeIds).toEqual(["raw-box"]);
  });

  test("rejects empty source cleanly", async () => {
    const compiler = new CanvasCompiler({ whichD2: () => null });
    const res = await compiler.compile({ format: "mermaid", source: "   \n  " });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("invalid_request");
  });

  test("truncates excessively long D2 stderr output after home-path redaction", async () => {
    const compiler = new CanvasCompiler({
      whichD2: () => "/usr/bin/d2",
      runD2: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "err: " + "x".repeat(900),
        timedOut: false,
      }),
    });
    const res = await compiler.compile({ format: "d2", source: "a -> b" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("compile_failed");
      expect(res.message.length).toBeLessThanOrEqual(400);
      expect(res.message.endsWith("…")).toBe(true);
    }
  });
});
