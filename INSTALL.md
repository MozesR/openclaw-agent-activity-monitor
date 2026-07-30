# Guided installation

The installation package supports five deployment preferences.

| Preference | Choose this when | What the installer configures |
|---|---|---|
| Local | OpenClaw and the dashboard run directly on one computer | Loopback UI and OTLP, local transcripts, Node launcher |
| Docker OpenClaw | OpenClaw runs in Docker and the dashboard runs on the host | Host Node launcher, Docker-reachable OTLP, host transcript path |
| Docker standalone | OpenClaw runs on the host and the dashboard runs in Docker | Loopback-published ports, read-only transcript mount, persistent Docker history |
| Docker sidecar | OpenClaw and the dashboard run in the same Compose stack | Private internal OTLP, shared read-only OpenClaw volume |
| Central receiver | Several OpenClaw instances send telemetry to one dashboard | Network listeners, multi-instance identity, central-mode security warning |

## Example interface

![OpenClaw Agent Activity Monitor example with live sequence and waterfall views](docs/images/activity-monitor-example.png)

After installation, the dashboard displays live interactions between users, agents, tools, models, and services. Select an arrow to inspect its event metadata, trace identity, timing, phase, status, and permitted payload details.

## macOS

Double-click `Install.command`, or run:

```bash
./install.sh
```

## Linux

```bash
./install.sh
```

## Windows

Double-click `Install.cmd`, or run in PowerShell:

```powershell
.\install.ps1
```

The wizard asks for the deployment preference, instance identity, environment, ports, privacy mode, and any profile-specific paths or image name. It writes a private `.env` configuration and can start the selected installation immediately.

If a `.env` file already exists, the installer asks before replacing it and retains a timestamped backup.

## Configure without starting

macOS or Linux:

```bash
./install.sh --profile docker-standalone --no-start
```

Windows:

```powershell
.\install.ps1 -Profile docker-standalone -NoStart
```

## Automated installation

macOS or Linux:

```bash
INSTALL_INSTANCE_ID=lending-sandbox-01 \
INSTALL_INSTANCE_NAME="Lending sandbox" \
INSTALL_ENVIRONMENT=test \
INSTALL_OPENCLAW_DATA_DIR=/srv/openclaw/.openclaw \
./install.sh \
  --profile docker-standalone \
  --non-interactive \
  --no-start
```

Windows:

```powershell
$env:INSTALL_INSTANCE_ID = "lending-sandbox-01"
$env:INSTALL_INSTANCE_NAME = "Lending sandbox"
$env:INSTALL_ENVIRONMENT = "test"
$env:INSTALL_OPENCLAW_DATA_DIR = "C:\OpenClaw\data"
.\install.ps1 -Profile docker-standalone -NonInteractive -NoStart
```

Central mode requires explicit acknowledgement in automated installation:

```bash
./install.sh \
  --profile central \
  --non-interactive \
  --accept-network-risk \
  --no-start
```

For PowerShell, use `-AcceptNetworkRisk`.

## Start and stop later

Local macOS or Linux:

```bash
./scripts/start-local.sh --background
./scripts/stop-local.sh
```

Local Windows:

```powershell
.\scripts\start-local.ps1 -Background
.\scripts\stop-local.ps1
```

Docker profiles:

```bash
docker compose -f docker-compose.standalone.yml up -d --build
docker compose -f docker-compose.standalone.yml down
```

For sidecar mode, omit `-f docker-compose.standalone.yml` so Docker uses `docker-compose.yml`.

## Requirements

- Local profile: Node.js 20 or newer.
- Docker profiles: Docker with the Compose plugin.
- Central mode: an authenticated OpenTelemetry Collector or private network in front of OTLP, plus an HTTPS authentication proxy for remote dashboard access.
