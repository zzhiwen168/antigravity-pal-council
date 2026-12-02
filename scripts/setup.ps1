<#
.SYNOPSIS
  Initialize the isolated Python virtualenv and default config for Antigravity PAL Multi-Model Council (Windows).
#>
$ErrorActionPreference = 'Stop'

$PluginRoot = Split-Path -Parent $PSScriptRoot
$ServerDir  = Join-Path $PluginRoot 'server'
$VenvDir    = Join-Path $ServerDir '.venv'
$ReqFile    = Join-Path $ServerDir 'requirements.txt'
$EnvFile    = Join-Path $ServerDir '.env'
$EnvExample = Join-Path $ServerDir '.env.example'

Write-Host "[PAL Council] Setting up Python environment in $VenvDir ..."

if (Get-Command uv -ErrorAction SilentlyContinue) {
  uv venv $VenvDir --python 3.12
  $VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
  uv pip install --python $VenvPy -r $ReqFile
} else {
  $PyCmd = if (Get-Command py -ErrorAction SilentlyContinue) { 'py' } else { 'python' }
  & $PyCmd -m venv $VenvDir
  $VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
  & $VenvPy -m pip install --upgrade pip
  & $VenvPy -m pip install -r $ReqFile
}

if (-not (Test-Path $EnvFile) -and (Test-Path $EnvExample)) {
  Copy-Item -Path $EnvExample -Destination $EnvFile
  Write-Host "[PAL Council] Created initial server/.env from .env.example"
}

Write-Host "[PAL Council] Setup complete! Open Antigravity -> Plugins -> PAL Council to configure your API key and models."
