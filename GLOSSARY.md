# Glossary

Canonical domain vocabulary for **OmaSlate** (`omaslate`). Use these terms consistently across specs, ADRs, issues, modules, and tests.

## Core Concepts

* **Host**: Your primary Linux workstation (running Arch Linux / Omarchy + Hyprland) that runs the **Bridge** and executes desktop **Actions**.
* **Surface**: A client device rendering the PWA over HTTPS (a tablet in landscape as the primary layout, or a phone in portrait as the compact layout).
* **Bridge**: The local Bun/TypeScript daemon running on the **Host** (`127.0.0.1:8765`), exposed to the Tailnet via `tailscale serve`. It serves the PWA, hosts registered **Widgets**, streams **Board State** over WebSocket, and routes **Actions**. *(Avoid: "backend API", "microservice".)*
* **Board**: The full-screen PWA rendered on a **Surface**, displaying a fixed top bar (**Workspaces**, active window, connection status, and **Omarchy Theme**) above a configurable grid of **Widgets** defined by **Deck Config**.
* **Widget**: A self-contained, pluggable instance of live state and/or touch controls rendered on the **Board** (either in the main grid or as a top-bar drawer via `surface: "grid" | "drawer"`) and backed by a **Widget Provider** on the **Bridge**, identified by a unique instance `id` (e.g., `t3-live`, `media-audio`, `macropad`, `clock-utc`).
* **Widget Type**: A registered widget blueprint identified by a lowercase kebab-case slug (e.g., `system-clock`, `t3-live`, `snippets`) that pairs a **Bridge** `WidgetProviderFactory` with a **Board** `BoardWidgetDefinition`. Multiple **Widget** instances may share one **Widget Type** via distinct `id`s and per-instance `options` (`resolveWidgetType` defaults `type` to `id` when omitted).
* **Widget Manifest**: The declarative registration metadata for a **Widget Type** across the two modularity seams — its `WidgetProviderFactory` (`type`, `onDemand`, `validateOptions`, `sanitizeOptions`, `create`) in `src/bridge/widget-factories.ts` and its `BoardWidgetDefinition` (`type`, `View`, `selfHeadered`, optional `WidgetDrawerSpec` for top-bar drawers) in `src/board/widget-registry.tsx`.
* **Widget Provider**: The **Bridge**-side **Module** instance behind a **Widget**, created per `instanceId` by a `WidgetProviderFactory` and implementing a uniform **Interface** (`id`, `start(emit, config)`, `stop()`, optional `setActive(active)`, `snapshot()`, `execute(action, payload)`).
* **Board State**: The unified, live state snapshot pushed from the **Bridge** to every connected **Surface**, containing core desktop state (**Workspaces**, active window, **Omarchy Theme**, **Deck Config** layout/errors) plus a map of active **Widget** states keyed by widget instance ID.
* **Deck Config**: The declarative YAML file on the **Host** defining the active **Face**, grid dimensions and optional track weights (`rowWeights`, `colWeights`), which **Widgets** are placed on the **Board** (`id`, optional `type`, `surface`, placement, and per-widget `options`), and **Macropad** buttons/**Actions**, reloaded live on save.
* **Omarchy Theme**: The active color palette read from the **Host**'s Omarchy theme file (with a built-in dark fallback) and pushed live to every **Surface** as CSS custom properties, used by the `omarchy` **Face**.
* **Face**: A complete visual skin for the **Board** (palette, typography, card/keycap geometry, and micro-animations) applied via a clean CSS seam without changing **Widget** structure. MVP ships with two **Faces**: `airport` (default — split-flap departures-board aesthetic) and `omarchy` (live-synced to **Omarchy Theme**).

## Desktop & Macropad

* **Workspace**: A Hyprland virtual desktop (numbered `1..N` or special/scratchpad) controllable from the top bar (tap to switch, long-press to move the focused window).
* **Action**: An executable desktop command triggered from a **Surface** and run on the **Host**. Core **Action** kinds: `hyprctl`, `key` (via `wtype`), `shell`, and `macro` (ordered sequence of steps with optional `delay` in milliseconds). **Widgets** may also handle widget-scoped **Actions**.
* **Macropad**: A built-in **Widget** (`macropad`) rendering a configurable touch button grid backed by **Deck Config**.
* **Media & Audio**: A built-in **Widget** (`media-audio`) exposing *Now Playing* metadata and transport controls (`playerctl`) plus output volume and mute controls (`wpctl`).
* **System & Clock**: A built-in **Widget** (`system-clock`) showing live clock and lightweight **Host** telemetry (CPU %, memory %).

## T3 Code Live Widget (`t3-live`)

* **Thread**: A T3 Code agent conversation read in read-only mode by the `t3-live` **Widget Provider** from the **Host**'s T3 Code SQLite database.
* **Phase**: The derived urgency/lifecycle state of a **Thread**, ordered from highest to lowest urgency: `perm` (approval needed), `input` (question waiting), `failed` (stopped with error), `limited` (usage limit reached), `working` (actively running a turn), `starting` (queued/preparing), `waiting` (watching PR or background work), and `done` (recently completed, shown briefly).
* **Resume**: A `t3-live` widget **Action** that invokes the local `t3` CLI to continue a `failed` or reset `limited` **Thread** on the **Host**.

## Prompt Snippets (`snippets`)

* **Snippet**: A reusable frequent phrase or short prompt (with `id`, `label`, `text`, optional `category`, and optional `autoEnter`) stored in **Snippets Config** and triggerable from either a **Surface** or the **Host**'s physical keyboard.
* **Snippets Config**: The single-source-of-truth YAML file on the **Host** (`~/.config/omaslate/snippets.yaml`, auto-seeded and hot-reloaded on save) shared by the `snippets` **Widget Provider** on the **Bridge** and the `omaslate-snippets` (`walker --dmenu`) CLI on the **Host**.
* **Paste Engine**: The shared **Host** module that saves the current Wayland clipboard (`wl-paste`), copies a **Snippet** (`wl-copy`), dispatches a terminal-aware paste shortcut via Hyprland (`Ctrl+Shift+V` for terminals, `Ctrl+V` otherwise) with optional `Return` (`autoEnter`), and restores the previous clipboard cleanly.

## Superwhisper Dictation (`superwhisper`)

* **Superwhisper**: The local voice-to-text dictation daemon (`superwhisper.service` / `/usr/bin/superwhisper`) running on the **Host**, exposed to **OmaSlate** via the on-demand `superwhisper` **Widget Provider** and the minimalist `SW` top-bar drawer.
* **Dictation Phase**: The live lifecycle state reported by **Superwhisper** (`idle`, `recording`, `working`, `complete`, `init`, or `unavailable`), shown both as a live LED indicator on the `SW` top-bar button and inside the `SW` drawer.
