import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CommandResult,
  RunCommand,
  RunCommandOptions,
} from "../src/bridge/action-executor.ts";
import type { PasteOptions } from "../src/bridge/paste-engine.ts";
import {
  formatWalkerMenuLines,
  matchWalkerSelection,
  runSnippetsCli,
  WALKER_PLACEHOLDER,
  type PasteEngineLike,
} from "../src/bridge/snippets-cli.ts";
import type { ActionResult, SnippetItem } from "../src/shared/types.ts";

interface RecordedCommand {
  cmd: string[];
  stdin?: string;
  ignoreOutput?: boolean;
}

interface RecordedPaste {
  text: string;
  options?: PasteOptions;
}

function createFakePasteEngine(
  result: ActionResult = { ok: true, code: "ok" },
): { engine: PasteEngineLike; calls: RecordedPaste[] } {
  const calls: RecordedPaste[] = [];
  const engine: PasteEngineLike = {
    async paste(text: string, options?: PasteOptions): Promise<ActionResult> {
      calls.push({
        text,
        ...(options !== undefined ? { options: { ...options } } : {}),
      });
      return result;
    },
  };
  return { engine, calls };
}

describe("formatWalkerMenuLines & matchWalkerSelection", () => {
  test("formats categorized and uncategorized snippets into single lines preserving UTF-8", () => {
    const snippets: SnippetItem[] = [
      {
        id: "continua",
        label: "Continúa",
        text: "continua",
        category: "dev",
        autoEnter: true,
      },
      {
        id: "spanish-accent",
        label: "Revisión rápida",
        text: "Explícalo con claridad y sin rodeos, ¿vale? Año nuevo.",
      },
    ];

    const lines = formatWalkerMenuLines(snippets);
    expect(lines).toEqual([
      "[dev] Continúa — continua",
      "Revisión rápida — Explícalo con claridad y sin rodeos, ¿vale? Año nuevo.",
    ]);

    expect(matchWalkerSelection(`${lines[0]!}\n`, snippets, lines)).toEqual(
      snippets[0]!,
    );
    expect(matchWalkerSelection(`${lines[1]!}\r\n`, snippets, lines)).toEqual(
      snippets[1]!,
    );
  });

  test("normalizes embedded newlines and tabs into single-line previews with ⏎", () => {
    const snippets: SnippetItem[] = [
      {
        id: "multiline",
        label: "Checklist\nTDD",
        text: "Primera línea\r\nSegunda línea\n\n  Tercera\tlínea  ",
        category: "review",
      },
    ];

    const lines = formatWalkerMenuLines(snippets);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      "[review] Checklist TDD — Primera línea ⏎ Segunda línea ⏎ Tercera línea",
    );
    expect(lines[0]!.includes("\n")).toBe(false);
    expect(lines[0]!.includes("\r")).toBe(false);
    expect(matchWalkerSelection(lines[0]!, snippets, lines)).toEqual(
      snippets[0]!,
    );
  });

  test("truncates very long snippet previews while keeping lines clean", () => {
    const longText = "a".repeat(160);
    const snippets: SnippetItem[] = [
      {
        id: "long-one",
        label: "Long Prompt",
        text: longText,
        category: "dev",
      },
    ];

    const lines = formatWalkerMenuLines(snippets);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("…")).toBe(true);
    expect(lines[0]!.length).toBeLessThan(140);
    expect(matchWalkerSelection(lines[0]!, snippets, lines)).toEqual(
      snippets[0]!,
    );
  });

  test("deterministically disambiguates duplicate labels and identical previews by id", () => {
    const snippets: SnippetItem[] = [
      {
        id: "ok-plain",
        label: "Confirmar",
        text: "ok",
        category: "chat",
        autoEnter: false,
      },
      {
        id: "ok-send",
        label: "Confirmar",
        text: "ok",
        category: "chat",
        autoEnter: true,
      },
      {
        id: "unique-one",
        label: "Único",
        text: "solo uno",
        category: "chat",
      },
    ];

    const lines = formatWalkerMenuLines(snippets);
    expect(lines).toHaveLength(3);
    expect(new Set(lines).size).toBe(3);
    expect(lines[0]).toContain("ok-plain");
    expect(lines[1]).toContain("ok-send");
    expect(lines[2]).toBe("[chat] Único — solo uno");

    expect(matchWalkerSelection(lines[0]!, snippets, lines)).toEqual(
      snippets[0]!,
    );
    expect(matchWalkerSelection(lines[1]!, snippets, lines)).toEqual(
      snippets[1]!,
    );
    expect(matchWalkerSelection(lines[2]!, snippets, lines)).toEqual(
      snippets[2]!,
    );
  });

  test("returns null for empty, whitespace, or unrecognized walker selections", () => {
    const snippets: SnippetItem[] = [
      { id: "a", label: "A", text: "alpha" },
    ];
    const lines = formatWalkerMenuLines(snippets);

    expect(matchWalkerSelection("", snippets, lines)).toBeNull();
    expect(matchWalkerSelection("   \n", snippets, lines)).toBeNull();
    expect(matchWalkerSelection("Not in list", snippets, lines)).toBeNull();
    expect(matchWalkerSelection(lines[0]!, [], [])).toBeNull();
  });

  test("returns empty array for empty snippets list", () => {
    expect(formatWalkerMenuLines([])).toEqual([]);
  });
});

describe("runSnippetsCli", () => {
  let tmpDir: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "omaslate-snippets-cli-test-"));
    configPath = join(tmpDir, "snippets.yaml");
    writeFileSync(
      configPath,
      [
        "snippets:",
        "  - id: continua",
        "    label: Continúa",
        '    text: "continua"',
        "    category: dev",
        "    autoEnter: true",
        "  - id: review-es",
        "    label: Revisión española",
        '    text: "Revisa los cambios con tildes: áéíóú, ñ.\\nSegunda línea."',
        "    category: review",
        "    autoEnter: false",
        "  - id: dup-1",
        "    label: Repetido",
        '    text: "mismo texto"',
        "    autoEnter: false",
        "  - id: dup-2",
        "    label: Repetido",
        '    text: "mismo texto"',
        "    autoEnter: true",
        "",
      ].join("\n"),
      "utf8",
    );
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("--list prints formatted snippets and never invokes walker or PasteEngine", async () => {
    const commands: RecordedCommand[] = [];
    const { engine, calls: pastes } = createFakePasteEngine();
    const out: string[] = [];
    const err: string[] = [];

    const code = await runSnippetsCli(["--config", configPath, "--list"], {
      runCommand: async (cmd, options) => {
        commands.push({ cmd: [...cmd], stdin: options?.stdin });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      pasteEngine: engine,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(commands).toHaveLength(0);
    expect(pastes).toHaveLength(0);

    const printedLines = out.join("").trim().split("\n");
    expect(printedLines).toHaveLength(4);
    expect(printedLines[0]).toBe("[dev] Continúa — continua");
    expect(printedLines[1]).toBe(
      "[review] Revisión española — Revisa los cambios con tildes: áéíóú, ñ. ⏎ Segunda línea.",
    );
    expect(printedLines[2]).toContain("dup-1");
    expect(printedLines[3]).toContain("dup-2");
  });

  test("auto-seeds missing --config file via SnippetsConfigModule", async () => {
    const missingConfig = join(tmpDir, "nested", "snippets.yaml");
    expect(existsSync(missingConfig)).toBe(false);

    const out: string[] = [];
    const err: string[] = [];
    const { engine } = createFakePasteEngine();

    const code = await runSnippetsCli(["--config", missingConfig, "--list"], {
      pasteEngine: engine,
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(existsSync(missingConfig)).toBe(true);
    expect(out.join("")).toContain("[dev] Continúa — continua");
  });

  test("default mode runs walker --dmenu and pastes selected snippet", async () => {
    const commands: RecordedCommand[] = [];
    const { engine, calls: pastes } = createFakePasteEngine();
    const err: string[] = [];

    const code = await runSnippetsCli(["--config", configPath], {
      runCommand: async (cmd, options) => {
        commands.push({ cmd: [...cmd], stdin: options?.stdin });
        const menuLines = (options?.stdin ?? "").trim().split("\n");
        // User selects the 4th entry (dup-2 with autoEnter: true)
        return {
          exitCode: 0,
          stdout: `${menuLines[3]!}\n`,
          stderr: "",
        };
      },
      pasteEngine: engine,
      stderr: (s) => err.push(s),
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(commands).toHaveLength(1);
    expect(commands[0]!.cmd).toEqual([
      "walker",
      "--dmenu",
      "--placeholder",
      WALKER_PLACEHOLDER,
    ]);
    expect(commands[0]!.stdin).toContain("[dev] Continúa — continua\n");
    expect(pastes).toEqual([
      {
        text: "mismo texto",
        options: { autoEnter: true },
      },
    ]);
  });

  test("default mode exits 0 cleanly when user cancels walker with Escape", async () => {
    for (const walkerResult of [
      { exitCode: 1, stdout: "", stderr: "" },
      { exitCode: 130, stdout: "", stderr: "" },
      { exitCode: 0, stdout: "\n", stderr: "" },
    ]) {
      const { engine, calls: pastes } = createFakePasteEngine();
      const err: string[] = [];

      const code = await runSnippetsCli(["--config", configPath], {
        runCommand: async () => walkerResult,
        pasteEngine: engine,
        stderr: (s) => err.push(s),
      });

      expect(code).toBe(0);
      expect(err.join("")).toBe("");
      expect(pastes).toHaveLength(0);
    }
  });

  test("default mode returns non-zero when walker binary is missing or fails", async () => {
    const { engine, calls: pastes } = createFakePasteEngine();
    const err: string[] = [];

    const code = await runSnippetsCli(["--config", configPath], {
      runCommand: async () => ({
        exitCode: 127,
        stdout: "",
        stderr: "walker: command not found",
      }),
      pasteEngine: engine,
      stderr: (s) => err.push(s),
    });

    expect(code).toBe(1);
    expect(err.join("")).toContain("walker");
    expect(pastes).toHaveLength(0);
  });

  test("default mode end-to-end with fake RunCommand exercises real PasteEngine", async () => {
    const commands: RecordedCommand[] = [];
    const sleeps: number[] = [];
    let clipboard = "previous clipboard";

    const runCommand: RunCommand = async (
      cmd: string[],
      options?: RunCommandOptions,
    ): Promise<CommandResult> => {
      commands.push({
        cmd: [...cmd],
        ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
        ...(options?.ignoreOutput !== undefined
          ? { ignoreOutput: options.ignoreOutput }
          : {}),
      });

      if (cmd[0] === "walker") {
        const menuLines = (options?.stdin ?? "").trim().split("\n");
        // Select review-es (multi-line UTF-8 Spanish snippet, autoEnter: false)
        return { exitCode: 0, stdout: `${menuLines[1]!}\n`, stderr: "" };
      }
      if (cmd[0] === "pgrep") {
        // hyprlock not active
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ class: "Alacritty", title: "zsh" }),
          stderr: "",
        };
      }
      if (cmd[0] === "wl-paste") {
        if (cmd[1] === "--list-types") {
          return { exitCode: 0, stdout: "text/plain;charset=utf-8\n", stderr: "" };
        }
        return { exitCode: 0, stdout: clipboard, stderr: "" };
      }
      if (cmd[0] === "wl-copy") {
        clipboard = options?.stdin ?? "";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "hyprctl" && cmd[1] === "dispatch") {
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const err: string[] = [];
    const code = await runSnippetsCli(["--config", configPath], {
      runCommand,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      stderr: (s) => err.push(s),
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(commands.map((c) => c.cmd)).toEqual([
      ["walker", "--dmenu", "--placeholder", WALKER_PLACEHOLDER],
      ["pgrep", "-x", "hyprlock"],
      ["wl-paste", "--list-types"],
      ["wl-paste", "--no-newline"],
      ["wl-copy"],
      ["pgrep", "-x", "hyprlock"],
      ["hyprctl", "activewindow", "-j"],
      ["hyprctl", "dispatch", "sendshortcut", "CTRL SHIFT, v, "],
      ["wl-paste", "--list-types"],
      ["wl-paste", "--no-newline"],
      ["wl-copy"],
    ]);
    // Verify snippet text copied and previous clipboard restored with ignoreOutput
    expect(commands[4]!.stdin).toBe(
      "Revisa los cambios con tildes: áéíóú, ñ.\nSegunda línea.",
    );
    expect(commands[4]!.ignoreOutput).toBe(true);
    expect(commands[10]!.stdin).toBe("previous clipboard");
    expect(commands[10]!.ignoreOutput).toBe(true);
    expect(clipboard).toBe("previous clipboard");
    expect(sleeps).toEqual([30, 250]);
  });

  test("--paste <id> pastes snippet directly with default autoEnter and supports --enter / --no-enter", async () => {
    const commands: RecordedCommand[] = [];
    const runCommand: RunCommand = async (cmd) => {
      commands.push({ cmd: [...cmd] });
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    // Default uses snippet's autoEnter (continua has autoEnter: true)
    const fake1 = createFakePasteEngine();
    expect(
      await runSnippetsCli(["--config", configPath, "--paste", "continua"], {
        runCommand,
        pasteEngine: fake1.engine,
      }),
    ).toBe(0);
    expect(fake1.calls).toEqual([
      { text: "continua", options: { autoEnter: true } },
    ]);

    // --no-enter overrides snippet's autoEnter: true
    const fake2 = createFakePasteEngine();
    expect(
      await runSnippetsCli(
        ["--config", configPath, "--paste=continua", "--no-enter"],
        {
          runCommand,
          pasteEngine: fake2.engine,
        },
      ),
    ).toBe(0);
    expect(fake2.calls).toEqual([
      { text: "continua", options: { autoEnter: false } },
    ]);

    // --enter overrides snippet's autoEnter: false
    const fake3 = createFakePasteEngine();
    expect(
      await runSnippetsCli(
        ["--config", configPath, "--paste", "review-es", "--enter"],
        {
          runCommand,
          pasteEngine: fake3.engine,
        },
      ),
    ).toBe(0);
    expect(fake3.calls).toEqual([
      {
        text: "Revisa los cambios con tildes: áéíóú, ñ.\nSegunda línea.",
        options: { autoEnter: true },
      },
    ]);

    // Walker was never invoked for any --paste call
    expect(commands).toHaveLength(0);
  });

  test("--paste returns exit 1 for unknown snippet id", async () => {
    const { engine, calls: pastes } = createFakePasteEngine();
    const err: string[] = [];

    const code = await runSnippetsCli(
      ["--config", configPath, "--paste", "does-not-exist"],
      {
        pasteEngine: engine,
        stderr: (s) => err.push(s),
      },
    );

    expect(code).toBe(1);
    expect(err.join("")).toContain("does-not-exist");
    expect(pastes).toHaveLength(0);
  });

  test("returns exit 1 and reports error when PasteEngine fails (e.g. hyprlock active)", async () => {
    const { engine } = createFakePasteEngine({
      ok: false,
      code: "locked",
      message: "Host session is locked (hyprlock active)",
    });
    const err: string[] = [];

    const code = await runSnippetsCli(
      ["--config", configPath, "--paste", "continua"],
      {
        pasteEngine: engine,
        stderr: (s) => err.push(s),
      },
    );

    expect(code).toBe(1);
    expect(err.join("")).toContain("hyprlock");
  });

  test("rejects invalid CLI flags and conflicting options with exit 1", async () => {
    const invalidCases: string[][] = [
      ["--unknown-flag"],
      ["--config"],
      ["--paste"],
      ["--list", "--paste", "continua"],
      ["--paste", "continua", "--enter", "--no-enter"],
    ];

    for (const argv of invalidCases) {
      const err: string[] = [];
      const { engine, calls: pastes } = createFakePasteEngine();
      const code = await runSnippetsCli(argv, {
        pasteEngine: engine,
        stderr: (s) => err.push(s),
      });
      expect(code).toBe(1);
      expect(err.join("").length).toBeGreaterThan(0);
      expect(pastes).toHaveLength(0);
    }
  });

  test("--help prints usage and exits 0", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runSnippetsCli(["--help"], {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
    });

    expect(code).toBe(0);
    expect(err.join("")).toBe("");
    expect(out.join("")).toContain("--list");
    expect(out.join("")).toContain("--paste");
    expect(out.join("")).toContain("--config");
  });
});
