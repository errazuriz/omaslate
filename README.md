<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="OmaSlate">
</p>

<h1 align="center">OmaSlate</h1>

<p align="center">
  <img src="https://img.shields.io/badge/Bun-%3E%3D1.3-1b1e26?style=flat-square&labelColor=0c0d10&color=f5b935" alt="Bun >= 1.3">
  <img src="https://img.shields.io/badge/TypeScript-strict-1b1e26?style=flat-square&labelColor=0c0d10&color=38bdf8" alt="TypeScript">
  <img src="https://img.shields.io/badge/Preact-PWA-1b1e26?style=flat-square&labelColor=0c0d10&color=a78bfa" alt="Preact PWA">
  <img src="https://img.shields.io/badge/Hyprland-Omarchy-1b1e26?style=flat-square&labelColor=0c0d10&color=34d399" alt="Hyprland / Omarchy">
  <img src="https://img.shields.io/badge/License-MIT-1b1e26?style=flat-square&labelColor=0c0d10&color=8b909e" alt="MIT License">
</p>

<p align="center">
  An always-on, dustyPad-inspired companion <strong>Board</strong> and <strong>Macropad</strong> PWA for <strong>Omarchy / Hyprland</strong>.<br>
  Built with Bun, TypeScript, and Preact — served over Tailscale HTTPS to turn any iPad or iPhone into a live desktop deck.
</p>

<p align="center">
  <img src="docs/brand/preview-airport.png" alt="OmaSlate Airport Face Preview (iPad Landscape)" width="840">
</p>

<details>
<summary>Preview the live-synced <strong>Omarchy</strong> Face</summary>
<p align="center">
  <img src="docs/brand/preview-omarchy.png" alt="OmaSlate Omarchy Face Preview (iPad Landscape)" width="840">
</p>
</details>

<details>
<summary>Preview the first-class <strong>Agent Canvas</strong> (<code>[ BOARD | CANVAS ]</code> + D2 <code>--sketch</code> + quick-reply chips)</summary>
<p align="center">
  <img src="docs/brand/preview-canvas.png" alt="OmaSlate Agent Canvas Preview (iPad Landscape)" width="840">
</p>
</details>

---

## Highlights

### 4 Built-in Widgets
- **T3 Code Live (`t3-live`)** — Read-only SQLite monitor for local T3 Code agent threads, sorted by urgency (`perm`, `input`, `failed`, `limited`, `working`, `starting`, `waiting`, `done`) with one-tap focus and context-free `Resume`.
- **System & Clock (`system-clock`)** — Live clock alongside lightweight host CPU and memory telemetry.
- **Media & Audio (`media-audio`)** — Event-driven *Now Playing* console (`dbus-monitor` + `playerctl`) with album art, interactive touch-scrubbable track progress (`setPosition`) & long-press `±10 s` seek, multi-player switching, PipeWire output volume/mute (`wpctl`), and an active microphone mute toggle.
- **Macropad (`macropad`)** — Declarative touch button grid executing `hyprctl`, `key` (`wtype`), `shell`, and multi-step `macro` actions, with optional keycap `badge` legends, semantic screenshot icons, and live **stateful buttons** (`probe` + `states`). The default 3×2 preset leaves slot 6 intentionally open for your own (or agent-crafted) custom button.

### 3 On-Touch Top-Bar Drawers
- **`123` Numpad** — Floating touch numpad dispatching keystrokes directly into the focused window via Hyprland `sendshortcut`.
- **`TXT` Prompt Snippets** — Categorized, UTF-8 / multiline prompt snippets pasted cleanly via clipboard save/restore (terminal-aware `Ctrl+Shift+V` vs `Ctrl+V` + optional `autoEnter`), backed by the exact same YAML file as the `omaslate-snippets` (`walker --dmenu`) keyboard launcher on your Linux host.
- **`SW` Superwhisper** — Live dictation phase LED, one-tap dictation toggle, and microphone input switcher for local `superwhisper` users — usable on top of both `BOARD` and `CANVAS`.

### First-Class Agent Canvas (`[ BOARD | CANVAS ]`)
- **Persistent Top-Bar View Switcher** — Flip seamlessly between your widget deck (`BOARD`) and vector whiteboard (`CANVAS`) under the same top bar, with an unread pulse dot when an agent pushes new diagrams and optional `--focus` auto-switch.
- **Minimalist Paper Stage** — `Paper White` default + instant `airport`/`omarchy` Face toggle via CSS tokens, native touch pan & focal pinch-zoom (0 extra frontend deps), multi-board slides, ephemeral highlight/caption walkthrough cues, and a compact bottom HUD pill (`← 1/N →`, `Fit`, `Paper / Face`, `⋯`).
- **Dynamic Quick-Reply Chips + MCP `2025-11-25`** — Coding agents push **Mermaid**, optional **D2** (`--sketch`), or sanitized **SVG** diagrams via the dual-mode `omaslate-canvas` binary (MCP `2025-11-25` stdio server with `structuredContent` + tool annotations, or CLI mirror) over a local `0600` Unix socket, and can attach up to 4 optional quick-reply `choices` routed through `PasteEngine` (tap body to paste without `Enter`, tap `↵` to send in 1 tap, guarded by `hyprlock`). See [docs/agents/canvas-skill.md](docs/agents/canvas-skill.md).

### 2 Pluggable Faces
- **`airport` (default)** — Tactile split-flap departures-board aesthetic with high-contrast legibility for glanceable desk use.
- **`omarchy`** — Live-synced to your active Omarchy theme (`~/.config/omarchy/current/theme`), updating every connected Surface automatically when you switch themes.

### Security by Default
- **Loopback-only Bridge** — Binds strictly to `127.0.0.1:8765` with zero open LAN ports (refuses non-loopback `OMASLATE_HOST` unless `OMASLATE_ALLOW_NON_LOOPBACK=1` is explicitly set).
- **Tailscale HTTPS** — Exposed only to your private Tailnet via `tailscale serve` for trusted Safari HTTPS, PWA installability, and `WakeLock`.
- **Origin-verified WebSockets** — Rejects cross-origin WebSocket upgrade attempts.
- **`hyprlock` Lock Guard** — Refuses desktop input and action execution while the host screen is locked via `hyprlock`.

### Threat Model
- **Trust boundary:** Port `8765` has no built-in application login or token authentication. Anyone who can reach the Bridge over your Tailnet can trigger configured Macropad actions, switch workspaces, paste snippets, send keystrokes, and toggle dictation / microphone mute on your workstation.
- **Recommended Tailscale ACL:** Restrict TCP port `8765` on your workstation to your own personal devices (e.g., your tablet and phone tags/users) in your Tailnet ACL policy — do **not** expose OmaSlate on shared/team Tailnets without an ACL rule.
- **Lock-screen detection scope:** The session lock guard detects `hyprlock` only. If you use a different screen locker (e.g. `swaylock` or `gtklock`), OmaSlate will not automatically detect the locked state.

---

## Prerequisites

**Required on your Linux host:**
- Arch Linux / **Omarchy** with **Hyprland** (`hyprctl`)
- [Bun](https://bun.sh) `>= 1.3` (runtime + test runner + bundler)
- `curl` (used by `install:service` to verify Bridge health)
- [Tailscale](https://tailscale.com) (for `tailscale serve` HTTPS on your Tailnet)
- `wpctl` (WirePlumber / PipeWire), `playerctl`, and `wl-clipboard` (`wl-copy` / `wl-paste`)

**Optional integrations:**
- `dbus-monitor` (`dbus` package) — recommended for instant event-driven MPRIS updates in **Media & Audio** (falls back cleanly to polling if unavailable)
- `wtype` — for `kind: key` Macropad actions
- `walker` — for the `omaslate-snippets` host keyboard launcher (`walker --dmenu`)
- `t3` — for the **T3 Code Live** widget and `Resume` action
- `d2` (`pacman -S d2`) — optional diagram engine for **Agent Canvas** (`format: "d2"` + `--sketch` hand-drawn mode; Mermaid & SVG work built-in with zero external binaries)
- `superwhisper` — for the `SW` dictation & mic switcher drawer

> **Omarchy compatibility:** Built and tested on **Omarchy 3.8.5** (Hyprland). Core features (Hyprland IPC, `colors.toml` theme sync, Media/PipeWire, T3 Live, stateful Macropad, Snippets, Superwhisper) work on **Omarchy 4.x** as well — if your Omarchy 4.x setup uses Quickshell's launcher or `omasnap` flags, adjust the `Launcher` / `Area Shot` entries in `~/.config/omaslate/config.yaml`.

---

## Quickstart

Clone the repository on your Omarchy / Hyprland workstation, install dependencies, and install the `systemd --user` service:

```bash
git clone https://github.com/errazuriz/omaslate.git omaslate
cd omaslate
bun install
bun run install:service
```

`bun run install:service` builds the Board PWA, installs the `~/.local/bin/omaslate-snippets` and `~/.local/bin/omaslate-canvas` wrappers, enables `omaslate.service` under `systemd --user`, verifies `http://127.0.0.1:8765/health`, and configures `tailscale serve` on port `8765`.

### Add to iPad / iPhone Home Screen

1. Ensure your iPad or iPhone is connected to the same Tailnet.
2. Open Safari and visit:
   ```text
   https://<your-host>.<tailnet>.ts.net:8765
   ```
3. Tap **Share → Add to Home Screen** for full-screen standalone PWA mode.

> **iPadOS Wake Lock note:** Home Screen standalone PWAs gained working `navigator.wakeLock` support in **iPadOS 18.4**. On **iPadOS 17**, Safari's Screen Wake Lock only applies in regular browser tabs, so set **Settings → Display & Brightness → Auto-Lock → Never** when running OmaSlate from the Home Screen.

---

## Configuration

Both configuration files are auto-seeded on first launch and **hot-reloaded live on save**. If an edit has invalid YAML or fails schema validation, OmaSlate keeps the last valid config active and shows a non-blocking banner on connected Surfaces.

- **Deck Config:** `~/.config/omaslate/config.yaml` (seeded from [config.example.yaml](config.example.yaml))
  - Choose your `face` (`airport` or `omarchy`), configure the 12-column widget grid, optionally configure `t3-live` (e.g. `windowClass`), and customize your `macropad` buttons and multi-step macros.
- **Snippets Config:** `~/.config/omaslate/snippets.yaml` (seeded from [snippets.example.yaml](snippets.example.yaml))
  - Single source of truth shared between the Board's `TXT` drawer and the `omaslate-snippets` CLI on your workstation.

### Hyprland Keybinding for Prompt Snippets

Bind `omaslate-snippets` in `~/.config/hypr/bindings.conf` to trigger the same snippets from your physical keyboard via `walker --dmenu`:

```ini
bindd = SUPER, semicolon, OmaSlate Prompt Snippets, exec, omaslate-snippets
```

---

## Customizing & Building Widgets

### YAML Layout Customization (`config.yaml`)

OmaSlate's modular widget seam lets you reshape your deck entirely in `~/.config/omaslate/config.yaml` with live hot-reload:

- **Custom grid proportions:** Tune row or column ratios with `grid.rowWeights` and `grid.colWeights` (rendered as `minmax(0, <w>fr)` tracks):
  ```yaml
  grid:
    columns: 12
    gap: 12
    rowWeights: [0.78, 1.24, 0.98]
  ```
- **Multi-instance widgets (`type` vs `id`):** Give each instance a unique `id` and point `type` at any registered **Widget Type** (when `type` is omitted, it defaults to `id`):
  ```yaml
  widgets:
    - id: clock-utc
      type: system-clock
      title: UTC Clock
      options:
        timeZone: "UTC"
  ```
- **Mount any widget as a top-bar drawer:** Set `surface: drawer` on any widget entry to move it into a top-bar drawer pill instead of consuming grid space.
- **Stateful Macropad buttons (`probe` + `states`):** Any Macropad button can poll a lightweight `shell` command or `file` flag (paused automatically when no Surfaces are connected, and re-probed right after press) to change its `label`, `badge`, `icon`, `color`, and lit `active` state live:
  ```yaml
  macropad:
    columns: 3
    buttons:
      - id: night-light
        label: Night Light
        icon: moon
        action:
          kind: shell
          command: "pkill hyprsunset || hyprsunset -t 4200 &"
        probe:
          kind: shell
          command: "pgrep -x hyprsunset >/dev/null && echo on || echo off"
          intervalMs: 5000
        states:
          "on":
            badge: "ON"
            color: "#f59e0b"
            active: true
          "off":
            badge: "OFF"
            active: false
  ```
- **Hide built-in drawers:** Built-in on-demand drawers (`numpad`, `snippets`, `superwhisper`) appear automatically unless explicitly disabled:
  ```yaml
  widgets:
    - id: superwhisper
      enabled: false
  ```

### Agent-First Widget & Macropad Authoring

Want a custom 6th Macropad keycap (Night Light, VPN, DND, Display profile) or a bespoke native widget (Pomodoro timer, Docker status, GitHub PRs, Home Assistant)? OmaSlate is intentionally designed for **coding agents** — with strict TypeScript contracts, both **Faces** (`airport` + `omarchy`), sub-second unit tests, and a 2-entry registration seam requiring zero edits to core server, config-loader, top-bar, or layout files.

Point your coding agent at [AGENTS.md](AGENTS.md) and [docs/agents/adding-a-widget.md](docs/agents/adding-a-widget.md):

1. Create `src/bridge/widgets/<slug>.ts`, `src/board/widgets/<slug>.tsx`, and `tests/<slug>.test.ts` (plus the state type in `src/shared/types.ts`).
2. Register **1 factory entry** in `src/bridge/widget-factories.ts` and **1 view/drawer entry** in `src/board/widget-registry.tsx`.
3. Run `bun test && bun run typecheck && bun run build`.

#### Copy-Paste Prompts for Your Coding Agent

- **Fill Macropad slot 6 with a live stateful button:**
  > *"Read `AGENTS.md` and `config.example.yaml`, then add a 6th stateful button to my `~/.config/omaslate/config.yaml` Macropad that toggles `<your tool, e.g. hyprsunset night light / Tailscale exit node / Do Not Disturb>` using `probe` + `states` + `badge` so the keycap reflects its live on/off status."*
- **Build a brand-new native Widget Type:**
  > *"Follow `docs/agents/adding-a-widget.md` and `docs/brand/README.md` to build a `<widget name, e.g. Pomodoro Timer>` widget for OmaSlate with both `airport` and `omarchy` Face styling, `setActive(false)` idle suspension, and sub-second unit tests."*

---

## Architecture & Docs

```mermaid
flowchart LR
  Surface["iPad / iPhone PWA (Board)"] <-->|"WSS JSON (snapshot / patch / action)"| TS["Tailscale Serve HTTPS :8765"]
  TS <-->|"Loopback 127.0.0.1:8765"| Bridge["OmaSlate Bridge (Bun)"]
  Bridge --> Hypr["Hyprland Socket1 / Socket2"]
  Bridge --> Audio["PipeWire (wpctl) + MPRIS (dbus-monitor)"]
  Bridge --> SQLite["T3 Code SQLite (read-only)"]
  Bridge --> Tools["wl-clipboard / superwhisper / custom probes"]
```

- [AGENTS.md](AGENTS.md) — Compact agent onboarding map, verification commands, and core invariants
- [GLOSSARY.md](GLOSSARY.md) — Canonical domain vocabulary (`Host`, `Surface`, `Bridge`, `Board`, `Widget`, `Face`, `Action`)
- [docs/brand/README.md](docs/brand/README.md) — Brand identity guide, color tokens, and modular widget icon grammar
- [docs/adr/](docs/adr/) — Architecture Decision Records:
  - [ADR-0001](docs/adr/0001-bun-typescript-bridge-and-preact-pwa.md) — Bun + TypeScript Bridge and Preact PWA
  - [ADR-0002](docs/adr/0002-tailscale-serve-dedicated-port-no-app-auth.md) — Tailscale Serve on Dedicated HTTPS Port
  - [ADR-0003](docs/adr/0003-readonly-t3-sqlite-feed-without-own-database.md) — Read-Only T3 SQLite Feed Without Own Database
  - [ADR-0004](docs/adr/0004-pluggable-widget-seam-architecture.md) — Pluggable Widget Seam Architecture
  - [ADR-0005](docs/adr/0005-pragmatic-testing-strategy.md) — Pragmatic 80/20 Testing Strategy
  - [ADR-0006](docs/adr/0006-modular-widget-architecture.md) — Modular Widget Architecture
- [docs/agents/adding-a-widget.md](docs/agents/adding-a-widget.md) — Agent-first widget authoring guide

---

## Development

```bash
bun test           # Run unit & integration tests
bun run typecheck  # TypeScript check (tsc --noEmit)
bun run build      # Build the Preact Board PWA into dist/
bun run dev        # Build + run the Bridge with live reload
```

Check service logs when running under `systemd --user`:

```bash
journalctl --user -u omaslate -f
```

---

## License

[MIT](LICENSE) © 2026 OmaSlate Contributors
