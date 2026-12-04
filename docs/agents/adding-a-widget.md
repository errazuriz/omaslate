# Adding a Widget

Agent-executable guide for adding a new **Widget Type** to **OmaSlate**. Follow the domain vocabulary in [GLOSSARY.md](../../GLOSSARY.md) and the modular seam in [ADR-0006](../adr/0006-modular-widget-architecture.md).

## 1. Zero-Scatter Touch Map

Adding a new **Widget Type** `<slug>` (lowercase kebab-case, matching `/^[a-z0-9][a-z0-9-]*$/`) requires **only**:

| Action | File | Purpose |
| --- | --- | --- |
| **Create** | `src/bridge/widgets/<slug>.ts` | **Widget Provider** implementation + optional `validateOptions` / `sanitizeOptions` helpers |
| **Create** | `src/board/widgets/<slug>.tsx` | `memo`-ized Preact `View` component (works in grid cards and generic drawers) |
| **Create** | `tests/<slug>.test.ts` | Fast, deterministic unit tests per [ADR-0005](../adr/0005-pragmatic-testing-strategy.md) |
| **Edit** | `src/shared/types.ts` | Export the widget's `<Slug>State` interface |
| **Edit (1 entry)** | `src/bridge/widget-factories.ts` | Add 1 `WidgetProviderFactory` entry inside `createBuiltInWidgetFactories(ctx)` |
| **Edit (1 entry)** | `src/board/widget-registry.tsx` | Add 1 `BoardWidgetDefinition` entry inside `WIDGET_DEFINITIONS` |

*(Optional)* Add widget-specific styles in `src/board/styles.css` and face-specific overrides in `src/board/faces/airport.css` / `src/board/faces/omarchy.css` only when standard card/button classes are not enough.

> **Do NOT edit** `src/bridge/server.ts`, `src/bridge/deck-config.ts`, `src/bridge/index.ts`, `src/board/top-bar.tsx`, or `src/board/app.tsx`.
> - `src/bridge/index.ts` automatically collects `validateOptions` from `createBuiltInWidgetFactories` via `collectWidgetOptionValidators(factories)` and wires them into `DeckConfigModule` and `BridgeServer`.
> - `src/bridge/server.ts` automatically runs `factory.sanitizeOptions` inside `sanitizeConfigForBoard`, instantiates multiple instances via `resolveWidgetType`, and manages `setActive(active)` idle suspension.
> - `src/board/app.tsx` and `src/board/top-bar.tsx` dynamically render grid cards, compact tabs, top-bar drawer pills, and `GenericWidgetDrawer` straight from `WIDGET_DEFINITIONS`.

---

## 2. Shared State Contract (`src/shared/types.ts`)

Add a JSON-serializable state interface to `src/shared/types.ts`:

```ts
export interface ExampleWidgetState {
  available: boolean;
  label: string;
  count: number;
  error?: string | null;
}
```

Keep state payloads compact and serializable (plain objects, primitives, arrays — no `Date` instances, `Map`, or functions).

---

## 3. Minimal Bridge Provider & Factory Registration

### Provider (`src/bridge/widgets/<slug>.ts`)

Every **Widget Provider** must:
1. Accept a custom `id: WidgetId` (`instanceId`) so multiple instances of the same **Widget Type** can run side by side.
2. Implement `setActive(active: boolean)` to suspend background timers/probes when no **Surface** is connected (`active === false`), and resume + refresh immediately on `setActive(true)`.
3. Call `await this.actionExecutor.guardLocked()` before executing any mutating desktop command in `execute()`.
4. Redact host home paths on all client-visible errors/paths using `redactHomePath` from `../path-redact.ts`.
5. Use bounded command timeouts and truncated error output (`ctx.runCommand` defaults to a 10 s timeout via `createBunCommandRunner`; truncate `stderr`/`stdout` before placing it in state).
6. Degrade gracefully (`available: false`, never throwing out of `start()` or poll loops) when an optional OS binary, socket, or file is missing on the **Host**.

```ts
import type {
  ActionResult,
  ExampleWidgetState,
  WidgetConfig,
  WidgetId,
  WidgetOptionValidator,
  WidgetProvider,
} from "../../shared/types.ts";
import type { ActionExecutor, RunCommand } from "../action-executor.ts";
import { redactHomePath } from "../path-redact.ts";

const MAX_ERROR_LEN = 200;

export interface ExampleProviderOptions {
  id?: WidgetId;
  runCommand: RunCommand;
  actionExecutor: Pick<ActionExecutor, "guardLocked">;
  homeDir?: string;
  setIntervalFn?: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

export const validateExampleOptions: WidgetOptionValidator = (
  options,
  path,
): string[] => {
  const errors: string[] = [];
  if (
    options.intervalMs !== undefined &&
    (typeof options.intervalMs !== "number" ||
      !Number.isFinite(options.intervalMs) ||
      options.intervalMs < 1000)
  ) {
    errors.push(`${path}.intervalMs must be a number >= 1000`);
  }
  return errors;
};

/** Optional: strip secret/host-only fields before DeckConfig is pushed to Boards. */
export function sanitizeExampleOptions(
  options: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!options) return undefined;
  const { apiToken: _secret, ...safe } = options;
  return Object.keys(safe).length > 0 ? safe : undefined;
}

export class ExampleProvider implements WidgetProvider<ExampleWidgetState> {
  public readonly id: WidgetId;
  private readonly runCommand: RunCommand;
  private readonly actionExecutor: Pick<ActionExecutor, "guardLocked">;
  private readonly homeDir: string | undefined;
  private readonly setIntervalFn: NonNullable<
    ExampleProviderOptions["setIntervalFn"]
  >;
  private readonly clearIntervalFn: NonNullable<
    ExampleProviderOptions["clearIntervalFn"]
  >;

  private timer: ReturnType<typeof setInterval> | null = null;
  private emitFn: ((state: ExampleWidgetState) => void) | null = null;
  private started = false;
  private active = true;
  private intervalMs = 5000;
  private state: ExampleWidgetState = {
    available: false,
    label: "Idle",
    count: 0,
    error: null,
  };

  constructor(options: ExampleProviderOptions) {
    this.id = options.id ?? "example";
    this.runCommand = options.runCommand;
    this.actionExecutor = options.actionExecutor;
    this.homeDir = options.homeDir;
    this.setIntervalFn =
      options.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((id) => clearInterval(id));
  }

  public start(
    emit: (state: ExampleWidgetState) => void,
    config: WidgetConfig,
  ): void {
    this.stop();
    this.emitFn = emit;
    this.started = true;
    this.active = true;
    const rawInterval = config.options?.intervalMs;
    this.intervalMs =
      typeof rawInterval === "number" && Number.isFinite(rawInterval)
        ? Math.max(1000, Math.min(60_000, Math.round(rawInterval)))
        : 5000;

    void this.poll();
    this.timer = this.setIntervalFn(() => void this.poll(), this.intervalMs);
  }

  public stop(): void {
    this.started = false;
    this.active = false;
    if (this.timer) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
    this.emitFn = null;
  }

  public setActive(active: boolean): void {
    if (!this.started || this.active === active) return;
    this.active = active;
    if (!active) {
      if (this.timer) {
        this.clearIntervalFn(this.timer);
        this.timer = null;
      }
      return;
    }
    void this.poll();
    this.timer = this.setIntervalFn(() => void this.poll(), this.intervalMs);
  }

  public snapshot(): ExampleWidgetState {
    return { ...this.state };
  }

  public async execute(action: string): Promise<ActionResult> {
    if (action !== "trigger") {
      return {
        ok: false,
        code: "invalid_action",
        message: `${this.id} does not support action "${action}"`,
      };
    }

    const locked = await this.actionExecutor.guardLocked();
    if (locked) return locked;

    const res = await this.runCommand(["my-cli", "trigger"]);
    if (res.exitCode !== 0) {
      const detail = (res.stderr.trim() || res.stdout.trim()).slice(
        0,
        MAX_ERROR_LEN,
      );
      return {
        ok: false,
        code: "error",
        message: redactHomePath(
          detail || `Command failed (exit ${res.exitCode})`,
          this.homeDir,
        ),
      };
    }

    await this.poll();
    return { ok: true, code: "ok" };
  }

  private async poll(): Promise<void> {
    try {
      const res = await this.runCommand(["my-cli", "status"]);
      if (res.exitCode !== 0) {
        // Missing dependency (e.g. exit 127) degrades cleanly without throwing.
        this.updateState({
          available: false,
          label: "Unavailable",
          count: 0,
          error:
            res.exitCode === 127
              ? null
              : redactHomePath(
                  res.stderr.trim().slice(0, MAX_ERROR_LEN),
                  this.homeDir,
                ),
        });
        return;
      }
      this.updateState({
        available: true,
        label: res.stdout.trim().slice(0, 64) || "Ready",
        count: this.state.count + 1,
        error: null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.updateState({
        available: false,
        label: "Unavailable",
        count: 0,
        error: redactHomePath(msg.slice(0, MAX_ERROR_LEN), this.homeDir),
      });
    }
  }

  private updateState(next: ExampleWidgetState): void {
    if (
      this.state.available === next.available &&
      this.state.label === next.label &&
      this.state.count === next.count &&
      this.state.error === next.error
    ) {
      return;
    }
    this.state = next;
    this.emitFn?.(this.snapshot());
  }
}

export function createExampleProvider(
  options: ExampleProviderOptions,
): ExampleProvider {
  return new ExampleProvider(options);
}
```

### Register 1 Factory Entry (`src/bridge/widget-factories.ts`)

Add one object to the array returned by `createBuiltInWidgetFactories(ctx)`:

```ts
{
  type: "example",
  // Set `onDemand: true` only for built-in top-bar drawers that should run even
  // when omitted from DeckConfig.widgets (can still be hidden via `enabled: false`).
  // onDemand: true,
  validateOptions: validateExampleOptions,
  sanitizeOptions: sanitizeExampleOptions,
  create: (instanceId) =>
    createExampleProvider({
      id: instanceId,
      runCommand: ctx.runCommand,
      actionExecutor: ctx.actionExecutor,
    }),
},
```

`BridgeContext` (`ctx`) provides `deckConfig`, `snippetsConfig`, `runCommand`, `actionExecutor`, `pasteEngine`, and optional `startMprisWatcher`.

---

## 4. Minimal Board View & Registry Entry

### View Component (`src/board/widgets/<slug>.tsx`)

Wrap the exported component in `memo()` from `preact/compat`. `App` stabilizes `sendAction` per `widgetId`, so memoized widgets skip re-renders when unrelated widgets emit updates.

```tsx
import { memo } from "preact/compat";
import type { ExampleWidgetState } from "../../shared/types.ts";
import { SplitFlapCard } from "../split-flap.tsx";
import type { WidgetViewProps } from "../widget-registry.tsx";

export const ExampleWidget = memo(function ExampleWidget({
  state,
  locked,
  sendAction,
}: WidgetViewProps<ExampleWidgetState>) {
  const available = Boolean(state?.available);
  const label = state?.label ?? "—";

  return (
    <div class="widget-example">
      {/* SplitFlapCard renders as a split-flap cell in the `airport` Face and clean badge in `omarchy`. */}
      <SplitFlapCard
        className="example-status"
        value={label.toUpperCase()}
        toneClass={available ? "flap-tone-amber-dark" : undefined}
      />

      <button
        type="button"
        class="example-action-btn"
        disabled={locked || !available}
        onClick={() => sendAction("trigger")}
      >
        Trigger
      </button>
    </div>
  );
});
```

### Register 1 Board Definition (`src/board/widget-registry.tsx`)

Add one entry to `WIDGET_DEFINITIONS`:

```ts
example: {
  type: "example",
  View: ExampleWidget,
  // Set `selfHeadered: true` if your View renders its own `.widget-card-header`.
  // selfHeadered: true,
  // Optional: supply `drawer` to customize top-bar pill label, size, or live LED.
  // Even WITHOUT `drawer`, any widget can be mounted in the top bar via
  // `surface: drawer` in Deck Config — `GenericWidgetDrawer` renders `View` automatically.
  // drawer: {
  //   pillLabel: "EX",
  //   title: "Example",
  //   badge: "EX",
  //   size: "full-right", // "full-right" | "two-row-right"
  //   order: 40,
  //   defaultOnDemand: false,
  // },
},
```

### Styling, Faces & Touch Discipline

- **`omarchy` Face (live theme):** Style backgrounds, text, borders, and highlights using `:root` CSS custom properties — `--bg`, `--surface`, `--fg`, `--muted`, `--accent`, `--border` (plus `--danger`, `--success`, `--radius`). Never hardcode light/dark text colors that break light Omarchy themes.
- **`airport` Face (split-flap):** Scope aviation/flap overrides under `[data-face="airport"]` in `src/board/faces/airport.css`, and reuse `<SplitFlapCard>` / `<SplitFlapDigit>` from `src/board/split-flap.tsx` for changing badges or counters.
- **GPU-only animations:** Animate only `transform` and `opacity` (never animate `width`, `height`, `top`, `left`, or continuously mutated `box-shadow`).
- **Touch targets:** Keep every interactive control at least `44px × 44px` (`min-height: 44px; min-width: 44px`) for reliable iPad touch use.
- **`1024×665` zero-overflow discipline:** The primary iPad landscape standalone viewport is `1024×665` with `html, body { overflow: hidden }`. Give flex/grid containers `min-height: 0; min-width: 0`, keep layouts cleanly bounded inside the card, and avoid clipped buttons or unintended scrollbars.

---

## 5. TDD & Verification Checklist ([ADR-0005](../adr/0005-pragmatic-testing-strategy.md))

Write focused unit tests in `tests/<slug>.test.ts` covering real logic and failure seams:

- [ ] **Inject dependencies:** Pass fake `runCommand: RunCommand`, `actionExecutor: { guardLocked }`, `now`, and `setIntervalFn`/`clearIntervalFn`. Never use real `sleep`s or `fs.watch` timings.
- [ ] **Zero `$HOME` I/O:** Never read or write the user's real `$HOME`. If a test needs temporary files, create an isolated `mkdtempSync(join(tmpdir(), "omaslate-<slug>-test-"))` directory and clean it up in `afterEach`.
- [ ] **Fast runtime:** Keep the full `bun test` suite **under 1 second**.
- [ ] **Core behaviors verified:**
  - State derivation / output parsing and change-detection deduplication.
  - `validateOptions` accepts valid options and rejects invalid ones; `sanitizeOptions` strips secrets before client broadcast.
  - Multi-instance support (`create("a")` vs `create("b")` produce independent instances with distinct `.id`s).
  - `setActive(false)` clears polling timers; `setActive(true)` restarts polling and refreshes state.
  - `execute()` refuses actions when `guardLocked()` returns a locked `ActionResult`, and rejects unknown actions with `code: "invalid_action"`.
  - Missing OS dependency (e.g. exit code `127`) degrades cleanly to `available: false` without throwing.
  - Error messages redact host home paths via `redactHomePath`.
- [ ] **Full verification gate passes with 0 errors:**

```bash
bun test && bun run typecheck && bun run build
```
