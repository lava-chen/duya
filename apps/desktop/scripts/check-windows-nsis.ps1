param(
  [Parameter(Mandatory)][string] $Installer,
  [Parameter(Mandatory)][ValidateSet('x64', 'arm64')][string] $Architecture,
  [switch] $PackagingOnly,
  [switch] $RequireOwnerPreflight,
  [switch] $InstalledLpacFixture,
  [switch] $InstalledScopedFixture
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $env:RUNNER_TEMP) {
  throw 'This installer test requires a disposable GitHub-hosted Windows runner.'
}
if ([Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString() -ine $Architecture) {
  throw 'PowerShell architecture does not match the Windows installer being tested.'
}
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$appRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$manifest = Get-Content -LiteralPath (Join-Path $appRoot 'package.json') -Raw | ConvertFrom-Json
if ((Split-Path -Leaf $installerPath) -cne "DUYA.Setup.$($manifest.version).$Architecture.exe") {
  throw 'Selected NSIS installer does not match the Desktop version and architecture.'
}

$installParent = if ($InstalledLpacFixture -or $InstalledScopedFixture) { $env:LOCALAPPDATA } else { $env:RUNNER_TEMP }
$root = Join-Path $installParent ("duya nsis QA " + [guid]::NewGuid().ToString('N'))
$install = Join-Path $root ("installed " + [char]0x6587)
if (Test-Path -LiteralPath $install) { throw 'Expected a fresh install directory.' }

function Invoke-OwnedInstaller {
  param([string]$Path, [string]$Arguments)
  $child = Start-Process -FilePath $Path -ArgumentList $Arguments -PassThru
  try {
    if (-not $child.WaitForExit(120000)) {
      # Stop exactly the child we created, not processes found by global name.
      $child.Kill($true)
      throw 'NSIS command timed out.'
    }
    if ($child.ExitCode -ne 0) { throw "NSIS command failed: $($child.ExitCode)" }
  } finally {
    $child.Dispose()
  }
}

try {
  New-Item -ItemType Directory -Path $root | Out-Null
  # NSIS /D must be last; its value is the unquoted remainder of the command line.
  Invoke-OwnedInstaller -Path $installerPath -Arguments "/S /D=$install"
  $exe = Join-Path $install 'DUYA.exe'
  $resources = Join-Path $install 'resources'
  # Some installer launchers hand off to another process. Require the exact
  # isolated target and wait briefly rather than accepting an exit code alone.
  $installDeadline = [DateTime]::UtcNow.AddSeconds(30)
  while (-not (Test-Path -LiteralPath $exe -PathType Leaf) -and [DateTime]::UtcNow -lt $installDeadline) {
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    Write-Host "Expected install target: $install"
    Get-ChildItem -LiteralPath $root -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object -First 50 FullName, Length | Format-Table -AutoSize
    # Restrict diagnostics to the app's uninstall registration in the disposable VM.
    foreach ($registryRoot in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
                                'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
                                'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')) {
      Get-ItemProperty -Path "$registryRoot\*" -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -eq 'DUYA' } |
        Select-Object DisplayName, InstallLocation, UninstallString | Format-List
    }
    $defaultInstall = Join-Path $env:LOCALAPPDATA 'Programs/DUYA'
    if (Test-Path -LiteralPath $defaultInstall) {
      Write-Host "Unexpected default install path exists: $defaultInstall"
      Get-ChildItem -LiteralPath $defaultInstall -Depth 1 | Select-Object -First 20 FullName, Length | Format-Table -AutoSize
    }
    throw 'NSIS did not install DUYA.exe into the isolated destination.'
  }
  & node (Join-Path $PSScriptRoot 'verify-packaged-parity.mjs') --platform win32 --arch $Architecture --resources $resources
  if ($LASTEXITCODE -ne 0) { throw 'Installed payload parity failed.' }
  & (Join-Path $resources 'bin/duya-kerneld.exe') windows-provider-package-self-test
  if ($LASTEXITCODE -ne 0) { throw 'Installed daemon rejected the packaged Windows provider runtime.' }
  & node (Join-Path $PSScriptRoot 'windows-provider-runtime.mjs') verify $appRoot $resources $Architecture
  if ($LASTEXITCODE -ne 0) { throw 'Installed provider payload parity failed.' }
  & (Join-Path $resources 'bin/duya-kerneld.exe') windows-ipc-self-test
  if ($LASTEXITCODE -ne 0) { throw 'Installed daemon IPC diagnostic failed.' }
  Write-Host 'PASS: native Windows NSIS clean install and installed payload parity.'
  if ($RequireOwnerPreflight) {
    # A real installed native launcher and private state root, not a fixture
    # in the source tree. Health only; no product capability is enabled.
    $ownerState = Join-Path $env:LOCALAPPDATA ("DUYA owner QA " + [guid]::NewGuid().ToString('N'))
    if (Test-Path -LiteralPath $ownerState) { throw 'Owner QA state must be new.' }
    try {
      $wire = '{"frame":"call","id":"installed-owner","epoch":null,"op":"kernel.health","payload":{}}'
      $replyText = $wire | & (Join-Path $resources 'bin/duya-kerneld.exe') windows-owner-stdio-preflight --data-dir $ownerState
      if ($LASTEXITCODE -ne 0) { throw 'Installed owner stdio preflight failed.' }
      $reply = $replyText | ConvertFrom-Json
      if ($reply.id -cne 'installed-owner' -or -not $reply.ok -or
          -not $reply.result.version -or @($reply.result.capabilities).Count -ne 0 -or
          -not (Test-Path -LiteralPath (Join-Path $ownerState 'kernel.db') -PathType Leaf)) {
        throw 'Installed owner host reply was not a real health-only result.'
      }
      Write-Host 'PASS: installed binary owner stdio health, retained private state and SQLite initialization; no product capabilities.'
    } finally {
      if (Test-Path -LiteralPath $ownerState) {
        Remove-Item -LiteralPath $ownerState -Recurse -Force
      }
    }
  }
  if ($InstalledScopedFixture) {
    if (-not $PackagingOnly) { throw 'Scoped fixture is separate from normal product acceptance' }
    & node (Join-Path $PSScriptRoot 'smoke-installed-scoped-workbench.mjs') $exe
    if ($LASTEXITCODE -ne 0) { throw 'Installed scoped Harness workbench fixture failed.' }
  }
  if ($InstalledLpacFixture) {
    if (-not $PackagingOnly) { throw 'LPAC fixture is separate from product acceptance' }
    & node (Join-Path $PSScriptRoot 'smoke-installed-lpac-fixture.mjs') $exe
    if ($LASTEXITCODE -ne 0) { throw 'Installed signed-Node LPAC Desktop fixture failed.' }
  }
  if ($PackagingOnly) {
    $state = Join-Path $root 'state-must-not-be-created'
    # Invoke in a separate process and require the specific fail-closed behavior.
    $errorText = Join-Path $root 'serve.stderr'
    $serve = Start-Process -FilePath (Join-Path $resources 'bin/duya-kerneld.exe') -ArgumentList @('serve', '--data-dir', ('"' + $state + '"')) -RedirectStandardError $errorText -PassThru
    try {
      if (-not $serve.WaitForExit(10000)) { $serve.Kill($true); throw 'Expected fail-closed Serve to exit.' }
      if ($serve.ExitCode -eq 0 -or (Test-Path -LiteralPath $state) -or
          -not ((Get-Content -LiteralPath $errorText -Raw).Contains('requires a protected platform transport and state root'))) {
        throw 'Windows Serve did not fail closed before creating state.'
      }
    } finally { $serve.Dispose() }
    Write-Host 'PASS: installed daemon rejected product Serve without creating state.'
    $uninstaller = Join-Path $install 'Uninstall DUYA.exe'
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Missing NSIS uninstaller.' }
    # NSIS otherwise spawns a temporary uninstaller and exits before removal.
    # Copy it ourselves, outside the install root, and use the documented
    # last / unquoted _?= parameter so the owned process is the real uninstaller.
    $ownedUninstaller = Join-Path $root 'owned-uninstaller.exe'
    Copy-Item -LiteralPath $uninstaller -Destination $ownedUninstaller
    Invoke-OwnedInstaller -Path $ownedUninstaller -Arguments "/S _?=$install"
    if ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath (Join-Path $resources 'app.asar'))) {
      throw 'NSIS uninstaller did not remove Desktop.'
    }
    Write-Host 'PASS: packaging-only (install, integrity, diagnostic IPC, expected refusal, uninstall); NOT a product acceptance or release.'
    return
  }
  & node (Join-Path $PSScriptRoot 'smoke-release-preflight.mjs') $exe
  if ($LASTEXITCODE -ne 0) { throw 'Installed Desktop/embedded Kernel launch failed.' }
  & node (Join-Path $PSScriptRoot 'smoke-windows-coding.mjs') $exe
  if ($LASTEXITCODE -ne 0) { throw 'Installed Desktop Coding/recovery probe failed.' }
} catch {
  # Keep the primary error visible even if Windows locks delay test cleanup.
  Write-Host "Primary NSIS verification error: $_"
  throw
} finally {
  $cleanupDeadline = [DateTime]::UtcNow.AddSeconds(15)
  while (Test-Path -LiteralPath $root) {
    try {
      Remove-Item -LiteralPath $root -Recurse -Force
    } catch {
      if ([DateTime]::UtcNow -ge $cleanupDeadline) { throw }
      Start-Sleep -Milliseconds 250
    }
  }
}
