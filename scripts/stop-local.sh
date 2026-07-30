#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="${BASE_DIR}/data/openclaw-live.pid"

if [[ ! -f "$PID_FILE" ]]; then
  echo "OpenClaw Live is not recorded as running."
  exit 0
fi

APP_PID="$(cat "$PID_FILE")"
if [[ "$APP_PID" =~ ^[0-9]+$ ]] && kill -0 "$APP_PID" 2>/dev/null; then
  kill "$APP_PID"
  echo "Stopped OpenClaw Live (PID ${APP_PID})."
else
  echo "The recorded process is no longer running."
fi
rm -f "$PID_FILE"
