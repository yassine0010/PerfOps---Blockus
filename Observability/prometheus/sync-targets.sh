#!/usr/bin/env bash
# Auto-syncs active or enabled blokus@<port>.service systemd units into
# Prometheus file_sd_configs (Observability/prometheus/targets/blokus-app.json).
set -euo pipefail

SCRIPT_PATH="${BASH_SOURCE[0]}"
if command -v readlink >/dev/null 2>&1; then
  RESOLVED_PATH="$(readlink -f "$SCRIPT_PATH" 2>/dev/null || true)"
  if [[ -n "$RESOLVED_PATH" ]]; then
    SCRIPT_PATH="$RESOLVED_PATH"
  fi
fi
SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_PATH")" && pwd -P)"

TARGETS_FILE="${TARGETS_FILE:-${SCRIPT_DIR}/targets/blokus-app.json}"
TARGET_HOST="${BLOKUS_TARGET_HOST:-127.0.0.1}"

if [[ ! -d "$(dirname "$TARGETS_FILE")" ]]; then
  mkdir -p "$(dirname "$TARGETS_FILE")"
fi

collect_ports() {
  if command -v systemctl >/dev/null 2>&1; then
    systemctl list-unit-files 'blokus@*.service' --state=enabled,enabled-runtime --no-legend --plain 2>/dev/null || true
    systemctl list-units 'blokus@*.service' --state=active,activating,reloading --no-legend --plain 2>/dev/null || true
  fi
  find /etc/systemd/system /run/systemd/system -maxdepth 2 -path '*.wants/blokus@*.service' 2>/dev/null || true
}

PORTS=()
while IFS= read -r port; do
  [[ -n "$port" ]] || continue
  if (( port >= 1 && port <= 65535 )); then
    PORTS+=("$port")
  fi
done < <(
  collect_ports \
    | sed -n 's/.*blokus@\([0-9][0-9]*\)\.service.*/\1/p' \
    | sort -n -u
)

TMP_FILE="$(mktemp "${TARGETS_FILE}.XXXXXX")"
cleanup() {
  rm -f "$TMP_FILE"
}
trap cleanup EXIT

if (( ${#PORTS[@]} == 0 )); then
  printf '[]\n' > "$TMP_FILE"
else
  {
    printf '[\n  {\n    "targets": [\n'
    for i in "${!PORTS[@]}"; do
      comma=","
      if (( i == ${#PORTS[@]} - 1 )); then
        comma=""
      fi
      printf '      "%s:%s"%s\n' "$TARGET_HOST" "${PORTS[$i]}" "$comma"
    done
    printf '    ]\n  }\n]\n'
  } > "$TMP_FILE"
fi

chmod 0644 "$TMP_FILE"

if [[ -f "$TARGETS_FILE" ]] && cmp -s "$TMP_FILE" "$TARGETS_FILE"; then
  exit 0
fi

mv -f "$TMP_FILE" "$TARGETS_FILE"
