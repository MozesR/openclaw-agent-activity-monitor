#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${BASE_DIR}/.env"
BACKGROUND=false
[[ "${1:-}" == "--background" ]] && BACKGROUND=true

if [[ ! -f "$ENV_FILE" ]]; then
  echo "No .env configuration found. Run ./install.sh first." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

mkdir -p "${BASE_DIR}/data"
PID_FILE="${BASE_DIR}/data/openclaw-live.pid"
LOG_FILE="${BASE_DIR}/data/openclaw-live.log"

if [[ -f "$PID_FILE" ]]; then
  EXISTING_PID="$(cat "$PID_FILE")"
  if [[ "$EXISTING_PID" =~ ^[0-9]+$ ]] && kill -0 "$EXISTING_PID" 2>/dev/null; then
    echo "OpenClaw Live is already running (PID ${EXISTING_PID})."
    exit 0
  fi
  rm -f "$PID_FILE"
fi

if $BACKGROUND; then
  nohup node "${BASE_DIR}/openclaw-live.mjs" >>"$LOG_FILE" 2>&1 &
  APP_PID=$!
  echo "$APP_PID" > "$PID_FILE"
  sleep 1
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "OpenClaw Live did not start. See ${LOG_FILE}" >&2
    exit 1
  fi
  echo "OpenClaw Live started in the background (PID ${APP_PID})."
  echo "Log: ${LOG_FILE}"
else
  exec node "${BASE_DIR}/openclaw-live.mjs"
fi
