---
name: omaslate-canvas
description: Push live vector diagrams (Mermaid, D2, SVG) to the OmaSlate companion iPad Canvas via MCP stdio or CLI when a visual beats terminal text.
---

# OmaSlate Agent Canvas

Render clean, theme-aware vector diagrams on the user's companion iPad **Board** via the Host **Bridge** Unix socket (`scripts/omaslate-canvas.ts`).

## Trigger Gate

- **Push** only when a figure communicates faster than terminal text: system architecture, request/data flows, state machines, ER schemas, or deployment timelines.
- **Skip** for short factual answers, command output, raw logs, stack traces, diffs, or walls of code.

## Visual Grammar

- **Story heading**: Set page `title` to a takeaway sentence (e.g. `"Bridge compiles Mermaid once and broadcasts SVG"`), not a generic noun (`"Architecture"`).
- **Tight density**: Keep each page to **8–12 nodes max**. Split complex flows across multiple pages (`overview`, `step-1`, `step-2`) on one board.
- **Verb-labeled arrows**: Label every edge with an action (`POST /v1/set`, `sanitizes`, `streams patch`).
- **Format priority**:
  1. **Mermaid** (`format: "mermaid"`) — default, zero extra host binary required.
  2. **D2** (`format: "d2"`, `sketch: true` / `--sketch`) — when `d2Available: true` in `canvas_state` / `status` and hand-drawn boxes fit the topic.
  3. **Raw SVG** (`format: "svg"`) — only for custom layouts Mermaid/D2 cannot express. Must declare `viewBox`, use `currentColor` and `--canvas-*` tokens (`--canvas-bg`, `--canvas-surface`, `--canvas-fg`, `--canvas-muted`, `--canvas-accent`, `--canvas-border`), and contain **zero** external URLs, `<script>`, or inline event handlers.

## Edit-in-Place, Quick-Reply Choices & Walkthrough Loop

1. **Reuse `(boardId, pageId)`** when iterating on a diagram instead of spawning duplicate boards.
2. **Read `warnings` and `hints`** in every tool response; fix syntax errors or oversized layouts immediately.
3. **Focus etiquette**: Omit `focus: true` (and `open: true`) during background work so the iPad top-bar badge updates silently. Pass `focus: true` only when the user explicitly asked to view the diagram right now.
4. **Guided walkthroughs**: Call `canvas_state` to inspect `nodeIds`, then sequence `canvas_focus` with `ids`, `caption`, and `zoom: "ids"` (or step across pages) to narrate one hop at a time.
5. **Quick-reply choices**: When presenting options or asking the user for a decision, attach up to **4** `choices` on `canvas_set` or `canvas_focus` (strings or `{ label, value? }`, label `<= 48` chars, value `<= 500` chars). Tapping a chip on the iPad pastes/sends the reply into the focused Host window via `PasteEngine` (guarded by `hyprlock`) and records `lastFeedback` on the page, readable via `canvas_state`. Pass `choices: []` on `canvas_focus` to clear chips.

## MCP Tools (Zero-Arg Stdio Mode, MCP `2025-11-25`)

All tools expose MCP `2025-11-25` tool annotations (`readOnlyHint`, `idempotentHint`, `destructiveHint`, `openWorldHint`) and return compact JSON in both `structuredContent` and `content[0].text` (never echoing raw SVG).

| Tool | Purpose |
| --- | --- |
| `canvas_board` | `list`, `open`, `clear`, or `delete` boards and switch active page. |
| `canvas_set` | Render `mermaid`, `d2`, or `svg` onto `(boardId, pageId)` with optional caption, highlight, and `choices` (max 4). |
| `canvas_focus` | Ephemeral highlight, zoom (`fit` \| `ids`), timed narration caption cue, and optional `choices` update/clear. |
| `canvas_state` | Read active boards, pages, `d2Available`, `nodeIds`, `choices`, and `lastFeedback` (`summary` or `json`). |

## Setup Snippets (MCP Stdio)

Replace `/path/to/omaslate` with your local clone path (zero CLI arguments launches MCP stdio mode).

### Claude Code (`~/.claude.json` or `.mcp.json`)

```json
{
  "mcpServers": {
    "omaslate-canvas": {
      "command": "bun",
      "args": ["run", "/path/to/omaslate/scripts/omaslate-canvas.ts"]
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.omaslate-canvas]
command = "bun"
args = ["run", "/path/to/omaslate/scripts/omaslate-canvas.ts"]
```

### T3 Code (MCP Server Config)

```json
{
  "name": "omaslate-canvas",
  "transport": "stdio",
  "command": "bun",
  "args": ["run", "/path/to/omaslate/scripts/omaslate-canvas.ts"]
}
```

## CLI Mirror Examples

```bash
# Check Bridge canvas socket health and d2 availability
bun run scripts/omaslate-canvas.ts status

# Render a Mermaid file with quick-reply choices and focus on the iPad
bun run scripts/omaslate-canvas.ts set diagram.mmd \
  --board arch --page overview --title "Bridge streams patches over WS" \
  --choice "Approve" --choice "Option A=Implement Option A with floating HUD" --focus

# Pipe Mermaid from stdin
printf 'flowchart LR\n  A[Agent]-->|Unix socket|B[Bridge]\n' \
  | bun run scripts/omaslate-canvas.ts set - --format mermaid --board arch

# Highlight nodes with a narration caption + choices and inspect state (including lastFeedback)
bun run scripts/omaslate-canvas.ts focus --board arch --ids A,B --caption "Local IPC only" --zoom ids --choice "Proceed"
bun run scripts/omaslate-canvas.ts state --board arch --json
bun run scripts/omaslate-canvas.ts board list
```
