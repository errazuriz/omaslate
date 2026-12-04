# ADR-0006: Modular Widget Architecture

- **Status:** Accepted
- **Date:** 2026-12-04
- **Extends:** [ADR-0004: Pluggable Widget Seam Architecture](./0004-pluggable-widget-seam-architecture.md)

## Context

[ADR-0004](./0004-pluggable-widget-seam-architecture.md) established the core **Widget Provider** interface and generic `BoardState.widgets` map, decoupling **Bridge** transport from individual tools. As OmaSlate grew from 4 grid widgets to 7 built-in **Widgets** (including 3 top-bar drawers: `numpad`, `snippets`, and `superwhisper`), several remaining coupling points surfaced:

- Widget `id` doubled as the widget type, preventing multiple instances of the same widget (for example, two clocks in different time zones).
- Provider instantiation, option validation, and drawer plumbing were scattered across `src/bridge/index.ts`, `src/bridge/deck-config.ts`, `src/board/top-bar.tsx`, and `src/board/app.tsx`.
- Adding a new drawer required dedicated JSX props and state hooks in `TopBar` and `App`, and regular grid widgets could not be mounted as top-bar drawers from **Deck Config**.
- Grid row proportions were hardcoded in `boardGridStyle` for the default 3-row Omarchy layout rather than configurable per deck.

We wanted a modular architecture where a human or coding agent can add a complete, native **Widget Type** (grid or drawer) with minimal touch points, zero core-file edits, and full support for multi-instance configs and custom layouts.

## Decision

Extend the [ADR-0004](./0004-pluggable-widget-seam-architecture.md) seam across the **Shared Contract**, **Bridge**, **Board**, and **Deck Config**:

1. **Separate Widget Type from Instance ID (`src/shared/types.ts`):**
   - `WidgetConfig` carries a unique instance `id: WidgetId` and an optional `type?: WidgetType`.
   - `resolveWidgetType(widget)` returns `widget.type ?? widget.id`, preserving 100% backward compatibility with existing YAML configs while enabling multi-instance widgets (e.g. `id: clock-utc`, `type: system-clock`).

2. **Centralized Bridge Factory Registry (`src/bridge/widget-factories.ts`):**
   - Introduce `WidgetProviderFactory<TState>` (`type`, `onDemand?`, `validateOptions?`, `sanitizeOptions?`, `create(instanceId)`) and `BridgeContext` (`deckConfig`, `snippetsConfig`, `runCommand`, `actionExecutor`, `pasteEngine`, `startMprisWatcher?`).
   - All built-in **Widget Types** register in one list: `createBuiltInWidgetFactories(ctx)`.
   - `collectWidgetOptionValidators(factories)` feeds per-widget option validators into `DeckConfigModule` automatically, eliminating per-widget validation branches from `src/bridge/deck-config.ts`.
   - `sanitizeConfigForBoard` in `src/bridge/server.ts` runs each factory's optional `sanitizeOptions` hook before pushing `DeckConfig` over WebSocket so host-only options or secrets never reach **Surfaces**.
   - `BridgeServer` resolves providers by `resolveWidgetType`, creates independent provider instances per `WidgetConfig.id`, restarts instances when `type` or `options` change on hot reload, and keeps `onDemand` factories active unless explicitly configured or disabled (`enabled: false`) by `id` or `type`.

3. **Declarative Board Registry & Generic Drawer Host (`src/board/widget-registry.tsx`, `src/board/top-bar.tsx`, `src/board/app.tsx`):**
   - Replace ad-hoc view maps and hardcoded drawer wiring with `WIDGET_DEFINITIONS: Record<WidgetType, BoardWidgetDefinition>`.
   - Each `BoardWidgetDefinition` declares `type`, `View`, optional `selfHeadered`, and optional `drawer: WidgetDrawerSpec` (`pillLabel`, `title`, `badge?`, `size: "full-right" | "two-row-right"`, `order`, `defaultOnDemand?`, plus optional pill styling/tooltip/indicator hooks and custom `DrawerComponent`).
   - Add optional `surface?: "grid" | "drawer"` to `WidgetConfig`. Any widget can be mounted in the top bar with `surface: drawer`; if its definition omits a custom `DrawerComponent`, `app.tsx` renders its standard `View` inside `GenericWidgetDrawer`.
   - `TopBar` renders drawer pills generically from `TopBarDrawerItem[]`, and `app.tsx` manages a single `activeDrawerId` state synced with `resolveDrawerWidgets(config)`. Built-in `defaultOnDemand` drawers (`numpad`, `snippets`, `superwhisper`) can be hidden cleanly via `enabled: false` in **Deck Config**.

4. **Configurable Grid Track Weights (`DeckConfig.grid`):**
   - Support optional `grid.rowWeights` and `grid.colWeights` arrays (validated finite numbers in `[0.1, 20]`, up to 24 tracks) rendered as `minmax(0, <w>fr)` tracks in `boardGridStyle`.
   - When `rowWeights` is omitted, the balanced 3-row Omarchy default (`0.78fr / 1.24fr / 0.98fr`) continues to apply automatically when `system-clock` and `media-audio` occupy rows 1 and 2 of a 3-row grid.

5. **Agent-First Native TypeScript/Preact Authoring Model:**
   - Optimize OmaSlate for **agent-authored native TypeScript/Preact widgets** via a documented 2-line registration seam (`src/bridge/widget-factories.ts` + `src/board/widget-registry.tsx`) and a dedicated recipe ([docs/agents/adding-a-widget.md](../agents/adding-a-widget.md)).
   - Do **not** build a YAML shell-polling DSL or dynamic runtime third-party plugin loader in core at this stage.

## Rationale: Why Native Agent-Authored Widgets Over YAML DSLs or Runtime Plugins

- **End-to-end type safety & ergonomics:** Native TypeScript/Preact widgets share compile-time state contracts (`src/shared/types.ts`), memoized rendering, and full access to Preact hooks, `<SplitFlapCard>` primitives, and both **Faces** (`airport` and `omarchy`) without fighting a lowest-common-denominator templating language.
- **Pragmatic testability ([ADR-0005](./0005-pragmatic-testing-strategy.md)):** Every provider accepts injected `RunCommand` and timers, keeping unit tests deterministic and the entire suite under 1 second.
- **Tighter security posture:** Embedding arbitrary polling commands and output parsers in user YAML or loading untrusted JS bundles at runtime expands the attack surface on a privileged local **Host** daemon. Native providers keep command execution explicit, bounded, redacted (`redactHomePath`), and gated by `ActionExecutor.guardLocked()`.
- **Low authoring cost with coding agents:** With the zero-scatter seam and `docs/agents/adding-a-widget.md`, a coding agent can author, test, and register a bespoke widget in minutes without touching server, config-loader, or shell-layout code.
- **Future optionality preserved:** Because the factory and registry seams are completely decoupled from core transport and layout, a declarative `command-card` widget or an external plugin loader can still be added later as an opt-in **Widget Type** or extension without re-architecting OmaSlate.

## Consequences

- **Positive:**
  - Adding a new built-in **Widget Type** (grid or drawer) touches only its own provider/view/test files, `src/shared/types.ts`, and 1 entry each in `widget-factories.ts` and `widget-registry.tsx`.
  - Users can run multiple instances of any widget type, move any widget into a top-bar drawer (`surface: drawer`), hide default drawers (`enabled: false`), and tune grid proportions (`rowWeights` / `colWeights`) purely in YAML.
  - Secret or host-only widget options stay on the **Host** via `sanitizeOptions`, and option errors surface in the existing non-blocking **Board** banner via `validateOptions`.
- **Negative:**
  - Adding a new **Widget Type** still requires a local rebuild (`bun run build`) and **Bridge** restart rather than hot-loading external scripts from `~/.config/omaslate/`, which is an intentional trade-off for simplicity, type safety, and security.
