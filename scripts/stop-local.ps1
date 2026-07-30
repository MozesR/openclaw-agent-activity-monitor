$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PidFile = Join-Path $Root "data\openclaw-live.pid"

if (-not (Test-Path $PidFile)) {
  Write-Host "OpenClaw Live is not recorded as running."
  exit 0
}

$OpenClawPid = (Get-Content $PidFile -Raw).Trim()
$Process = Get-Process -Id $OpenClawPid -ErrorAction SilentlyContinue
if ($Process) {
  Stop-Process -Id $OpenClawPid
  Write-Host "Stopped OpenClaw Live (PID $OpenClawPid)."
} else {
  Write-Host "The recorded process is no longer running."
}
Remove-Item $PidFile -Force
