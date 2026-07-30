param([switch]$Background)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$EnvFile = Join-Path $Root ".env"

if (-not (Test-Path $EnvFile)) {
  throw "No .env configuration found. Run install.ps1 first."
}

foreach ($Line in Get-Content $EnvFile) {
  if ($Line -match "^\s*#" -or [string]::IsNullOrWhiteSpace($Line)) { continue }
  if ($Line -notmatch "^([A-Za-z_][A-Za-z0-9_]*)=(.*)$") { continue }
  $Name = $Matches[1]
  $Value = $Matches[2].Trim()
  if ($Value.Length -ge 2 -and $Value.StartsWith("'") -and $Value.EndsWith("'")) {
    $Value = $Value.Substring(1, $Value.Length - 2)
  }
  [Environment]::SetEnvironmentVariable($Name, $Value, "Process")
}

$DataDir = Join-Path $Root "data"
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
$PidFile = Join-Path $DataDir "openclaw-live.pid"
$LogFile = Join-Path $DataDir "openclaw-live.log"
$ErrorLog = Join-Path $DataDir "openclaw-live.error.log"

if (Test-Path $PidFile) {
  $ExistingPid = (Get-Content $PidFile -Raw).Trim()
  $Existing = Get-Process -Id $ExistingPid -ErrorAction SilentlyContinue
  if ($Existing) {
    Write-Host "OpenClaw Live is already running (PID $ExistingPid)."
    exit 0
  }
  Remove-Item $PidFile -Force
}

if ($Background) {
  $Process = Start-Process -FilePath "node" `
    -ArgumentList @((Join-Path $Root "openclaw-live.mjs")) `
    -WorkingDirectory $Root `
    -RedirectStandardOutput $LogFile `
    -RedirectStandardError $ErrorLog `
    -WindowStyle Hidden `
    -PassThru
  [IO.File]::WriteAllText($PidFile, [string]$Process.Id)
  Start-Sleep -Seconds 1
  if ($Process.HasExited) { throw "OpenClaw Live did not start. See $ErrorLog" }
  Write-Host "OpenClaw Live started in the background (PID $($Process.Id))."
  Write-Host "Log: $LogFile"
} else {
  & node (Join-Path $Root "openclaw-live.mjs")
  exit $LASTEXITCODE
}
