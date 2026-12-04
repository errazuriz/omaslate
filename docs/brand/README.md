# OmaSlate — Brand & Icon System

![OmaSlate Social Preview](social-preview.png)

> Visual identity and modular icon specification for **OmaSlate** (`omaslate`) — an always-on Linux/Omarchy companion **Board** and **Macropad** PWA for iPad & iPhone with pluggable **Faces** (`airport` + `omarchy`) and modular **Widgets**.

---

## 1. Brand Personality

OmaSlate lives beside a developer's primary Linux workstation (`Host`) on an always-on tablet (`Surface`). Its visual identity is built like a **precision desk instrument** rather than a generic web dashboard:

- **Tactile & Hardware-Grade:** Matte anodized charcoal chassis, subtle machined top-lip highlights, recessed instrument wells, and physical keycap depth.
- **Glanceable & Disciplined:** High-contrast Solari Ivory (`#F3F0E6`) foregrounds on deep Obsidian (`#0C0D10`), with a single purposeful **Departure Amber** (`#F5B935`) signal color reserved for active states, focal accents, and status beacons.
- **Modular & Face-Ready:** Built around a strict `64×64` geometric icon grammar so core built-in Widgets (`t3-live`, `system-clock`, `media-audio`, `macropad`) and custom Widgets (`pomodoro`, `infra-docker`, `weather`, `notes`) read as one cohesive hardware suite across both `airport` and `omarchy` Faces.

---

## 2. Primary App Mark

OmaSlate's official app mark lives in [`assets/icon.svg`](../../assets/icon.svg) (with raster exports [`apple-touch-icon.png`](../../assets/apple-touch-icon.png), [`icon-192.png`](../../assets/icon-192.png), and [`icon-512.png`](../../assets/icon-512.png)):

- **Metaphor:** Dieter Rams / Braun-inspired recessed hardware console bay with a top readout strip, 6 tactile keys, and a single warm amber status beacon.
- **Vector Hygiene:** Built on a `64×64` integer-aligned grid with zero `<text>` font dependencies and a `12.5%` (`8px–56px`) safe zone for crisp rendering from `16px` favicons and `24px` top bars up to `512px` PWA splash screens.

---

## 3. Unified Design Grammar

### Canvas, Grid & Radii
- **Master ViewBox:** `64 64` (aligned so downscaling to `32px`, `24px`, and `16px` stays sharp).
- **Outer Hardware Tile:** `64×64` with `rx="14"` (`21.875%` — matching Apple's continuous squircle silhouette) and a `1.5px` anodized bezel stroke (`#2D323E`) inset at `x="1" y="1" width="62" height="62" rx="13"`, topped by a subtle specular hairline (`#FFFFFF` at `10%` opacity).
- **Inner Recessed Wells:** `rx="9"` to `rx="9.5"`.
- **Internal Modules & Keycaps:** `rx="3"` to `rx="4"`.
- **Safe Area:** `8px–56px` for App Marks; `14px–50px` (`36×36` optical box) for Widget Icons. For iOS `apple-touch-icon` and Android `maskable` PNG exports, render the outer chassis full-bleed square (`rx="0"`) while keeping artwork inside the safe zone.

### Stroke Weights & SVG Rules
- **Widget Icons (`24px`–`64px`):** `2.4px`–`2.75px` primary strokes (`stroke-linecap="round"`, `stroke-linejoin="round"`), `1.75px`–`2.0px` secondary ticks/ribs.
- **Zero Font Dependencies:** All symbols are pure vector primitives (`<rect>`, `<circle>`, `<path>`, `<line>`).
- **Scoped `<defs>` IDs:** Prefix gradient/clip IDs (`w-<short-id>-*`) so multiple icons can be inlined on the same page without ID collisions.

### Color System & Cross-Face Adaptation

| Token | Hex | Role in Icons & Brand | `airport` Face Mapping | `omarchy` Face Mapping |
| :--- | :--- | :--- | :--- | :--- |
| **Obsidian** | `#0C0D10` | Recessed instrument wells, hinge channels, keycap shadows | `--bg` (`#0c0d10`) | Deep dark chassis anchor |
| **Anodized Slate** | `#20232C` → `#111318` | Vertical hardware tile chassis gradient | `--flap-bg-top` → `--bg` | Fixed dark hardware enclosure |
| **Bezel Hairline** | `#2D323E` | Outer chamfered enclosure border | `--border` / `--border-strong` | Crisp separation on dark & light themes |
| **Solari Ivory** | `#F3F0E6` | Primary glyph strokes & active foreground geometry | `--fg` (`#f3f0e6`) | High-contrast neutral primary glyph |
| **Instrument Steel** | `#6B7284` / `#8B909E` | Secondary structure, inactive tracks, dial ticks | `--muted` (`#8b909e`) | Low-emphasis hardware detail |
| **Departure Amber** | `#FFCF54` → `#E39F19` (`#F5B935`) | Single active focal accent per icon | `--accent` (`#f5b935`) | Standalone icons keep `#F5B935`; inline UI glyphs inherit `var(--accent)` from the Host's active Omarchy theme |

---

## 4. Modular Widget Icon Family

Standalone `64×64` widget icons live under [`docs/brand/widgets/`](widgets/) following the **2-tone dark hardware + single warm amber focal accent** rule:

| Widget ID | Tier | File | Visual Metaphor | Amber Focal Element |
| :--- | :--- | :--- | :--- | :--- |
| `t3-live` | Core | [`widgets/t3-live.svg`](widgets/t3-live.svg) | Live multi-thread agent queue & phase trunk | Urgent top thread beacon + active ring |
| `system-clock` | Core | [`widgets/system-clock.svg`](widgets/system-clock.svg) | Precision instrument dial + telemetry bar | Center pivot jewel + host load fill |
| `media-audio` | Core | [`widgets/media-audio.svg`](widgets/media-audio.svg) | Transport play triangle + 3-channel meter | Peak center acoustic level bar |
| `macropad` | Core | [`widgets/macropad.svg`](widgets/macropad.svg) | 2×2 sculpted tactile keycap matrix | Illuminated bottom-right active macro key |
| `pomodoro` | Ecosystem | [`widgets/pomodoro.svg`](widgets/pomodoro.svg) | Mechanical stopwatch crown + focus dial | 225° active countdown sweep arc |
| `infra-docker` | Ecosystem | [`widgets/infra-docker.svg`](widgets/infra-docker.svg) | Modular corrugated 2×2 container stack | Active/deploying amber container |
| `weather` | Ecosystem | [`widgets/weather.svg`](widgets/weather.svg) | Instrument cloud horizon + sun disc | Warm amber sun disc + radial ticks |
| `notes` | Ecosystem | [`widgets/notes.svg`](widgets/notes.svg) | Folded-corner slate memo card | Headline capture bar + live cursor |

### Adding New Widget Icons
1. Start from the shared `64×64` tile boilerplate (`rx="14"`, `#20232C` → `#111318` gradient, `#2D323E` `1.5px` bezel, top specular line).
2. Keep the glyph inside `14..50` with `2.5px`–`2.75px` rounded strokes.
3. Assign **one** clear focal element to Departure Amber (`#F5B935`) — never saturate the entire icon.
4. Prefix all SVG `<defs>` IDs with `w-<short-id>-*` and verify legibility at both `60px` and `24px`.

---

## 5. Previews

- Airport Face (`1024×665` iPad landscape): [`preview-airport.png`](preview-airport.png)
- Omarchy Face (`1024×665` iPad landscape): [`preview-omarchy.png`](preview-omarchy.png)
- GitHub Social Preview (`1280×640`): [`social-preview.png`](social-preview.png)
