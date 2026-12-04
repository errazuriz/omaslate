import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";
import type { RunCommand } from "../src/bridge/action-executor.ts";
import {
  HyprlandStateModule,
  queryHyprlandSocket1,
} from "../src/bridge/hyprland-state.ts";
import type { HyprlandState } from "../src/shared/types.ts";

describe("HyprlandStateModule", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "omaslate-hypr-test-"));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  test("normalizes workspaces with minWorkspaces, active workspace fallback, invalid ID filtering, and activeWindow", async () => {
    const runCommand: RunCommand = async (cmd) => {
      if (cmd[2] === "workspaces") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            { id: -99, name: "special:magic", windows: 1 },
            { id: 0, name: "zero", windows: 1 },
            { id: 2, name: "  dev  ", windows: 3.4 },
            { id: 1, name: "", windows: -2 },
          ]),
          stderr: "",
        };
      }
      if (cmd[2] === "activeworkspace") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: 7, name: "chat", windows: 2 }),
          stderr: "",
        };
      }
      if (cmd[2] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            title: "  OmaSlate — Terminal  ",
            class: "Alacritty",
            address: "0xabc123",
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const mod = new HyprlandStateModule({
      runCommand,
      minWorkspaces: 4,
      instanceSignature: "test-sig",
      socket1Path: null,
      socket2Path: null,
    });

    const state = await mod.refresh();
    expect(state.available).toBe(true);
    expect(state.activeWorkspaceId).toBe(7);
    expect(state.workspaces).toEqual([
      { id: 1, name: "1", windows: 0, active: false },
      { id: 2, name: "dev", windows: 3, active: false },
      { id: 3, name: "3", windows: 0, active: false },
      { id: 4, name: "4", windows: 0, active: false },
      { id: 7, name: "chat", windows: 2, active: true },
    ]);
    expect(state.activeWindow).toEqual({
      title: "OmaSlate — Terminal",
      class: "Alacritty",
      address: "0xabc123",
    });
  });

  test("falls back to hyprctl when socket1 returns empty, malformed JSON, or invalid shape", async () => {
    const socket1Path = join(tempDir, ".socket.sock");
    let socket1Mode: "valid" | "empty" | "malformed" | "wrong-shape" = "valid";

    const server = Bun.listen({
      unix: socket1Path,
      socket: {
        data(socket, data) {
          const req = Buffer.from(data).toString("utf8");
          if (socket1Mode === "empty") {
            socket.end();
            return;
          }
          if (socket1Mode === "malformed") {
            socket.write("{not valid json");
            socket.end();
            return;
          }
          if (socket1Mode === "wrong-shape") {
            // workspaces expects array -> send object; activeworkspace/activewindow expect object -> send array
            socket.write(req === "j/workspaces" ? '{"bad":true}' : "[]");
            socket.end();
            return;
          }
          if (req === "j/workspaces") {
            socket.write(JSON.stringify([{ id: 1, name: "sock1", windows: 1 }]));
          } else if (req === "j/activeworkspace") {
            socket.write(JSON.stringify({ id: 1, name: "sock1", windows: 1 }));
          } else if (req === "j/activewindow") {
            socket.write(
              JSON.stringify({
                title: "From Socket1",
                class: "kitty",
                address: "0x1",
              }),
            );
          }
          socket.end();
        },
      },
    });

    const hyprctlCalls: string[][] = [];
    const runCommand: RunCommand = async (cmd) => {
      hyprctlCalls.push([...cmd]);
      if (cmd[2] === "workspaces") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ id: 1, name: "fallback", windows: 2 }]),
          stderr: "",
        };
      }
      if (cmd[2] === "activeworkspace") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: 1, name: "fallback", windows: 2 }),
          stderr: "",
        };
      }
      if (cmd[2] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            title: "From Hyprctl Fallback",
            class: "firefox",
            address: "0x2",
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    try {
      const mod = new HyprlandStateModule({
        runCommand,
        minWorkspaces: 2,
        instanceSignature: "test-sig",
        socket1Path,
        socket2Path: null,
      });

      // 1. Valid socket1 IPC succeeds without spawning hyprctl
      socket1Mode = "valid";
      const directState = await mod.refresh();
      expect(hyprctlCalls).toHaveLength(0);
      expect(directState.available).toBe(true);
      expect(directState.workspaces[0]?.name).toBe("sock1");
      expect(directState.activeWindow?.title).toBe("From Socket1");

      // 2. Empty, malformed, and wrong-shape socket1 responses all fall back cleanly to hyprctl
      for (const badMode of ["empty", "malformed", "wrong-shape"] as const) {
        hyprctlCalls.length = 0;
        socket1Mode = badMode;
        const fallbackState = await mod.refresh();
        expect(hyprctlCalls).toHaveLength(3);
        expect(fallbackState.available).toBe(true);
        expect(fallbackState.workspaces[0]?.name).toBe("fallback");
        expect(fallbackState.activeWindow?.title).toBe("From Hyprctl Fallback");
      }

      // 3. queryHyprlandSocket1 returns null cleanly when socket does not exist
      expect(
        await queryHyprlandSocket1(join(tempDir, "missing.sock"), "j/workspaces"),
      ).toBeNull();
    } finally {
      server.stop(true);
    }
  });

  test("handles socket2 chunking, windowtitlev2 events, oversized buffer cap, and dirtyWhileIdle on setActive", async () => {
    const socket2Path = join(tempDir, ".socket2.sock");
    let clientSock: Socket<undefined> | null = null;
    let resolveConnected: (() => void) | null = null;
    const connected = new Promise<void>((r) => {
      resolveConnected = r;
    });

    const server = Bun.listen<undefined>({
      unix: socket2Path,
      socket: {
        open(socket) {
          clientSock = socket;
          resolveConnected?.();
        },
        data() {},
      },
    });

    let currentTitle = "Initial Window";
    let refreshCount = 0;
    const runCommand: RunCommand = async (cmd) => {
      if (cmd[2] === "workspaces") {
        refreshCount += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ id: 1, name: "1", windows: 1 }]),
          stderr: "",
        };
      }
      if (cmd[2] === "activeworkspace") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: 1, name: "1", windows: 1 }),
          stderr: "",
        };
      }
      if (cmd[2] === "activewindow") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            title: currentTitle,
            class: "Alacritty",
            address: "0x10",
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const changes: HyprlandState[] = [];
    const mod = new HyprlandStateModule({
      runCommand,
      debounceMs: 10,
      reconnectMs: 5000,
      minWorkspaces: 2,
      instanceSignature: "test-sig",
      socket1Path: null,
      socket2Path,
    });

    const waitFor = async (predicate: () => boolean, timeoutMs = 500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await Bun.sleep(5);
      }
      throw new Error("Timed out waiting for HyprlandStateModule update");
    };

    try {
      mod.start((state) => changes.push(state));
      await connected;
      await waitFor(() => mod.snapshot().available === true);
      expect(mod.snapshot().activeWindow?.title).toBe("Initial Window");

      // 1. Chunked `windowtitlev2>>` event split across two TCP/Unix writes triggers refresh
      currentTitle = "Renamed via windowtitlev2";
      clientSock!.write("windowtitle");
      await Bun.sleep(5);
      clientSock!.write("v2>>0x10,Renamed via windowtitlev2\n");
      await waitFor(
        () => mod.snapshot().activeWindow?.title === "Renamed via windowtitlev2",
      );

      // 2. Oversized unterminated line (> 256 KiB) is dropped cleanly without breaking subsequent events
      const oversizedPayload = "x".repeat(300 * 1024);
      clientSock!.write(oversizedPayload);
      await Bun.sleep(10);
      currentTitle = "Recovered After Cap";
      clientSock!.write("\nactivewindowv2>>0x10\n");
      await waitFor(
        () => mod.snapshot().activeWindow?.title === "Recovered After Cap",
      );

      // 3. setActive(false) suppresses refresh while recording dirtyWhileIdle; setActive(true) refreshes immediately
      mod.setActive(false);
      const refreshesBeforeIdle = refreshCount;
      currentTitle = "Updated While Idle";
      clientSock!.write("workspacev2>>2,2\n");
      await Bun.sleep(30);
      expect(refreshCount).toBe(refreshesBeforeIdle);

      mod.setActive(true);
      await waitFor(
        () => mod.snapshot().activeWindow?.title === "Updated While Idle",
      );
      expect(refreshCount).toBeGreaterThan(refreshesBeforeIdle);
      expect(changes.length).toBeGreaterThanOrEqual(3);
    } finally {
      mod.stop();
      server.stop(true);
    }
  });
});
