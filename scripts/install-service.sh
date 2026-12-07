#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUN_BIN="${BUN_BIN:-$(command -v bun || true)}"
if [[ -z "${BUN_BIN}" ]]; then
  if [[ -x "${HOME}/.local/share/mise/shims/bun" ]]; then
    BUN_BIN="${HOME}/.local/share/mise/shims/bun"
  else
    echo "[omaslate] Error: bun binary not found in PATH" >&2
    exit 1
  fi
fi

UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
UNIT_PATH="${UNIT_DIR}/omaslate.service"
BIN_DIR="${HOME}/.local/bin"
BIN_PATH="${BIN_DIR}/omaslate-snippets"
CANVAS_BIN_PATH="${BIN_DIR}/omaslate-canvas"
PORT="${OMASLATE_PORT:-8765}"

echo "[omaslate] 1/5 Building Board PWA..."
cd "${ROOT_DIR}"
"${BUN_BIN}" run build

echo "[omaslate] 2/5 Installing CLI wrappers at ${BIN_PATH} and ${CANVAS_BIN_PATH}..."
mkdir -p "${BIN_DIR}"
cat > "${BIN_PATH}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec "${BUN_BIN}" run "${ROOT_DIR}/scripts/omaslate-snippets.ts" "\$@"
EOF
chmod +x "${BIN_PATH}"

cat > "${CANVAS_BIN_PATH}" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec "${BUN_BIN}" run "${ROOT_DIR}/scripts/omaslate-canvas.ts" "\$@"
EOF
chmod +x "${CANVAS_BIN_PATH}"

escape_sed_replacement() {
  printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'
}

echo "[omaslate] 3/5 Installing systemd --user unit at ${UNIT_PATH}..."
mkdir -p "${UNIT_DIR}"
ESCAPED_ROOT_DIR="$(escape_sed_replacement "${ROOT_DIR}")"
ESCAPED_BUN_BIN="$(escape_sed_replacement "${BUN_BIN}")"
ESCAPED_PORT="$(escape_sed_replacement "${PORT}")"
sed \
  -e "s|__OMASLATE_DIR__|${ESCAPED_ROOT_DIR}|g" \
  -e "s|__BUN_BIN__|${ESCAPED_BUN_BIN}|g" \
  -e "s|__OMASLATE_PORT__|${ESCAPED_PORT}|g" \
  "${ROOT_DIR}/deploy/omaslate.service" > "${UNIT_PATH}"

# Sync active Hyprland/Wayland session vars into systemd --user if present
IMPORT_VARS=()
for var in WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE XDG_CURRENT_DESKTOP DISPLAY; do
  if [[ -n "${!var:-}" ]]; then
    IMPORT_VARS+=("${var}")
  fi
done
if [[ ${#IMPORT_VARS[@]} -gt 0 ]]; then
  systemctl --user import-environment "${IMPORT_VARS[@]}" || true
fi

systemctl --user daemon-reload
systemctl --user enable omaslate.service
systemctl --user restart omaslate.service

echo "[omaslate] 4/5 Waiting for Bridge health on http://127.0.0.1:${PORT}/health..."
for _ in $(seq 1 25); do
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/health"
echo ""

if command -v tailscale >/dev/null 2>&1; then
  echo "[omaslate] 5/5 Configuring tailscale serve HTTPS :${PORT} -> http://127.0.0.1:${PORT}..."
  tailscale serve --bg --https="${PORT}" "http://127.0.0.1:${PORT}"
  tailscale serve status
else
  echo "[omaslate] 5/5 Skipping tailscale serve (tailscale CLI not found)"
fi

echo "[omaslate] Hyprland binding for Prompt Snippets (add to ~/.config/hypr/bindings.conf):"
echo "  bindd = SUPER, semicolon, OmaSlate Prompt Snippets, exec, omaslate-snippets"
echo "[omaslate] Done! Check logs with: journalctl --user -u omaslate -f"
