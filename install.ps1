param(
  [ValidateSet("", "local", "docker-openclaw", "docker-standalone", "docker-sidecar", "central")]
  [string]$Profile = "",
  [switch]$NoStart,
  [switch]$NonInteractive,
  [switch]$Force,
  [switch]$AcceptNetworkRisk
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$EnvFile = Join-Path $Root ".env"

function Get-InstallValue {
  param([string]$Prompt, [string]$Default)
  if ($NonInteractive) { return $Default }
  $Value = Read-Host "$Prompt [$Default]"
  if ([string]::IsNullOrWhiteSpace($Value)) { return $Default }
  return $Value
}

function Confirm-Install {
  param([string]$Prompt, [bool]$Default = $false)
  if ($NonInteractive) { return $Default }
  $Label = if ($Default) { "Y/n" } else { "y/N" }
  $Value = Read-Host "$Prompt [$Label]"
  if ([string]::IsNullOrWhiteSpace($Value)) { return $Default }
  return $Value -match "^(y|yes)$"
}

function Install-Env {
  param([string]$Name, [string]$Fallback)
  $Value = [Environment]::GetEnvironmentVariable($Name)
  if ([string]::IsNullOrEmpty($Value)) { return $Fallback }
  return $Value
}

if ([string]::IsNullOrWhiteSpace($Profile)) {
  if ($NonInteractive) { throw "-Profile is required with -NonInteractive." }
  Write-Host ""
  Write-Host "How will OpenClaw Live Observability be used?"
  Write-Host "  1) Local computer - OpenClaw and dashboard run on this machine"
  Write-Host "  2) Docker OpenClaw - dashboard runs directly on this machine"
  Write-Host "  3) Docker dashboard - OpenClaw runs directly on this machine"
  Write-Host "  4) Docker sidecar - OpenClaw and dashboard run together in Compose"
  Write-Host "  5) Central receiver - several OpenClaw instances send telemetry here"
  $Choice = Read-Host "Choose 1-5 [1]"
  if ([string]::IsNullOrWhiteSpace($Choice)) { $Choice = "1" }
  $Profile = switch ($Choice) {
    "1" { "local" }
    "2" { "docker-openclaw" }
    "3" { "docker-standalone" }
    "4" { "docker-sidecar" }
    "5" { "central" }
    default { throw "Invalid selection." }
  }
}

$HostSlug = ([Environment]::MachineName.ToLowerInvariant() -replace "[^a-z0-9-]", "")
if ($HostSlug.Length -gt 32) { $HostSlug = $HostSlug.Substring(0, 32) }
if ([string]::IsNullOrWhiteSpace($HostSlug)) { $HostSlug = "local" }

$InstanceId = Get-InstallValue "OpenClaw instance ID" (Install-Env "INSTALL_INSTANCE_ID" "openclaw-$HostSlug")
$InstanceName = Get-InstallValue "Display name" (Install-Env "INSTALL_INSTANCE_NAME" "OpenClaw $HostSlug")
$InstanceEnvironment = Get-InstallValue "Environment" (Install-Env "INSTALL_ENVIRONMENT" "development")
$UiPort = Get-InstallValue "Dashboard port" (Install-Env "INSTALL_UI_PORT" "7788")
$OtlpPort = Get-InstallValue "OTLP receiver port" (Install-Env "INSTALL_OTLP_PORT" "4318")
$PayloadVisibility = (Get-InstallValue "Payload policy (metadata, redacted, or full)" (Install-Env "INSTALL_PAYLOAD_VISIBILITY" "redacted")).ToLowerInvariant()

$PortValue = 0
if (-not [int]::TryParse($UiPort, [ref]$PortValue) -or $PortValue -lt 1 -or $PortValue -gt 65535) {
  throw "Dashboard port must be between 1 and 65535."
}
if (-not [int]::TryParse($OtlpPort, [ref]$PortValue) -or $PortValue -lt 1 -or $PortValue -gt 65535) {
  throw "OTLP port must be between 1 and 65535."
}
if ($PayloadVisibility -notin @("metadata", "redacted", "full")) {
  throw "Payload policy must be metadata, redacted, or full."
}

$UiHost = "127.0.0.1"
$UiBindAddress = "127.0.0.1"
$OtlpHost = "127.0.0.1"
$OtlpBindAddress = "127.0.0.1"
$OpenClawLogsEnabled = "true"
$TranscriptsEnabled = "true"
$TranscriptPaths = Install-Env "INSTALL_TRANSCRIPT_PATHS" (Join-Path $HOME ".openclaw")
$OpenClawDataDir = Install-Env "INSTALL_OPENCLAW_DATA_DIR" ".\openclaw-data"
$OpenClawImage = Install-Env "INSTALL_OPENCLAW_IMAGE" "your-openclaw-image:latest"
$AllowedOrigins = Install-Env "INSTALL_ALLOWED_ORIGINS" ""
$ComposeFile = ""

switch ($Profile) {
  "local" {
    $TranscriptPaths = Get-InstallValue "OpenClaw transcript directory" $TranscriptPaths
    $HistoryFile = Join-Path $Root "data\openclaw-history.jsonl"
  }
  "docker-openclaw" {
    Write-Host "The OpenClaw container will send OTLP to host.docker.internal:$OtlpPort."
    Write-Host "On Linux, add host.docker.internal:host-gateway to the OpenClaw container."
    $OtlpHost = "0.0.0.0"
    $OpenClawLogsEnabled = "false"
    $TranscriptPaths = Get-InstallValue "Host path containing Docker OpenClaw transcripts (if mounted)" $TranscriptPaths
    $HistoryFile = Join-Path $Root "data\openclaw-history.jsonl"
  }
  "docker-standalone" {
    $UiHost = "0.0.0.0"
    $OtlpHost = "0.0.0.0"
    $OpenClawLogsEnabled = "false"
    $TranscriptPaths = "/openclaw-data"
    $HistoryFile = "/data/openclaw-history.jsonl"
    $ComposeFile = "docker-compose.standalone.yml"
    $OpenClawDataDir = Get-InstallValue "Host OpenClaw data directory" $OpenClawDataDir
  }
  "docker-sidecar" {
    $UiHost = "0.0.0.0"
    $OtlpHost = "0.0.0.0"
    $OpenClawLogsEnabled = "false"
    $TranscriptPaths = "/openclaw-data"
    $HistoryFile = "/data/openclaw-history.jsonl"
    $ComposeFile = "docker-compose.yml"
    $OpenClawImage = Get-InstallValue "OpenClaw Docker image" $OpenClawImage
  }
  "central" {
    Write-Host ""
    Write-Warning "Central mode listens on the network. Use an authenticated OpenTelemetry Collector/private network and an HTTPS authentication proxy. Never expose raw OTLP publicly."
    if (-not $AcceptNetworkRisk -and -not (Confirm-Install "Continue with network listener configuration?")) {
      throw "Installation cancelled."
    }
    $UiHost = "0.0.0.0"
    $UiBindAddress = "0.0.0.0"
    $OtlpHost = "0.0.0.0"
    $OtlpBindAddress = "0.0.0.0"
    $OpenClawLogsEnabled = "false"
    $TranscriptsEnabled = "false"
    $TranscriptPaths = "/openclaw-data"
    $HistoryFile = "/data/openclaw-history.jsonl"
    $ComposeFile = "docker-compose.standalone.yml"
    $AllowedOrigins = Get-InstallValue "Trusted browser origins, comma-separated (blank for same-origin only)" $AllowedOrigins
  }
}

$ValuesToValidate = @(
  $InstanceId, $InstanceName, $InstanceEnvironment, $TranscriptPaths,
  $OpenClawDataDir, $OpenClawImage, $AllowedOrigins
)
foreach ($Value in $ValuesToValidate) {
  if ($Value -match "['`r`n]") { throw "Preference values cannot contain newlines or single quotes." }
}

if (Test-Path $EnvFile) {
  if (-not $Force -and -not (Confirm-Install "A .env configuration already exists. Replace it?")) {
    Write-Host "Existing configuration kept. Nothing changed."
    exit 0
  }
  $Backup = "$EnvFile.backup.$(Get-Date -Format yyyyMMddHHmmss)"
  Copy-Item $EnvFile $Backup
  Write-Host "Existing configuration backed up to $Backup"
}

$DataDir = Join-Path $Root "data"
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$Lines = @(
  "# Generated by install.ps1 - profile: $Profile",
  "INSTALL_PROFILE='$Profile'",
  "UI_HOST='$UiHost'",
  "UI_PORT='$UiPort'",
  "UI_BIND_ADDRESS='$UiBindAddress'",
  "OTLP_HOST='$OtlpHost'",
  "OTLP_PORT='$OtlpPort'",
  "OTLP_BIND_ADDRESS='$OtlpBindAddress'",
  "OTLP_ENABLED='true'",
  "INSTANCE_ID='$InstanceId'",
  "INSTANCE_NAME='$InstanceName'",
  "INSTANCE_ENVIRONMENT='$InstanceEnvironment'",
  "HISTORY_FILE='$HistoryFile'",
  "HISTORY_MAX='20000'",
  "HISTORY_MAX_BYTES='52428800'",
  "PAYLOAD_VISIBILITY='$PayloadVisibility'",
  "MAX_REQUEST_BYTES='4194304'",
  "RATE_LIMIT_REQUESTS='120'",
  "RATE_LIMIT_WINDOW_MS='60000'",
  "ALLOWED_ORIGINS='$AllowedOrigins'",
  "OPENCLAW_LOGS_ENABLED='$OpenClawLogsEnabled'",
  "TRANSCRIPTS_ENABLED='$TranscriptsEnabled'",
  "TRANSCRIPT_PATHS='$TranscriptPaths'",
  "OPENCLAW_DATA_DIR='$OpenClawDataDir'",
  "OPENCLAW_IMAGE='$OpenClawImage'",
  "OPENCLAW_SERVICE_NAME='openclaw'",
  "OPENCLAW_INSTANCE_ID='$InstanceId'",
  "OPENCLAW_ENVIRONMENT='$InstanceEnvironment'"
)
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllLines($EnvFile, $Lines, $Utf8NoBom)

Write-Host ""
Write-Host "Configuration complete: $Profile"
Write-Host "Dashboard: http://localhost:$UiPort"
Write-Host "OTLP endpoint: http://localhost:$OtlpPort"
Write-Host "Configuration: $EnvFile"

if ($NoStart) {
  if ($Profile -in @("local", "docker-openclaw")) {
    Write-Host "Start later with: .\scripts\start-local.ps1 -Background"
  } else {
    Write-Host "Start later with: docker compose -f $ComposeFile up -d --build"
  }
  exit 0
}

if ($Profile -in @("local", "docker-openclaw")) {
  $Node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $Node) { throw "Node.js 20 or newer is required. Configuration was saved." }
  $NodeMajor = [int]((& node -p "process.versions.node.split('.')[0]").Trim())
  if ($NodeMajor -lt 20) { throw "Node.js 20 or newer is required; found $(& node --version)." }
  & (Join-Path $Root "scripts\start-local.ps1") -Background
} else {
  if ($Profile -eq "docker-sidecar" -and $OpenClawImage -eq "your-openclaw-image:latest") {
    throw "Set OPENCLAW_IMAGE in .env, then run docker compose up -d --build."
  }
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw "Docker is required. Configuration was saved."
  }
  & docker compose version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Docker Compose is not available." }
  & docker compose -f $ComposeFile up -d --build
  if ($LASTEXITCODE -ne 0) { throw "Docker Compose failed to start the installation." }
}

Write-Host ""
Write-Host "Installation is running. Open http://localhost:$UiPort"
