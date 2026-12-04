# ADR-0003: Read-Only T3 SQLite Feed Without Own Database

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

One of the first **Widgets** we want on the **Board** is `t3-live`, showing active, waiting, failed, usage-limited, and recently completed **Threads** on the **Host** (inspired by `omarchy-t3-live`). On the **Host**, `~/.t3/userdata/statev2.sqlite` can grow to multiple gigabytes and is actively written by T3 Code.

## Decision

- Maintain **no database of our own** in **OmaSlate**. Configuration lives in a declarative YAML **Deck Config**, and all desktop/widget state is ephemeral in memory.
- Inside the `t3-live` **Widget Provider**, read `~/.t3/userdata/statev2.sqlite` strictly in **read-only mode** (`readonly: true`) using indexed queries mirroring `omarchy-t3-live`'s derivation logic (never full-table scans, never writes).
- Follow the *"glance and choose where to go"* philosophy: `t3-live` displays live **Phase** state, focuses/opens a **Thread** on the **Host**, and triggers **Resume** via the local `t3` CLI only for context-free recovery (`failed` / reset `limited`). Answering questions or approving permissions happens in T3 Code itself.

## Consequences

- **Positive:** Zero risk of corrupting T3 Code's state; zero schema migrations or DB maintenance for **OmaSlate**; Git-friendly declarative **Deck Config**.
- **Negative:** Coupled to T3 Code's `statev2.sqlite` projection tables; mitigated by isolating all SQL and phase derivation inside the optional `t3-live` **Widget Provider** behind the standard **Widget** **Seam**.
