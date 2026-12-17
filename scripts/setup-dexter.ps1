[CmdletBinding()]
param(
  [switch]$Serve,
  [switch]$Update,
  [int]$Port = 8765
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptDir "..")
$ThirdPartyDir = Join-Path $RepoRoot "third_party"
$DexterDir = Join-Path $ThirdPartyDir "dexter"
$ServerDir = Join-Path $DexterDir "server"
$HostAddr = "127.0.0.1"
$Device = "cuda:0"

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  throw "git is required."
}
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
  throw "uv is required (https://docs.astral.sh/uv/)."
}

New-Item -ItemType Directory -Force -Path $ThirdPartyDir | Out-Null

if (-not (Test-Path (Join-Path $DexterDir ".git"))) {
  Write-Host "[setup-dexter] Cloning Steelman-Labs/dexter into $DexterDir..."
  git clone https://github.com/Steelman-Labs/dexter.git $DexterDir
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} elseif ($Update) {
  Write-Host "[setup-dexter] Updating $DexterDir..."
  git -C $DexterDir pull --ff-only
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

if (-not (Test-Path $ServerDir)) {
  throw "Expected Dexter server directory at $ServerDir"
}

Write-Host "[setup-dexter] Syncing Python 3.13 environment with uv..."
Push-Location $ServerDir
try {
  uv sync --locked --python 3.13
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  Write-Host "[setup-dexter] Pre-downloading Dexter model weights..."
  uv run python -c "from dexter_server.runner import download_model_dir; download_model_dir()"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  if ($Serve) {
    Write-Host "[setup-dexter] Starting Dexter server strictly on http://${HostAddr}:${Port} (device=${Device})..."
    $env:DEXTER_DEVICE = $Device
    uv run uvicorn dexter_server.app:app --host $HostAddr --port $Port --log-level info
    exit $LASTEXITCODE
  }
} finally {
  Pop-Location
}

Write-Host "[setup-dexter] Setup complete."
