#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${BASE_DIR}/.env"
PROFILE="${INSTALL_PROFILE:-}"
START_INSTALL=true
NON_INTERACTIVE=false
FORCE=false
ACCEPT_NETWORK_RISK=false

usage() {
  cat <<'EOF'
OpenClaw Live Observability guided installer

Usage:
  ./install.sh [options]

Profiles:
  local               OpenClaw and observability both run on this computer
  docker-openclaw     OpenClaw is in Docker; observability runs on the host
  docker-standalone   Observability in Docker; OpenClaw runs on the host
  docker-sidecar      OpenClaw and observability share one Compose stack
  central             Network receiver for multiple OpenClaw instances

Options:
  --profile NAME          Select a profile without the menu
  --no-start              Configure only; do not launch services
  --non-interactive       Use INSTALL_* environment variables and defaults
  --force                 Replace an existing .env file (a backup is retained)
  --accept-network-risk   Required for non-interactive central mode
  -h, --help              Show this help

Automation preferences:
  INSTALL_INSTANCE_ID, INSTALL_INSTANCE_NAME, INSTALL_ENVIRONMENT
  INSTALL_UI_PORT, INSTALL_OTLP_PORT, INSTALL_PAYLOAD_VISIBILITY
  INSTALL_TRANSCRIPT_PATHS, INSTALL_OPENCLAW_DATA_DIR
  INSTALL_OPENCLAW_IMAGE, INSTALL_ALLOWED_ORIGINS
EOF
}

while (($#)); do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --no-start) START_INSTALL=false; shift ;;
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    --force) FORCE=true; shift ;;
    --accept-network-risk) ACCEPT_NETWORK_RISK=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

ask() {
  local prompt="$1" default="$2" value
  if $NON_INTERACTIVE; then
    REPLY="$default"
    return
  fi
  read -r -p "${prompt} [${default}]: " value
  REPLY="${value:-$default}"
}

confirm() {
  local prompt="$1" default="${2:-no}" value
  if $NON_INTERACTIVE; then
    [[ "$default" == "yes" ]]
    return
  fi
  read -r -p "${prompt} [${default}]: " value
  value="${value:-$default}"
  [[ "$value" =~ ^[Yy]([Ee][Ss])?$ ]]
}

choose_profile() {
  if [[ -n "$PROFILE" ]]; then return; fi
  if $NON_INTERACTIVE; then
    echo "--profile is required with --non-interactive" >&2
    exit 2
  fi
  echo
  echo "How will OpenClaw Live Observability be used?"
  echo "  1) Local computer — OpenClaw and dashboard run on this machine"
  echo "  2) Docker OpenClaw — dashboard runs directly on this machine"
  echo "  3) Docker dashboard — OpenClaw runs directly on this machine"
  echo "  4) Docker sidecar — OpenClaw and dashboard run together in Compose"
  echo "  5) Central receiver — several OpenClaw instances send telemetry here"
  echo
  read -r -p "Choose 1-5 [1]: " choice
  case "${choice:-1}" in
    1) PROFILE=local ;;
    2) PROFILE=docker-openclaw ;;
    3) PROFILE=docker-standalone ;;
    4) PROFILE=docker-sidecar ;;
    5) PROFILE=central ;;
    *) echo "Invalid selection." >&2; exit 2 ;;
  esac
}

choose_profile
case "$PROFILE" in
  local|docker-openclaw|docker-standalone|docker-sidecar|central) ;;
  *) echo "Unknown profile: $PROFILE" >&2; usage >&2; exit 2 ;;
esac

HOST_SLUG="$(hostname 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-' | cut -c1-32)"
HOST_SLUG="${HOST_SLUG:-local}"

ask "OpenClaw instance ID" "${INSTALL_INSTANCE_ID:-openclaw-${HOST_SLUG}}"
INSTANCE_ID="$REPLY"
ask "Display name" "${INSTALL_INSTANCE_NAME:-OpenClaw ${HOST_SLUG}}"
INSTANCE_NAME="$REPLY"
ask "Environment" "${INSTALL_ENVIRONMENT:-development}"
INSTANCE_ENVIRONMENT="$REPLY"
ask "Dashboard port" "${INSTALL_UI_PORT:-7788}"
UI_PORT="$REPLY"
ask "OTLP receiver port" "${INSTALL_OTLP_PORT:-4318}"
OTLP_PORT="$REPLY"
ask "Payload policy (metadata, redacted, or full)" "${INSTALL_PAYLOAD_VISIBILITY:-redacted}"
PAYLOAD_VISIBILITY="$(printf '%s' "$REPLY" | tr '[:upper:]' '[:lower:]')"

if [[ ! "$UI_PORT" =~ ^[0-9]+$ ]] || ((UI_PORT < 1 || UI_PORT > 65535)); then
  echo "Dashboard port must be between 1 and 65535." >&2
  exit 2
fi
if [[ ! "$OTLP_PORT" =~ ^[0-9]+$ ]] || ((OTLP_PORT < 1 || OTLP_PORT > 65535)); then
  echo "OTLP port must be between 1 and 65535." >&2
  exit 2
fi
if [[ ! "$PAYLOAD_VISIBILITY" =~ ^(metadata|redacted|full)$ ]]; then
  echo "Payload policy must be metadata, redacted, or full." >&2
  exit 2
fi

UI_HOST=127.0.0.1
UI_BIND_ADDRESS=127.0.0.1
OTLP_HOST=127.0.0.1
OTLP_BIND_ADDRESS=127.0.0.1
OPENCLAW_LOGS_ENABLED=true
TRANSCRIPTS_ENABLED=true
TRANSCRIPT_PATHS="${INSTALL_TRANSCRIPT_PATHS:-${HOME}/.openclaw}"
OPENCLAW_DATA_DIR="${INSTALL_OPENCLAW_DATA_DIR:-./openclaw-data}"
OPENCLAW_IMAGE="${INSTALL_OPENCLAW_IMAGE:-your-openclaw-image:latest}"
ALLOWED_ORIGINS="${INSTALL_ALLOWED_ORIGINS:-}"
COMPOSE_FILE=

case "$PROFILE" in
  local)
    ask "OpenClaw transcript directory" "$TRANSCRIPT_PATHS"
    TRANSCRIPT_PATHS="$REPLY"
    HISTORY_FILE="${BASE_DIR}/data/openclaw-history.jsonl"
    ;;
  docker-openclaw)
    echo "The OpenClaw container will send OTLP to host.docker.internal:${OTLP_PORT}."
    echo "On Linux, add host.docker.internal:host-gateway to the OpenClaw container."
    OTLP_HOST=0.0.0.0
    OPENCLAW_LOGS_ENABLED=false
    ask "Host path containing the Docker OpenClaw transcripts (if mounted)" "$TRANSCRIPT_PATHS"
    TRANSCRIPT_PATHS="$REPLY"
    HISTORY_FILE="${BASE_DIR}/data/openclaw-history.jsonl"
    ;;
  docker-standalone)
    UI_HOST=0.0.0.0
    OTLP_HOST=0.0.0.0
    OPENCLAW_LOGS_ENABLED=false
    TRANSCRIPT_PATHS=/openclaw-data
    HISTORY_FILE=/data/openclaw-history.jsonl
    COMPOSE_FILE=docker-compose.standalone.yml
    ask "Host OpenClaw data directory" "$OPENCLAW_DATA_DIR"
    OPENCLAW_DATA_DIR="$REPLY"
    ;;
  docker-sidecar)
    UI_HOST=0.0.0.0
    OTLP_HOST=0.0.0.0
    OPENCLAW_LOGS_ENABLED=false
    TRANSCRIPT_PATHS=/openclaw-data
    HISTORY_FILE=/data/openclaw-history.jsonl
    COMPOSE_FILE=docker-compose.yml
    ask "OpenClaw Docker image" "$OPENCLAW_IMAGE"
    OPENCLAW_IMAGE="$REPLY"
    ;;
  central)
    echo
    echo "SECURITY NOTICE"
    echo "Central mode listens on the network. Put it behind an authenticated"
    echo "OpenTelemetry Collector/private network and an HTTPS authentication proxy."
    echo "Do not expose raw OTLP port ${OTLP_PORT} to the public internet."
    echo
    if ! $ACCEPT_NETWORK_RISK && ! confirm "Continue with network listener configuration?" "no"; then
      echo "Installation cancelled."
      exit 1
    fi
    UI_HOST=0.0.0.0
    UI_BIND_ADDRESS=0.0.0.0
    OTLP_HOST=0.0.0.0
    OTLP_BIND_ADDRESS=0.0.0.0
    OPENCLAW_LOGS_ENABLED=false
    TRANSCRIPTS_ENABLED=false
    TRANSCRIPT_PATHS=/openclaw-data
    HISTORY_FILE=/data/openclaw-history.jsonl
    COMPOSE_FILE=docker-compose.standalone.yml
    ask "Trusted browser origins, comma-separated (blank for same-origin only)" "$ALLOWED_ORIGINS"
    ALLOWED_ORIGINS="$REPLY"
    ;;
esac

for value in "$INSTANCE_ID" "$INSTANCE_NAME" "$INSTANCE_ENVIRONMENT" "$TRANSCRIPT_PATHS" \
  "$OPENCLAW_DATA_DIR" "$OPENCLAW_IMAGE" "$ALLOWED_ORIGINS"; do
  if [[ "$value" == *$'\n'* || "$value" == *"'"* ]]; then
    echo "Preference values cannot contain newlines or single quotes." >&2
    exit 2
  fi
done

if [[ -f "$ENV_FILE" ]]; then
  if ! $FORCE && ! confirm "A .env configuration already exists. Replace it?" "no"; then
    echo "Existing configuration kept. Nothing changed."
    exit 0
  fi
  BACKUP="${ENV_FILE}.backup.$(date +%Y%m%d%H%M%S)"
  cp "$ENV_FILE" "$BACKUP"
  echo "Existing configuration backed up to ${BACKUP}"
fi

mkdir -p "${BASE_DIR}/data"
TEMP_ENV="${ENV_FILE}.install.$$"
trap 'rm -f "$TEMP_ENV"' EXIT
{
  echo "# Generated by install.sh — profile: ${PROFILE}"
  echo "INSTALL_PROFILE='${PROFILE}'"
  echo "UI_HOST='${UI_HOST}'"
  echo "UI_PORT='${UI_PORT}'"
  echo "UI_BIND_ADDRESS='${UI_BIND_ADDRESS}'"
  echo "OTLP_HOST='${OTLP_HOST}'"
  echo "OTLP_PORT='${OTLP_PORT}'"
  echo "OTLP_BIND_ADDRESS='${OTLP_BIND_ADDRESS}'"
  echo "OTLP_ENABLED='true'"
  echo "INSTANCE_ID='${INSTANCE_ID}'"
  echo "INSTANCE_NAME='${INSTANCE_NAME}'"
  echo "INSTANCE_ENVIRONMENT='${INSTANCE_ENVIRONMENT}'"
  echo "HISTORY_FILE='${HISTORY_FILE}'"
  echo "HISTORY_MAX='20000'"
  echo "HISTORY_MAX_BYTES='52428800'"
  echo "PAYLOAD_VISIBILITY='${PAYLOAD_VISIBILITY}'"
  echo "MAX_REQUEST_BYTES='4194304'"
  echo "RATE_LIMIT_REQUESTS='120'"
  echo "RATE_LIMIT_WINDOW_MS='60000'"
  echo "ALLOWED_ORIGINS='${ALLOWED_ORIGINS}'"
  echo "OPENCLAW_LOGS_ENABLED='${OPENCLAW_LOGS_ENABLED}'"
  echo "TRANSCRIPTS_ENABLED='${TRANSCRIPTS_ENABLED}'"
  echo "TRANSCRIPT_PATHS='${TRANSCRIPT_PATHS}'"
  echo "OPENCLAW_DATA_DIR='${OPENCLAW_DATA_DIR}'"
  echo "OPENCLAW_IMAGE='${OPENCLAW_IMAGE}'"
  echo "OPENCLAW_SERVICE_NAME='openclaw'"
  echo "OPENCLAW_INSTANCE_ID='${INSTANCE_ID}'"
  echo "OPENCLAW_ENVIRONMENT='${INSTANCE_ENVIRONMENT}'"
} > "$TEMP_ENV"
mv "$TEMP_ENV" "$ENV_FILE"
trap - EXIT
chmod 600 "$ENV_FILE"

echo
echo "Configuration complete: ${PROFILE}"
echo "Dashboard: http://localhost:${UI_PORT}"
echo "OTLP endpoint: http://localhost:${OTLP_PORT}"
echo "Configuration: ${ENV_FILE}"

if ! $START_INSTALL; then
  echo
  case "$PROFILE" in
    local|docker-openclaw) echo "Start later with: ./scripts/start-local.sh --background" ;;
    *) echo "Start later with: docker compose -f ${COMPOSE_FILE} up -d --build" ;;
  esac
  exit 0
fi

case "$PROFILE" in
  local|docker-openclaw)
    command -v node >/dev/null 2>&1 || {
      echo "Node.js 20 or newer is required. Configuration was saved; install Node.js and run ./scripts/start-local.sh --background." >&2
      exit 1
    }
    NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
    if ((NODE_MAJOR < 20)); then
      echo "Node.js 20 or newer is required; found $(node --version)." >&2
      exit 1
    fi
    "${BASE_DIR}/scripts/start-local.sh" --background
    ;;
  docker-sidecar)
    if [[ "$OPENCLAW_IMAGE" == "your-openclaw-image:latest" ]]; then
      echo "Set OPENCLAW_IMAGE in .env, then run: docker compose up -d --build" >&2
      exit 1
    fi
    command -v docker >/dev/null 2>&1 || {
      echo "Docker is required. Configuration was saved; install Docker and rerun with --force." >&2
      exit 1
    }
    docker compose version >/dev/null
    docker compose -f "$COMPOSE_FILE" up -d --build
    ;;
  docker-standalone|central)
    command -v docker >/dev/null 2>&1 || {
      echo "Docker is required. Configuration was saved; install Docker and rerun with --force." >&2
      exit 1
    }
    docker compose version >/dev/null
    docker compose -f "$COMPOSE_FILE" up -d --build
    ;;
esac

echo
echo "Installation is running. Open http://localhost:${UI_PORT}"
