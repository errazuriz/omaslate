# ADR-0004: Pluggable Widget Seam Architecture

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

While **T3 Code Live** (`t3-live`) is the first real-world integration we want on the iPad, **OmaSlate** is intended as a general-purpose, dustyPad-inspired companion **Board** for Omarchy / Hyprland — not a T3-Code-only app. Hardcoding T3 Code into the global **Board State**, layout, and core **Action** dispatcher would couple the entire product to one tool and force refactors whenever new widgets (e.g. Pomodoro, Docker, GitHub PRs, weather, notes) are added or when a user does not use T3 Code.

## Decision

Design the **Bridge** and **Board** around a uniform **Widget** **Seam**:

- On the **Bridge**, every live panel or control surface (`t3-live`, `media-audio`, `macropad`, `system-clock`, and any future widget) implements a single **Widget Provider** **Interface** (`id`, `start(emit)`, `stop()`, `snapshot()`, `execute(action)`).
- **Board State** stores widget payloads in a generic map keyed by widget ID rather than hardcoding tool-specific fields at the root.
- **Deck Config** declaratively defines which **Widgets** are active and how they are arranged on the **Board** grid (and compact tabs on iPhone).
- `t3-live` ships as the first bundled **Widget**, fully optional and removable via **Deck Config**.

## Consequences

- **Positive:** Adding new widgets requires zero changes to the WebSocket hub, server, or layout engine; users who do not use T3 Code get a clean general-purpose Omarchy deck; opens a natural path to multi-page boards later.
- **Negative:** Slightly more indirection in the **Board** layout renderer (rendering from a widget registry + config grid instead of a fixed JSX layout), which is minimal and pays off immediately with the 4 MVP widgets.
