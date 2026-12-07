# OmaSlate

Companion **Board** & **Macropad** PWA for Omarchy / Hyprland (Bun/TypeScript **Bridge** + Preact **Board** over Tailscale HTTPS).

## Repo Map

- `src/shared/` — `types.ts` (WebSocket protocol, `DeckConfig`, widget state types, `ActionResult`) and `canvas-protocol.ts` (Unix-socket Agent Canvas wire contract).
- `src/bridge/` — Host daemon: `server.ts` (HTTP/WS hub + idle suspension + read-only `/api/canvas/:boardId/:pageId.svg`), `action-executor.ts` (`hyprlock` guard + Hyprland Socket1 IPC), `deck-config.ts` / `snippets-config.ts` (live YAML hot-reload), `paste-engine.ts`, `canvas/` (`sanitizer.ts`, `compiler.ts`, `store.ts`, `socket-server.ts`), `widget-factories.ts` (central provider registry), and `widgets/*.ts`.
- `src/board/` — Preact PWA: `app.tsx`, `use-board-state.ts` (WS reconnect + wake watchdog), `widget-registry.tsx` (central view/drawer registry), `canvas-pan-zoom.ts`, `split-flap.tsx`, `tactile.ts`, `icons.tsx`, `styles.css`, `faces/{airport,omarchy}.css`, and `widgets/*.tsx`.
- `scripts/` — `build.ts`, `install-service.sh`, `omaslate-snippets.ts`, and `omaslate-canvas.ts` (dual-mode MCP stdio / CLI Agent Canvas binary).
- `tests/` — Fast Bun unit & integration tests (keep total suite `< 1s`; never send live desktop keystrokes or touch user configs).
- `config.example.yaml` / `snippets.example.yaml` — Default public seed presets (user runtime configs live under `~/.config/omaslate/`).

## Verification Commands

```bash
bun test           # Fast TDD suite (< 1s)
bun run typecheck  # Strict TypeScript check (tsc --noEmit)
bun run build      # Bundle Preact Board PWA into dist/public/ with buildId
```

## Core Invariants

- **Zero idle overhead:** Providers with timers or child processes must implement `setActive(active: boolean)` and stop all polling/watchers when suspended.
- **Session lock boundary:** Every desktop-mutating action must check `actionExecutor.guardLocked()`; mid-sequence re-checks after sleeps must pass `{ fresh: true }`.
- **Host-only secrets:** Never leak raw shell commands, `config.macropad`, device UUIDs, or unredacted `homedir()` paths to Board clients (use `redactHomePath` and factory `sanitizeOptions`).
- **Two Faces:** All Board UI must render cleanly in both `airport` and `omarchy` Faces at `1024×665` (iPad landscape, `0px` overflow) and `390×844` (iPhone portrait).
- **Stateful Macropad buttons:** Buttons in `config.yaml` support optional `badge`, `probe` (`shell` or `file`, paused when idle), and per-state `states` overrides.

## Agent Skills & Guides

### Adding a Widget

Agent-first recipe for adding a new **Widget Type** (zero-scatter 2-entry registration seam, minimal Bridge/Board skeletons, Faces & touch rules, and ADR-0005 TDD checklist). See `docs/agents/adding-a-widget.md`.

### Domain Docs

Single-context (`GLOSSARY.md` + `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Local Issue Tracker & Spec-Driven Workflow

Local feature specs and numbered TDD tickets live in gitignored `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Agent Canvas Skill

Usage rules, MCP `2025-11-25` / CLI setup snippets, quick-reply `choices`, and diagram grammar for pushing vector diagrams to OmaSlate's first-class `BOARD | CANVAS` iPad view. See `docs/agents/canvas-skill.md`.

### Brand & Icon System

Color tokens, app mark, and modular 64×64 widget icon grammar. See `docs/brand/README.md`.
