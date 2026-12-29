[CmdletBinding(DefaultParameterSetName = "Installed")]
param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory, ParameterSetName = "Installed")][string]$InstalledRoot,
  [Parameter(Mandatory, ParameterSetName = "InstallerOnly")][switch]$InstallerOnly,
  [Parameter(Mandatory)][string]$CertificateSha256
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or -not $env:RUNNER_TEMP) {
  throw 'Requires a disposable native Windows GitHub-hosted runner.'
}
if ($CertificateSha256 -notmatch '\A[0-9a-fA-F]{64}\z') { throw 'Pass an independently trusted publisher certificate SHA-256.' }
$base = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\') + '\'
# Reject redirection through a junction or symlink below the trusted runner temp.
function Assert-OrdinaryPath([string]$Path) {
  $candidate = [IO.Path]::GetFullPath($Path)
  while ($candidate.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
    $item = Get-Item -LiteralPath $candidate -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected reparse point: $candidate" }
    $candidate = Split-Path -Parent $candidate
  }
}
$targets = @($Installer)
$installerPath = [IO.Path]::GetFullPath($Installer)
if (-not $installerPath.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Installer must be a staged file under this runner temp directory.'
}
Assert-OrdinaryPath $installerPath
if (-not $InstallerOnly) {
  $root = [IO.Path]::GetFullPath($InstalledRoot)
  if (-not $root.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Installed payload path must be under this runner temp directory.'
  }
  $targets += @(
    (Join-Path $root 'DUYA.exe'),
    (Join-Path $root 'resources/bin/duya-kerneld.exe'),
    (Join-Path $root 'resources/bin/duya-model-provider-bridge.exe')
  )
  # Reject grants that let broad Windows principals replace the verified files.
  $wide = @('S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-546')
  $write = 2 -bor 4 -bor 16 -bor 64 -bor 256 -bor 65536 -bor 262144 -bor 524288 -bor 0x10000000 -bor 0x40000000
  foreach ($path in @($root, (Join-Path $root 'resources'), (Join-Path $root 'resources/bin')) + $targets[1..3]) {
    Assert-OrdinaryPath $path
    foreach ($rule in (Get-Acl -LiteralPath $path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -in $wide -and
          ($rule.FileSystemRights -band $write)) { throw "Broad write or replacement grant: $path" }
    }
  }
}
foreach ($path in $targets) {
  $file = Get-Item -LiteralPath $path
  if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Expected a regular file: $path" }
  $sig = Get-AuthenticodeSignature -LiteralPath $file.FullName
  if ($sig.Status -ne 'Valid' -or -not $sig.SignerCertificate -or -not $sig.TimeStamperCertificate) {
    throw "Expected valid and timestamped Authenticode: $path ($($sig.Status))"
  }
  $actual = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($sig.SignerCertificate.RawData))
  if ($actual -ine $CertificateSha256) { throw "Unexpected publisher: $path" }
}
if ($InstallerOnly) {
  Write-Host 'PASS Windows staged installer Authenticode.'
} else {
  Write-Host 'PASS Windows Authenticode and installed payload ACL checks.'
}
