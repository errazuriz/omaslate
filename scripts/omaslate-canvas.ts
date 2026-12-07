#!/usr/bin/env bun
/**
 * Dual-mode Agent Canvas binary for OmaSlate:
 *   - Zero CLI args: Lean MCP 2025-11-25 Stdio JSON-RPC 2.0 Server
 *   - With CLI args: CLI Mirror over the Host Bridge Unix socket
 */

export {
  CanvasSocketClient,
  CanvasSocketError,
  inferCanvasFormat,
  type CanvasClientErrorCode,
  type CanvasSocketClientOptions,
} from "./canvas/client.ts";

export {
  createCanvasMcpHandler,
  runCanvasMcpStdio,
  type CanvasMcpHandler,
  type CanvasMcpStdioOptions,
  type JsonRpcError,
  type JsonRpcResponse,
  type McpToolAnnotations,
  type McpToolDefinition,
} from "./canvas/mcp.ts";

export {
  parseCanvasCliArgs,
  runCanvasCli,
  type CanvasCliOptions,
  type ParsedCanvasCliCommand,
} from "./canvas/cli.ts";

import { runCanvasCli } from "./canvas/cli.ts";
import { runCanvasMcpStdio } from "./canvas/mcp.ts";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    await runCanvasMcpStdio();
  } else {
    const exitCode = await runCanvasCli(args);
    process.exit(exitCode);
  }
}
