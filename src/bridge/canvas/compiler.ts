import {
  registerElk,
  renderMermaidSVG,
} from "@zombie-mermaid/svg-renderer";
import ELK from "elkjs/lib/elk.bundled.js";
import type { CanvasFormat } from "../../shared/types.ts";
import { redactHomePath } from "../path-redact.ts";
import { sanitizeSvg } from "./sanitizer.ts";

export interface MermaidRenderThemeOptions {
  bg: string;
  fg: string;
  accent: string;
  muted: string;
  surface: string;
  border: string;
  transparent: boolean;
}

export const CANVAS_MERMAID_THEME_OPTIONS: MermaidRenderThemeOptions = {
  bg: "var(--canvas-bg)",
  fg: "var(--canvas-fg)",
  accent: "var(--canvas-accent)",
  muted: "var(--canvas-muted)",
  surface: "var(--canvas-surface)",
  border: "var(--canvas-border)",
  transparent: true,
};

export interface MermaidRenderer {
  render(
    source: string,
    options: MermaidRenderThemeOptions,
  ): Promise<string> | string;
}

export interface D2RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type D2Runner = (
  binaryPath: string,
  args: string[],
  source: string,
  timeoutMs: number,
) => Promise<D2RunResult>;

export interface CanvasCompilerOptions {
  mermaidRenderer?: MermaidRenderer;
  whichD2?: () => string | null;
  runD2?: D2Runner;
  d2TimeoutMs?: number;
}

export interface CompileInput {
  format: CanvasFormat;
  source: string;
  sketch?: boolean;
}

export type CompileResult =
  | {
      ok: true;
      format: CanvasFormat;
      svg: string;
      width: number;
      height: number;
      svgBytes: number;
      nodeIds: string[];
      warnings: string[];
    }
  | {
      ok: false;
      code:
        | "invalid_request"
        | "compile_failed"
        | "sanitize_failed"
        | "payload_too_large"
        | "engine_unavailable";
      message: string;
      hints?: string[];
    };

const DEFAULT_D2_TIMEOUT_MS = 5000;
const D2_UNAVAILABLE_HINT =
  'Install d2 (e.g. pacman -S d2) or use format: "mermaid"';

let elkRegistered = false;

function ensureElkRegistered(): void {
  if (elkRegistered) return;
  registerElk(ELK as unknown as Parameters<typeof registerElk>[0]);
  elkRegistered = true;
}

export function createZombieMermaidRenderer(): MermaidRenderer {
  return {
    render(source: string, options: MermaidRenderThemeOptions): string {
      ensureElkRegistered();
      return renderMermaidSVG(source, options);
    },
  };
}

async function defaultRunD2(
  binaryPath: string,
  args: string[],
  source: string,
  timeoutMs: number,
): Promise<D2RunResult> {
  const proc = Bun.spawn([binaryPath, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    if (proc.stdin) {
      proc.stdin.write(source);
      await proc.stdin.end();
    }

    const stdoutPromise = new Response(proc.stdout).text();
    const stderrPromise = new Response(proc.stderr).text();

    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process may already have exited.
        }
        resolve("timeout");
      }, timeoutMs);
    });

    const outcome = await Promise.race([proc.exited, timeoutPromise]);
    if (outcome === "timeout" || timedOut) {
      await proc.exited.catch(() => 124);
      const stderr = await stderrPromise.catch(() => "");
      return {
        exitCode: 124,
        stdout: "",
        stderr: stderr.trim() || `d2 timed out after ${timeoutMs}ms`,
        timedOut: true,
      };
    }

    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    return {
      exitCode: outcome,
      stdout,
      stderr,
      timedOut: false,
    };
  } catch (err) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Ignore cleanup errors.
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export class CanvasCompiler {
  private readonly mermaidRenderer: MermaidRenderer;
  private readonly whichD2: () => string | null;
  private readonly runD2: D2Runner;
  private readonly d2TimeoutMs: number;

  constructor(options?: CanvasCompilerOptions) {
    this.mermaidRenderer =
      options?.mermaidRenderer ?? createZombieMermaidRenderer();
    this.whichD2 = options?.whichD2 ?? (() => Bun.which("d2"));
    this.runD2 = options?.runD2 ?? defaultRunD2;
    this.d2TimeoutMs =
      typeof options?.d2TimeoutMs === "number" &&
      Number.isFinite(options.d2TimeoutMs) &&
      options.d2TimeoutMs > 0
        ? Math.round(options.d2TimeoutMs)
        : DEFAULT_D2_TIMEOUT_MS;
  }

  public isD2Available(): boolean {
    const found = this.whichD2();
    return typeof found === "string" && found.trim().length > 0;
  }

  public async compile(input: CompileInput): Promise<CompileResult> {
    if (
      typeof input.source !== "string" ||
      input.source.trim().length === 0
    ) {
      return {
        ok: false,
        code: "invalid_request",
        message: "Diagram source must be a non-empty string",
      };
    }

    let rawSvg: string;
    const allowEmbeddedFonts = input.format === "d2";

    if (input.format === "mermaid") {
      try {
        rawSvg = await this.mermaidRenderer.render(
          input.source,
          CANVAS_MERMAID_THEME_OPTIONS,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "compile_failed",
          message: redactHomePath(message),
        };
      }
    } else if (input.format === "d2") {
      const binaryPath = this.whichD2();
      if (!binaryPath || binaryPath.trim().length === 0) {
        return {
          ok: false,
          code: "engine_unavailable",
          message: "D2 CLI binary was not found in PATH",
          hints: [D2_UNAVAILABLE_HINT],
        };
      }

      const args = [
        "--layout=elk",
        "--pad=40",
        "--no-xml-tag",
        "--omit-version",
        ...(input.sketch ? ["--sketch"] : []),
        "-",
        "-",
      ];

      let d2Res: D2RunResult;
      try {
        d2Res = await this.runD2(
          binaryPath,
          args,
          input.source,
          this.d2TimeoutMs,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "compile_failed",
          message: redactHomePath(message),
        };
      }

      if (d2Res.timedOut || d2Res.exitCode !== 0) {
        const rawDetail =
          d2Res.stderr.trim() ||
          (d2Res.timedOut
            ? `d2 timed out after ${this.d2TimeoutMs}ms`
            : `d2 exited with code ${d2Res.exitCode}`);
        const redacted = redactHomePath(rawDetail);
        const truncated =
          redacted.length > 400 ? `${redacted.slice(0, 399)}…` : redacted;
        return {
          ok: false,
          code: "compile_failed",
          message: truncated,
        };
      }

      rawSvg = d2Res.stdout;
    } else if (input.format === "svg") {
      rawSvg = input.source;
    } else {
      return {
        ok: false,
        code: "invalid_request",
        message: `Unsupported canvas format "${String(input.format)}"`,
      };
    }

    const sanitized = sanitizeSvg(rawSvg, { allowEmbeddedFonts });
    if (!sanitized.ok) {
      return sanitized;
    }

    return {
      ok: true,
      format: input.format,
      svg: sanitized.svg,
      width: sanitized.width,
      height: sanitized.height,
      svgBytes: sanitized.svgBytes,
      nodeIds: sanitized.nodeIds,
      warnings: sanitized.warnings,
    };
  }
}
