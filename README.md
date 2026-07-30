# OpenClaw Live Observability

OpenClaw Live Observability is a standalone, dependency-free Node.js service that turns OpenClaw logs, transcripts, and OTLP/HTTP traces into a live sequence diagram, execution waterfall, trace summaries, process phases, loop checks, and architecture-assurance signals.

The dashboard can run beside one local OpenClaw, as a Docker sidecar, or as a shared receiver for multiple OpenClaw instances.

## Activity monitor example

![OpenClaw Agent Activity Monitor showing a live sequence diagram, trace summary, assurance checks, and execution waterfall](docs/images/activity-monitor-example.png)

The live dashboard keeps agent and tool lanes fixed while activity is appended in real time. The synchronized waterfall, trace summary, process phases, assurance checks, and connection status make it possible to inspect both message flow and execution timing.

## Guided installer

For the easiest setup, run the installer and choose the situation that matches your OpenClaw deployment:

- macOS: double-click `Install.command`;
- Linux or macOS terminal: run `./install.sh`;
- Windows: double-click `Install.cmd`.

The wizard supports local, Docker-hosted OpenClaw, Docker standalone dashboard, Docker sidecar, and central multi-instance profiles. See `INSTALL.md` for unattended installation and start/stop commands.

## What is included

- Live SSE dashboard and OTLP/HTTP trace ingestion
- Trace, session, agent, and OpenClaw-instance filtering
- Instance identity from `service.instance.id`, `service.name`, and deployment environment resource attributes
- Local JSONL history with count and file-size limits
- Metadata-only, redacted, and explicitly enabled full-payload modes
- Transcript discovery across one or more read-only paths
- `/health`, `/ready`, `/stats`, `/shape`, and `/config` endpoints
- Request-size, decompression-size, and per-client rate limits
- Same-origin browser policy plus configurable allowed origins
- Non-root, read-only-container Docker setup
- Sidecar and standalone Compose examples

## Quick start: local OpenClaw

Requirements: Node.js 20 or newer.

```bash
cp .env.example .env
node openclaw-live.mjs
```

Open [http://localhost:7788](http://localhost:7788). By default:

- the UI binds to `127.0.0.1:7788`;
- OTLP binds to `127.0.0.1:4318`;
- the app follows `openclaw logs --follow --json`;
- it scans `~/.openclaw` for transcript JSONL files;
- persisted payloads are redacted.

Configure OpenClaw or its OpenTelemetry exporter to send OTLP/HTTP protobuf to:

```text
http://127.0.0.1:4318
```

Typical OpenTelemetry values are:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_SERVICE_NAME=openclaw
export OTEL_RESOURCE_ATTRIBUTES="service.instance.id=my-openclaw-01,deployment.environment.name=development"
```

OpenClaw builds may expose telemetry through different configuration keys. Point the build’s OTLP/HTTP trace exporter at the endpoint above; the dashboard receiver path is `/v1/traces`.

## Docker: OpenClaw plus observability sidecar

1. Copy the example environment file:

   ```bash
   cp .env.example .env
   ```

2. Set `OPENCLAW_IMAGE` in `.env`. If your image stores data somewhere other than `/home/node/.openclaw`, adjust the OpenClaw-side volume target in `docker-compose.yml`.

3. Start both services:

   ```bash
   docker compose up -d --build
   ```

4. Open [http://localhost:7788](http://localhost:7788).

The OpenClaw service sends traces to `http://observability:4318`. The OTLP port is exposed only inside the Compose network; it is deliberately not published to the host. The shared OpenClaw data volume is mounted in the observability container at `/openclaw-data:ro`.

The sidecar sets the standard OpenTelemetry environment variables. If your OpenClaw image uses an application-specific diagnostics configuration, set its endpoint to the same internal URL.

## Docker: observability with OpenClaw on the host

Set the host path containing OpenClaw data, then run the standalone example:

```bash
cp .env.example .env
```

Edit `.env`:

```dotenv
OPENCLAW_DATA_DIR=/absolute/path/to/.openclaw
```

Start the dashboard:

```bash
docker compose -f docker-compose.standalone.yml up -d --build
```

Host-based OpenClaw sends traces to `http://127.0.0.1:4318`. Both published ports bind to host loopback by default. The transcript directory is mounted read-only.

## OpenClaw in Docker, observability on the host

Run the dashboard locally:

```bash
node openclaw-live.mjs --no-logs --transcript-paths /path/to/mounted/openclaw-data
```

On Docker Desktop, configure the OpenClaw container with:

```yaml
environment:
  OTEL_EXPORTER_OTLP_ENDPOINT: http://host.docker.internal:4318
  OTEL_EXPORTER_OTLP_PROTOCOL: http/protobuf
  OTEL_SERVICE_NAME: openclaw
  OTEL_RESOURCE_ATTRIBUTES: >-
    service.instance.id=openclaw-docker-01,
    deployment.environment.name=development
```

On Linux, add a host-gateway mapping when `host.docker.internal` is not already available:

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

## Standalone observability container

Build:

```bash
docker build -t openclaw-live-observability:1.1.0 .
```

Run with a persistent history volume and loopback-only ports:

```bash
docker run -d \
  --name openclaw-observability \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /tmp \
  -p 127.0.0.1:7788:7788 \
  -p 127.0.0.1:4318:4318 \
  -e UI_HOST=0.0.0.0 \
  -e OTLP_HOST=0.0.0.0 \
  -e OPENCLAW_LOGS_ENABLED=false \
  -e TRANSCRIPTS_ENABLED=false \
  -v openclaw-observability-data:/data \
  openclaw-live-observability:1.1.0
```

## Multiple OpenClaw instances

Give every OpenClaw installation a stable, unique resource identity:

```bash
OTEL_SERVICE_NAME=openclaw
OTEL_RESOURCE_ATTRIBUTES="service.instance.id=lending-sandbox-01,deployment.environment.name=test"
```

For another installation:

```bash
OTEL_SERVICE_NAME=openclaw
OTEL_RESOURCE_ATTRIBUTES="service.instance.id=kyc-production-02,deployment.environment.name=production"
```

The dashboard’s first selector filters by instance, followed by trace, agent, and session. OTLP resource identity overrides the dashboard fallback (`INSTANCE_ID`, `INSTANCE_NAME`, and `INSTANCE_ENVIRONMENT`) on each span.

For a central deployment, place an OpenTelemetry Collector or authenticated private gateway in front of this service. Use the collector for TLS, workload authentication, tenant routing, sampling, and additional redaction. Do not send unauthenticated OTLP over the public internet.

## Configuration

Configuration precedence is command-line flag, environment variable, then secure local default. `config.example.yml` documents the same settings in a readable hierarchy; the service itself reads environment variables and flags, so it stays dependency-free.

| Purpose | Environment variable | CLI flag | Default |
|---|---|---|---|
| UI bind address | `UI_HOST` | `--host` | `127.0.0.1` |
| UI port | `UI_PORT` or `PORT` | `--port` | `7788` |
| OTLP bind address | `OTLP_HOST` | `--otlp-host` | `127.0.0.1` |
| OTLP port | `OTLP_PORT` | `--otlp-port` | `4318` |
| OTLP enabled | `OTLP_ENABLED` | `--no-otlp` | `true` |
| History path | `HISTORY_FILE` | `--history-file` | project-local JSONL |
| Max history events | `HISTORY_MAX` | `--history-max` | `20000` |
| Max history bytes | `HISTORY_MAX_BYTES` | `--history-max-bytes` | `52428800` |
| Payload policy | `PAYLOAD_VISIBILITY` | `--payload-visibility` | `redacted` |
| Transcript paths | `TRANSCRIPT_PATHS` | `--transcript-paths` | `~/.openclaw` |
| Transcripts enabled | `TRANSCRIPTS_ENABLED` | `--no-transcripts` | `true` |
| Log follower enabled | `OPENCLAW_LOGS_ENABLED` | `--no-logs` | `true` |
| Allowed browser origins | `ALLOWED_ORIGINS` | `--allowed-origins` | same origin only |
| Maximum OTLP body | `MAX_REQUEST_BYTES` | `--max-request-bytes` | `4194304` |
| Rate-limit requests | `RATE_LIMIT_REQUESTS` | `--rate-limit` | `120` |
| Rate-limit window | `RATE_LIMIT_WINDOW_MS` | `--rate-window-ms` | `60000` |
| Instance fallback | `INSTANCE_ID` | `--instance-id` | `local-openclaw` |

`TRANSCRIPT_PATHS` and `ALLOWED_ORIGINS` accept comma-separated values.

Examples:

```bash
UI_PORT=7788 \
OTLP_PORT=4318 \
HISTORY_FILE=./data/history.jsonl \
HISTORY_MAX=50000 \
PAYLOAD_VISIBILITY=metadata \
TRANSCRIPT_PATHS="$HOME/.openclaw,/srv/openclaw-readonly" \
node openclaw-live.mjs
```

## Privacy modes

- `metadata`: payload fields are removed before memory buffering, persistence, and SSE delivery.
- `redacted`: known email, IBAN-like, long numeric identifier, bearer token, password, secret, authorization, and API-key patterns are redacted before storage and delivery.
- `full`: payloads are retained. This must be enabled explicitly.

The UI cannot elevate above the server policy. For example, when the server uses `redacted`, the full-payload option is disabled and raw content is not present in the SSE stream or history file.

Pattern redaction is a safety layer, not a formal data-loss-prevention system. Use `metadata` for sensitive environments unless an upstream collector or approved DLP control performs stronger normalization.

## Health and diagnostics

| Endpoint | Meaning |
|---|---|
| `/health` | Process liveness |
| `/ready` | UI, history directory, and enabled OTLP receiver readiness |
| `/stats` | Ingestion counters and observed span fields |
| `/shape` | Transcript record shapes without transcript values |
| `/config` | Non-secret runtime identity, sources, and payload policy |
| `/events` | Live SSE stream |

Examples:

```bash
curl -fsS http://127.0.0.1:7788/health
curl -fsS http://127.0.0.1:7788/ready
```

## Security guidance

- Never expose port `4318` directly to the public internet.
- Keep OTLP on loopback, a private Docker network, a VPN, or behind an authenticated OpenTelemetry Collector.
- Keep `PAYLOAD_VISIBILITY=redacted` or `metadata` unless full payload access is approved.
- Treat the history volume as sensitive telemetry and apply host-level encryption, access control, backup, and retention policy.
- Keep transcript mounts read-only.
- Put remote UI access behind HTTPS and an authenticating reverse proxy; this lightweight service does not implement user accounts or RBAC.
- Set `ALLOWED_ORIGINS` only for explicit trusted dashboard origins. Origin checks do not replace authentication.
- Review request-size and rate limits for expected trace volume before production rollout.

## Validation

Run syntax and integration checks:

```bash
npm test
```

The integration test starts isolated UI and OTLP listeners, verifies startup validation, liveness/readiness, origin rejection, payload-size limits, genuine OTLP protobuf decoding, SSE replay, persistent history, and multi-instance identity propagation.

To send the sample trace to a running service:

```bash
npm run smoke
```
