# ADR-0002: Tailscale Serve on Dedicated HTTPS Port Without App-Level Auth

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Safari on iPadOS requires a secure context (`https://`) for full PWA behavior and `WakeLock` (note: Apple fixed Screen Wake Lock in Home Screen standalone PWAs in iPadOS 18.4; on iPadOS 17, Home Screen PWAs should use **Auto-Lock → Never**). Self-signed LAN certificates (as used by `omadeck`) require manual CA profile installation and trust configuration on every iOS device. Meanwhile, the **Host** and tablet (landscape) are already connected over a private Tailnet, and `https://your-host.tailnet.ts.net/` (port `443`) may already be occupied by other services.

## Decision

Bind the **Bridge** strictly to `127.0.0.1:8765` and expose it exclusively to the Tailnet via `tailscale serve` on a dedicated HTTPS port (`https://your-host.tailnet.ts.net:8765` → `http://127.0.0.1:8765`). Do not implement custom login, pairing tokens, or PIN authentication in the MVP.

## Consequences

- **Positive:** Valid automatic HTTPS certificate trusted by Safari with zero manual CA setup; root `/` PWA scope (clean manifest, icons, and WebSocket URLs); `WakeLock` supported in Safari tabs and in Home Screen PWAs on iPadOS 18.4+; no firewall (`ufw`) ports opened on LAN; security boundary delegated to Tailscale (recommended: restrict `:8765` to personal devices via Tailscale ACLs).
- **Negative:** Accessible only from devices on the user's Tailnet (not arbitrary LAN guests). If LAN-only sharing is ever needed later, auth can be added as a separate **Module** at the HTTP/WS **Seam**.
