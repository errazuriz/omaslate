# ADR-0005: Pragmatic 80/20 Testing Strategy

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Testing every thin OS-glue module with artificial adapters, file-watcher timings (`fs.watch`), or jsdom/CSS snapshots adds boilerplate and flakiness without proportional confidence. Conversely, skipping tests on complex derivation logic or failure-safety seams risks silent regressions on a live desk tool.

## Decision

Keep the automated `bun test` suite small, fast (< 1 s), deterministic, and concentrated on the three seams with real logic or failure risk:

1. **`t3-live` Widget Provider (real in-memory `bun:sqlite`):** verify all 8 **Phase** derivations, urgency ordering, visibility expiration windows (`done`, `failed`), change detection, and `focus`/`resume` dispatch (using a single injectable `runCommand` function).
2. **Deck Config & Action Executor:** verify YAML validation, auto-seeding, last-valid retention + error reporting via direct `reload()` calls (without flaky `fs.watch` timing tests), plus `macro` step ordering/`continueOnError` and `hyprlock` lock-guard refusal via a simple injectable `runCommand` function.
3. **State Hub & Server (real `Bun.serve` on `:0` + real WebSocket client):** a concise 2–3 case contract smoke test covering initial **Board State** snapshot, live widget broadcast, and action acknowledgment.

Additionally, include minimal 2-case pure parser tests for tricky external text formats (`colors.toml` 16-color palette + dark fallback; `wpctl get-volume` output including `[MUTED]`).

Explicitly **do not** build automated tests or artificial adapters for:
- Thin OS-glue readers (`Hyprland` IPC `socket2`, `/proc/stat` + `/proc/meminfo` in `system-clock`, `fs.watch` kernel events).
- Preact DOM/jsdom/CSS snapshots, **Face** visuals (`airport`/`omarchy`), touch ergonomics, `WakeLock`, or `systemd` integration — verified directly on the **Host**, tablet (landscape), and iPhone during `HITL` slices.

## Consequences

- **Positive:** Fast, zero-flake test loop for TDD; minimal adapter boilerplate; high signal on the exact parts most likely to break silently.
- **Negative:** OS-glue regressions (e.g., Hyprland IPC format changes) are caught during live verification on the **Host** rather than offline tests, which is acceptable for a single-host Linux workstation tool.
