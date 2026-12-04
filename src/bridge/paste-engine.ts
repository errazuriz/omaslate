import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ActionResult } from "../shared/types.ts";
import type {
  ActionExecutor,
  CommandResult,
  RunCommand,
  SleepFn,
} from "./action-executor.ts";
import { redactHomePath } from "./path-redact.ts";

export interface PasteEngineOptions {
  runCommand: RunCommand;
  actionExecutor: ActionExecutor;
  sleep?: SleepFn;
  clipboardSettleMs?: number;
  restoreDelayMs?: number;
  autoEnterDelayMs?: number;
  /**
   * Path for the cross-process advisory lockfile. Defaults to
   * `$XDG_RUNTIME_DIR/omaslate-paste.lock` (or `tmpdir()`). Pass `null` to
   * disable cross-process file locking in isolated unit tests.
   */
  lockFilePath?: string | null;
  lockStaleMs?: number;
  lockTimeoutMs?: number;
  lockRetryMs?: number;
  now?: () => number;
}

export interface PasteOptions {
  autoEnter?: boolean;
  /**
   * When provided, PasteEngine verifies immediately before dispatching the
   * paste shortcut (and before `autoEnter` Return) that the active Hyprland
   * window address matches (case-insensitively), aborting cleanly if focus moved.
   */
  expectedWindowAddress?: string;
}

interface ActiveWindowSnapshot {
  address: string | null;
  windowClass: string;
}

const DEFAULT_CLIPBOARD_SETTLE_MS = 30;
const DEFAULT_RESTORE_DELAY_MS = 250;
const DEFAULT_AUTO_ENTER_DELAY_MS = 30;
const DEFAULT_LOCK_STALE_MS = 10_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_RETRY_MS = 15;

const TERMINAL_CLASS_NAMES = new Set([
  "alacritty",
  "kitty",
  "foot",
  "footclient",
  "wezterm",
  "ghostty",
  "konsole",
  "gnome-terminal",
  "org.gnome.terminal",
  "xterm",
  "st",
  "rio",
]);

const REVERSE_DNS_TERMINAL_SEGMENTS = new Set([
  "alacritty",
  "kitty",
  "foot",
  "wezterm",
  "ghostty",
  "konsole",
  "rio",
]);

const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function isTerminalWindowClass(windowClass: string): boolean {
  const normalized = windowClass.trim().toLowerCase();
  if (normalized.length === 0) return false;

  if (TERMINAL_CLASS_NAMES.has(normalized)) {
    return true;
  }

  if (normalized.startsWith("xterm-") || normalized.startsWith("st-")) {
    return true;
  }

  if (normalized.includes(".")) {
    const lastSegment = normalized.slice(normalized.lastIndexOf(".") + 1);
    if (REVERSE_DNS_TERMINAL_SEGMENTS.has(lastSegment)) {
      return true;
    }
  }

  return false;
}

function formatCommandFailure(cmd: string[], res: CommandResult): string {
  const detail = res.stderr.trim() || res.stdout.trim();
  if (detail.length > 0) {
    return redactHomePath(
      `${cmd[0] ?? "command"} failed (exit ${res.exitCode}): ${detail}`,
    );
  }
  return `${cmd[0] ?? "command"} failed with exit code ${res.exitCode}`;
}

function resolveDefaultPasteLockPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) {
    return join(runtimeDir, "omaslate-paste.lock");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  return join(tmpdir(), `omaslate-${uid}`, "paste.lock");
}

export class PasteEngine {
  private readonly runCommand: RunCommand;
  private readonly actionExecutor: ActionExecutor;
  private readonly sleep: SleepFn;
  private readonly clipboardSettleMs: number;
  private readonly restoreDelayMs: number;
  private readonly autoEnterDelayMs: number;
  private readonly lockFilePath: string | null;
  private readonly lockStaleMs: number;
  private readonly lockTimeoutMs: number;
  private readonly lockRetryMs: number;
  private readonly now: () => number;
  private pasteQueue: Promise<void> = Promise.resolve();

  constructor(options: PasteEngineOptions) {
    this.runCommand = options.runCommand;
    this.actionExecutor = options.actionExecutor;
    this.sleep = options.sleep ?? defaultSleep;
    this.clipboardSettleMs =
      options.clipboardSettleMs ?? DEFAULT_CLIPBOARD_SETTLE_MS;
    this.restoreDelayMs = options.restoreDelayMs ?? DEFAULT_RESTORE_DELAY_MS;
    this.autoEnterDelayMs =
      options.autoEnterDelayMs ?? DEFAULT_AUTO_ENTER_DELAY_MS;
    this.lockFilePath =
      options.lockFilePath === undefined
        ? resolveDefaultPasteLockPath()
        : options.lockFilePath;
    this.lockStaleMs = options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    this.now = options.now ?? (() => Date.now());
  }

  public paste(
    text: string,
    options: PasteOptions = {},
  ): Promise<ActionResult> {
    const run = this.pasteQueue.then(() => this.executePaste(text, options));
    this.pasteQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async acquireCrossProcessLock(): Promise<
    { release: () => void; waited: boolean } | { error: ActionResult }
  > {
    const lockPath = this.lockFilePath;
    if (lockPath === null) {
      return { release: () => {}, waited: false };
    }

    const lockDir = dirname(lockPath);
    try {
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      const dirStat = lstatSync(lockDir);
      const myUid =
        typeof process.getuid === "function" ? process.getuid() : null;
      if (
        !dirStat.isDirectory() ||
        dirStat.isSymbolicLink() ||
        (myUid !== null && dirStat.uid !== myUid)
      ) {
        return {
          error: {
            ok: false,
            code: "error",
            message: "Cross-process paste lock directory is unsafe",
          },
        };
      }
    } catch {
      // Directory inaccessible; openSync below handles graceful degradation.
    }

    const token = `${process.pid}:${this.now()}:${Math.random().toString(36).slice(2)}`;
    const deadlineMs = Date.now() + Math.max(0, this.lockTimeoutMs);
    let waited = false;

    while (true) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeFileSync(fd, token, "utf8");
        } finally {
          closeSync(fd);
        }
        const release = () => {
          try {
            const st = lstatSync(lockPath);
            if (st.isFile() && readFileSync(lockPath, "utf8") === token) {
              unlinkSync(lockPath);
            }
          } catch {
            // Lockfile already removed or inaccessible.
          }
        };
        return { release, waited };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "EEXIST") {
          // Non-contention FS error (e.g. read-only dir): degrade gracefully.
          return { release: () => {}, waited: false };
        }
      }

      // Safely inspect with lstatSync (never following symlinks) and reclaim
      // stale regular lockfiles via atomic rename -> unlink to avoid TOCTOU.
      let reclaimedStale = false;
      try {
        const stat = lstatSync(lockPath);
        if (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          this.now() - stat.mtimeMs > this.lockStaleMs
        ) {
          const stalePath = `${lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
          try {
            renameSync(lockPath, stalePath);
            reclaimedStale = true;
            try {
              unlinkSync(stalePath);
            } catch {
              // Ignore cleanup error on uniquely renamed stale file.
            }
          } catch {
            // Another waiter already reclaimed or lockfile cannot be moved.
          }
        }
      } catch {
        // Lockfile disappeared or is unreadable; fall through to bounded retry.
      }

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        return {
          error: {
            ok: false,
            code: "error",
            message: "Timed out waiting for cross-process paste lock",
          },
        };
      }

      if (reclaimedStale) {
        // Immediate bounded re-acquire attempt after reclaiming stale lock.
        waited = true;
        continue;
      }

      waited = true;
      await defaultSleep(Math.min(this.lockRetryMs, remainingMs));
    }
  }

  private async executePaste(
    text: string,
    options: PasteOptions = {},
  ): Promise<ActionResult> {
    const locked = await this.actionExecutor.guardLocked();
    if (locked) {
      return locked;
    }

    if (text.length === 0) {
      return {
        ok: false,
        code: "invalid_action",
        message: "Snippet text must not be empty",
      };
    }

    const expectedAddress =
      typeof options.expectedWindowAddress === "string" &&
      options.expectedWindowAddress.trim().length > 0
        ? options.expectedWindowAddress.trim()
        : null;

    const lockResult = await this.acquireCrossProcessLock();
    if ("error" in lockResult) {
      return lockResult.error;
    }

    try {
      if (lockResult.waited) {
        const lockedAfterWait = await this.actionExecutor.guardLocked({
          fresh: true,
        });
        if (lockedAfterWait) {
          return lockedAfterWait;
        }
      }

      const previousClipboard = await this.snapshotClipboard();
      const shouldRestore =
        previousClipboard !== null && previousClipboard !== text;

      const copyError = await this.writeClipboard(text);
      if (copyError) {
        // Never restore clipboard when wl-copy failed — we did not write `text`
        // and restoring could clobber a newer user copy.
        return copyError;
      }

      if (this.clipboardSettleMs > 0) {
        await this.sleep(this.clipboardSettleMs);
      }

      const lockedBeforePaste = await this.actionExecutor.guardLocked({
        fresh: true,
      });
      if (lockedBeforePaste) {
        if (shouldRestore && previousClipboard !== null) {
          await this.restoreClipboardIfUnchanged(previousClipboard, text);
        }
        return lockedBeforePaste;
      }

      // Read active window *after* clipboardSettleMs so shortcut selection and
      // expectedWindowAddress verification reflect the window that will receive paste.
      const activeBeforePaste = await this.readActiveWindow();
      if (
        expectedAddress !== null &&
        (activeBeforePaste.address === null ||
          activeBeforePaste.address.toLowerCase() !==
            expectedAddress.toLowerCase())
      ) {
        if (shouldRestore && previousClipboard !== null) {
          await this.restoreClipboardIfUnchanged(previousClipboard, text);
        }
        return {
          ok: false,
          code: "focus_lost",
          message: "Active window focus changed before pasting",
          data: {
            reason: "focus_lost",
            expectedWindowAddress: expectedAddress,
            actualWindowAddress: activeBeforePaste.address,
          },
        };
      }

      const windowClass = activeBeforePaste.windowClass;
      const isTerminal = isTerminalWindowClass(windowClass);
      const pasteShortcut = isTerminal ? "CTRL SHIFT, v, " : "CTRL, v, ";

      const pasteRes = await this.dispatchShortcut(pasteShortcut);
      if (!pasteRes.ok) {
        if (shouldRestore && previousClipboard !== null) {
          await this.restoreClipboardIfUnchanged(previousClipboard, text);
        }
        return pasteRes;
      }

      let enterError: ActionResult | null = null;
      if (options.autoEnter === true) {
        if (this.autoEnterDelayMs > 0) {
          await this.sleep(this.autoEnterDelayMs);
        }
        const lockedBeforeEnter = await this.actionExecutor.guardLocked({
          fresh: true,
        });
        if (lockedBeforeEnter) {
          enterError = lockedBeforeEnter;
        } else {
          const activeBeforeEnter = await this.readActiveWindow();
          const focusChangedBeforeEnter = this.didWindowFocusChange(
            expectedAddress,
            activeBeforePaste,
            activeBeforeEnter,
          );
          if (focusChangedBeforeEnter) {
            enterError = {
              ok: false,
              code: "focus_lost",
              message: "Active window focus changed before auto-enter",
              data: {
                reason: "focus_lost",
                expectedWindowAddress:
                  expectedAddress ?? activeBeforePaste.address,
                actualWindowAddress: activeBeforeEnter.address,
              },
            };
          } else {
            const enterRes = await this.dispatchShortcut(", Return, ");
            if (!enterRes.ok) {
              enterError = enterRes;
            }
          }
        }
      }

      let restoredClipboard = false;
      if (shouldRestore && previousClipboard !== null) {
        if (this.restoreDelayMs > 0) {
          await this.sleep(this.restoreDelayMs);
        }
        restoredClipboard = await this.restoreClipboardIfUnchanged(
          previousClipboard,
          text,
        );
      }

      if (enterError) {
        return enterError;
      }

      return {
        ok: true,
        code: "ok",
        data: {
          windowClass,
          isTerminal,
          autoEnter: options.autoEnter === true,
          restoredClipboard,
        },
      };
    } finally {
      lockResult.release();
    }
  }

  private didWindowFocusChange(
    expectedAddress: string | null,
    beforePaste: ActiveWindowSnapshot,
    beforeEnter: ActiveWindowSnapshot,
  ): boolean {
    if (expectedAddress !== null) {
      return (
        beforeEnter.address === null ||
        beforeEnter.address.toLowerCase() !== expectedAddress.toLowerCase()
      );
    }
    if (beforePaste.address !== null) {
      return (
        beforeEnter.address === null ||
        beforeEnter.address.toLowerCase() !== beforePaste.address.toLowerCase()
      );
    }
    if (beforePaste.windowClass.length > 0) {
      return (
        beforeEnter.windowClass.toLowerCase() !==
        beforePaste.windowClass.toLowerCase()
      );
    }
    return false;
  }

  private async readActiveWindow(): Promise<ActiveWindowSnapshot> {
    try {
      const res = await this.runCommand(["hyprctl", "activewindow", "-j"]);
      if (res.exitCode !== 0 || res.stdout.trim().length === 0) {
        return { address: null, windowClass: "" };
      }
      const parsed = JSON.parse(res.stdout) as {
        address?: unknown;
        class?: unknown;
        initialClass?: unknown;
      };
      const address =
        typeof parsed.address === "string" && parsed.address.trim().length > 0
          ? parsed.address.trim()
          : null;
      let windowClass = "";
      if (typeof parsed.class === "string" && parsed.class.trim().length > 0) {
        windowClass = parsed.class;
      } else if (
        typeof parsed.initialClass === "string" &&
        parsed.initialClass.trim().length > 0
      ) {
        windowClass = parsed.initialClass;
      }
      return { address, windowClass };
    } catch {
      return { address: null, windowClass: "" };
    }
  }

  private async hasTextPlainClipboard(): Promise<boolean> {
    try {
      const res = await this.runCommand(["wl-paste", "--list-types"]);
      if (res.exitCode !== 0) {
        return true;
      }
      const lines = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter((line) => line.length > 0);
      if (lines.length === 0) {
        return true;
      }
      const mimeLines = lines.filter((line) =>
        /^[a-z0-9.+-]+\/[a-z0-9.+-]+/.test(line),
      );
      if (mimeLines.length === 0) {
        return true;
      }
      return mimeLines.some(
        (line) => line === "text/plain" || line.startsWith("text/plain;"),
      );
    } catch {
      return true;
    }
  }

  private async snapshotClipboard(): Promise<string | null> {
    if (!(await this.hasTextPlainClipboard())) {
      return null;
    }
    try {
      const res = await this.runCommand(["wl-paste", "--no-newline"]);
      if (res.exitCode === 0 && res.stdout.length > 0) {
        return res.stdout;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async writeClipboard(text: string): Promise<ActionResult | null> {
    const cmd = ["wl-copy"];
    let res: CommandResult;
    try {
      res = await this.runCommand(cmd, { stdin: text, ignoreOutput: true });
    } catch (err) {
      return {
        ok: false,
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (res.exitCode !== 0) {
      return {
        ok: false,
        code: "error",
        message: formatCommandFailure(cmd, res),
        data: { exitCode: res.exitCode },
      };
    }

    return null;
  }

  private async restoreClipboardIfUnchanged(
    previousClipboard: string,
    expectedCurrentText: string,
  ): Promise<boolean> {
    if (!(await this.hasTextPlainClipboard())) {
      return false;
    }
    try {
      const current = await this.runCommand(["wl-paste", "--no-newline"]);
      if (current.exitCode !== 0 || current.stdout !== expectedCurrentText) {
        return false;
      }
    } catch {
      return false;
    }
    return this.restoreClipboardBestEffort(previousClipboard);
  }

  private async restoreClipboardBestEffort(text: string): Promise<boolean> {
    try {
      const res = await this.runCommand(["wl-copy"], {
        stdin: text,
        ignoreOutput: true,
      });
      return res.exitCode === 0;
    } catch {
      return false;
    }
  }

  private async dispatchShortcut(shortcutArg: string): Promise<ActionResult> {
    const cmd = ["hyprctl", "dispatch", "sendshortcut", shortcutArg];
    let res: CommandResult;
    try {
      res = await this.runCommand(cmd);
    } catch (err) {
      return {
        ok: false,
        code: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (res.exitCode !== 0) {
      return {
        ok: false,
        code: "error",
        message: formatCommandFailure(cmd, res),
        data: { exitCode: res.exitCode },
      };
    }

    const dispatchOut = res.stdout.trim();
    if (dispatchOut.length > 0 && dispatchOut !== "ok") {
      return {
        ok: false,
        code: "error",
        message: `hyprctl dispatch failed: ${dispatchOut}`,
        data: { exitCode: res.exitCode, stdout: dispatchOut },
      };
    }

    return { ok: true, code: "ok" };
  }
}
