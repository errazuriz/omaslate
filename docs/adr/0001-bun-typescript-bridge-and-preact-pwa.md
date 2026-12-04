# ADR-0001: Bun + TypeScript Bridge and Preact PWA

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

We need a local **Bridge** on the **Host** (Arch/Omarchy + Hyprland) that reads T3 Code's SQLite database (potentially multi-GB), watches files (`config.yaml`, Omarchy theme), runs Hyprland/PipeWire/MPRIS commands, and pushes live **Board State** to a tablet (landscape, e.g., iPadOS 17 / Safari 17) and phone over WebSocket.

We evaluated:
1. Forking `Mohsintl/omadeck` (Python, ~18k LOC, 9k-line monolith mixing voice/LLM/CA certs/phone UI).
2. Extending `jonocodes/deckd` (Python + React, no Hyprland backend, fixed static widget types).
3. Building a Go daemon + separate TS frontend (lowest idle RAM ~10–15 MB, but two toolchains and duplicated contracts).
4. Building a **Bun + TypeScript** **Bridge** with a **Preact** PWA frontend.

## Decision

Build **OmaSlate** (`omaslate`) from scratch using **Bun + TypeScript** for the **Bridge** and **Preact + TypeScript + CSS Grid** for the **Board** PWA.

## Consequences

- **Positive:** Single language and shared TypeScript types across **Bridge** and **Board**; native `Bun.serve()` (HTTP + WebSockets), `bun:sqlite` (`readonly: true` without shelling out to `sqlite3`/`jq`), `Bun.spawn()`, `fs.watch`, and `bun test` out of the box; fast iteration on tablet UX.
- **Negative:** Higher idle RAM (~40–70 MB) than a Go binary (~10–15 MB), which is negligible on the **Host**. If we later publish for Omarchy users without Bun, we can either ship `bun build --compile` binaries or port the small **Bridge** (~250–400 LOC) to Go while keeping the entire Preact frontend untouched.
