#!/usr/bin/env bash
# Tailscale dev wrapper.
#
#   bash scripts/with-tailscale.sh --serve --port 3100 -- node scripts/dev.mjs
#   bash scripts/with-tailscale.sh --tail  --port 3000 -- pnpm exec next dev
#   bash scripts/with-tailscale.sh --port 3000 -- pnpm exec next dev
#
# --serve   tailscale serve --bg <port>  -> https://<machine>.<tailnet>.ts.net
# --tail    print tailnet URLs and bind Next to 0.0.0.0 (plain http)
# --keychain <service>  keychain-env pull <service> before running (macOS)
#
# The Tailnet is only reachable for tailnet members; no public hostname is
# created. `tailscale serve` needs HTTPS enabled for the tailnet.
set -euo pipefail

SERVE=0
TAIL=0
PORT="${PORT:-3000}"
KEYCHAIN=""
COMMAND=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --serve) SERVE=1; shift ;;
    --tail|--tailscale|--ts|-t) TAIL=1; shift ;;
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --keychain) KEYCHAIN="${2:?--keychain needs a value}"; shift 2 ;;
    --) shift; COMMAND=("$@"); break ;;
    *) COMMAND=("$@"); break ;;
  esac
done

if [[ ${#COMMAND[@]} -eq 0 ]]; then
  COMMAND=(pnpm exec next dev)
fi

if [[ "${TAILSCALE:-}" == "1" || "${TAILSCALE:-}" == "true" ]]; then TAIL=1; fi
if [[ "${npm_config_tail:-}" == "true" || "${npm_config_tailscale:-}" == "true" ]]; then TAIL=1; fi

TAIL_IP=""
TAIL_HOST=""
if command -v tailscale >/dev/null 2>&1; then
  TAIL_IP="$(tailscale ip -4 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
  if command -v python3 >/dev/null 2>&1; then
    TAIL_HOST="$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("Self", {}).get("DNSName", "").rstrip("."))
except Exception:
    pass' 2>/dev/null || true)"
  fi
fi

if [[ -n "$KEYCHAIN" ]] && command -v keychain-env >/dev/null 2>&1; then
  if keychain-env pull "$KEYCHAIN" >/dev/null 2>&1; then
    echo "🔑 Loaded secrets from macOS Keychain ($KEYCHAIN)"
  else
    echo "⚠️  keychain-env pull failed for $KEYCHAIN; continuing with the existing environment"
  fi
fi

export PORT

SERVED=0
if [[ $SERVE -eq 1 ]]; then
  if ! command -v tailscale >/dev/null 2>&1; then
    echo "⚠️  --serve requested but tailscale is not installed; continuing on localhost"
  else
    PREV="$(tailscale serve status 2>/dev/null | grep -c '|--' || true)"
    if tailscale serve --bg "$PORT" >/dev/null 2>&1; then
      SERVED=1
      echo "🔒 Tailnet HTTPS: https://${TAIL_HOST:-<machine>.<tailnet>.ts.net}/"
      if [[ "${PREV:-0}" -eq 0 ]]; then
        trap 'tailscale serve reset >/dev/null 2>&1 || true' EXIT
      fi
      trap 'exit 130' INT
      trap 'exit 143' TERM
    else
      echo "⚠️  tailscale serve failed (HTTPS may be disabled for this tailnet); falling back to --tail"
      TAIL=1
    fi
  fi
fi

if [[ $SERVED -eq 0 && $TAIL -eq 1 ]]; then
  if [[ -n "$TAIL_IP" ]]; then echo "🔗 Tailscale IP: $TAIL_IP"; fi
  if [[ -n "$TAIL_HOST" ]]; then echo "🔗 MagicDNS:     $TAIL_HOST"; fi
  if [[ -z "$TAIL_IP" && -z "$TAIL_HOST" ]]; then
    echo "⚠️  Tailscale not detected; run 'tailscale status' to check."
  fi
  if [[ -n "$TAIL_IP" ]]; then echo "🚀 Tailnet URL:  http://$TAIL_IP:$PORT"; fi
  if [[ -n "$TAIL_HOST" ]]; then echo "🚀 MagicDNS URL: http://$TAIL_HOST:$PORT"; fi
  # Next.js only: bind to all interfaces so tailnet peers can reach it.
  if [[ " ${COMMAND[*]} " == *"next"* && " ${COMMAND[*]} " != *" -H "* && " ${COMMAND[*]} " != *" --hostname "* ]]; then
    COMMAND+=(-H 0.0.0.0)
  fi
fi

"${COMMAND[@]}"
