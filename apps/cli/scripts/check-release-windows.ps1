param(
  [Parameter(Mandatory)][string] $Archive,
  [Parameter(Mandatory)][string] $Version,
  [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string] $Architecture
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This test requires native Windows.' }

$archivePath = (Resolve-Path -LiteralPath $Archive).Path
$assetName = "duya-cli-$Version-win-$Architecture.tar.gz"
$actualChecksum = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash
$root = Join-Path ([IO.Path]::GetTempPath()) ("duya preflight " + [guid]::NewGuid().ToString('N'))
$previousLocal = $env:LOCALAPPDATA
$previousPath = $env:Path
$previousUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$installer = Join-Path $PSScriptRoot '../install.ps1'

# Replace only the release downloads, never the installer or its runtimes.
function Invoke-RestMethod {
  param($Uri, $Headers)
  if ($Uri -ne 'https://api.github.com/repos/lava-chen/duya/releases?per_page=100') {
    throw "Unexpected release endpoint: $Uri"
  }
  [pscustomobject]@{
    tag_name = "cli/v$Version"
    assets = @(
      [pscustomobject]@{ name = $assetName; browser_download_url = 'https://release-fixture.invalid/archive' }
      [pscustomobject]@{ name = 'SHA256SUMS'; browser_download_url = 'https://release-fixture.invalid/checksums' }
    )
  }
}
function Invoke-WebRequest {
  param($Uri, $Headers, $OutFile)
  switch ($Uri) {
    'https://release-fixture.invalid/archive' { Copy-Item -LiteralPath $archivePath -Destination $OutFile }
    'https://release-fixture.invalid/checksums' {
      Set-Content -LiteralPath $OutFile -Encoding ascii -Value "$checksum $assetName"
    }
    default { throw "Unexpected artifact endpoint: $Uri" }
  }
}
function Assert-Launcher {
  $result = & $launcher --version
  if ($LASTEXITCODE -ne 0 -or ($result | Out-String).Trim() -ne "Duya $Version") {
    throw 'The installed duya.cmd could not launch the bundled CLI.'
  }
}

try {
  $env:LOCALAPPDATA = Join-Path $root ("profile " + [char]0x6587)
  $launcher = Join-Path $env:LOCALAPPDATA 'DUYA/CLI/bin/duya.cmd'
  $checksum = $actualChecksum
  & $installer -NoPathUpdate
  Assert-Launcher
  $before = (Get-FileHash -LiteralPath $launcher).Hash
  & $installer -NoPathUpdate
  Assert-Launcher
  $checksum = '0' * 64
  $rejected = $false
  try { & $installer -NoPathUpdate }
  catch {
    if ($_.Exception.Message -notlike 'SHA-256 verification failed*') { throw }
    $rejected = $true
  }
  if (-not $rejected -or (Get-FileHash -LiteralPath $launcher).Hash -ne $before) {
    throw 'An invalid update was accepted or changed the installed launcher.'
  }
  Assert-Launcher
  if ($env:Path -cne $previousPath -or [Environment]::GetEnvironmentVariable('Path', 'User') -cne $previousUserPath) {
    throw 'Preflight changed PATH outside the isolated install.'
  }
  Write-Host 'PASS: Windows CLI archive install, reinstall, launcher and corrupt update rejection.'
}
finally {
  $env:LOCALAPPDATA = $previousLocal
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
