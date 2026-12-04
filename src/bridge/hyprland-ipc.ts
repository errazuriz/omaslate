import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Socket } from "bun";

export interface HyprlandSocketPaths {
  socket1: string | null;
  socket2: string | null;
}

export interface HyprlandIpcCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type HyprlandIpcExecutor = (
  args: readonly string[],
) => Promise<HyprlandIpcCommandResult | null>;

export interface HyprlandIpcExecutorOptions {
  socket1Path?: string | null;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export const DEFAULT_HYPRLAND_SOCKET1_TIMEOUT_MS = 2000;
const MAX_SOCKET1_RESPONSE_BYTES = 1024 * 1024;
const UNSAFE_SOCKET_CHAR_RE = /[\0\r\n]/;

function resolveHyprlandSocketPath(
  socketName: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const sig = env.HYPRLAND_INSTANCE_SIGNATURE?.trim();
  if (!sig) return null;

  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg) {
    const primary = join(xdg, "hypr", sig, socketName);
    if (existsSync(primary)) return primary;
  }

  const legacy = join("/tmp", "hypr", sig, socketName);
  if (existsSync(legacy)) return legacy;

  return xdg ? join(xdg, "hypr", sig, socketName) : null;
}

export function resolveHyprlandSocketPaths(
  env: NodeJS.ProcessEnv = process.env,
): HyprlandSocketPaths {
  return {
    socket1: resolveHyprlandSocketPath(".socket.sock", env),
    socket2: resolveHyprlandSocketPath(".socket2.sock", env),
  };
}

/**
 * Formats `hyprctl` CLI arguments into a Hyprland `.socket.sock` wire command.
 * Returns `null` for empty/unsafe arguments or unsupported CLI flags (such as
 * `--batch` or `-i`) so callers can safely fall back to spawning `hyprctl`.
 */
export function formatHyprlandSocketCommand(
  args: readonly string[],
): string | null {
  if (args.length === 0) return null;

  for (const arg of args) {
    if (typeof arg !== "string" || UNSAFE_SOCKET_CHAR_RE.test(arg)) {
      return null;
    }
  }

  const head = args[0]!;
  if (head.trim().length === 0) return null;

  if (head === "-j") {
    const cmd = args[1];
    if (!cmd || cmd.trim().length === 0 || cmd.startsWith("-")) {
      return null;
    }
    const rest = args.slice(2);
    return rest.length > 0 ? `j/${cmd} ${rest.join(" ")}` : `j/${cmd}`;
  }

  if (head.startsWith("-")) {
    return null;
  }

  if (head === "dispatch") {
    const dispatcher = args[1];
    if (
      !dispatcher ||
      dispatcher.trim().length === 0 ||
      dispatcher.startsWith("-")
    ) {
      return null;
    }
    const rest = args.slice(2);
    return rest.length > 0
      ? `dispatch ${dispatcher} ${rest.join(" ")}`
      : `dispatch ${dispatcher}`;
  }

  return args.join(" ");
}

export function queryHyprlandSocket1(
  socketPath: string,
  command: string,
  timeoutMs = DEFAULT_HYPRLAND_SOCKET1_TIMEOUT_MS,
): Promise<string | null> {
  if (!existsSync(socketPath)) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let activeSocket: Socket<undefined> | null = null;

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (activeSocket) {
        try {
          activeSocket.end();
        } catch {
          // Ignore socket close errors.
        }
        activeSocket = null;
      }
      resolve(value);
    };

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      finish(null);
    }, timeoutMs);

    void Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          if (settled) {
            socket.end();
            return;
          }
          activeSocket = socket;
          socket.write(command);
        },
        data(_socket, data) {
          if (settled) return;
          const buf = Buffer.from(data);
          totalBytes += buf.length;
          if (totalBytes > MAX_SOCKET1_RESPONSE_BYTES) {
            finish(null);
            return;
          }
          chunks.push(buf);
        },
        close() {
          finish(Buffer.concat(chunks).toString("utf8"));
        },
        end() {
          finish(Buffer.concat(chunks).toString("utf8"));
        },
        error() {
          finish(null);
        },
        connectError() {
          finish(null);
        },
      },
    }).catch(() => {
      finish(null);
    });
  });
}

export function createHyprlandIpcExecutor(
  options: HyprlandIpcExecutorOptions = {},
): HyprlandIpcExecutor {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HYPRLAND_SOCKET1_TIMEOUT_MS;

  return async (
    args: readonly string[],
  ): Promise<HyprlandIpcCommandResult | null> => {
    const wireCommand = formatHyprlandSocketCommand(args);
    if (wireCommand === null) {
      return null;
    }

    const socketPath =
      options.socket1Path !== undefined
        ? options.socket1Path
        : resolveHyprlandSocketPaths(options.env).socket1;
    if (!socketPath) {
      return null;
    }

    const response = await queryHyprlandSocket1(
      socketPath,
      wireCommand,
      timeoutMs,
    );
    if (response === null) {
      return null;
    }

    return {
      exitCode: 0,
      stdout: response,
      stderr: "",
    };
  };
}
