# CI ONLY: ephemeral test certificates in a disposable GitHub Windows runner.
# No production certificates, secret export, Authenticode publication or trust
# change on a user's computer. Remove exact temporary certificate records.
param([Parameter(Mandatory=$true)][string]$TargetTriple)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Refusing fixture trust-store changes outside a GitHub-hosted disposable runner'
}
$fixture = Join-Path $env:RUNNER_TEMP ("duya-publisher-fixture-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Path $fixture | Out-Null
$trusted = $null
$untrusted = $null
try {
  $trusted = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Duya CI ONLY $(New-Guid)" `
    -CertStoreLocation Cert:\CurrentUser\My -HashAlgorithm SHA256 -NotAfter (Get-Date).AddDays(2)
  $untrusted = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Duya UNTRUSTED CI ONLY $(New-Guid)" `
    -CertStoreLocation Cert:\CurrentUser\My -HashAlgorithm SHA256 -NotAfter (Get-Date).AddDays(2)
  $certPath = Join-Path $fixture 'fixture.cer'
  Export-Certificate -Cert $trusted -FilePath $certPath | Out-Null
  Import-Certificate -FilePath $certPath -CertStoreLocation Cert:\CurrentUser\Root | Out-Null
  Import-Certificate -FilePath $certPath -CertStoreLocation Cert:\CurrentUser\TrustedPublisher | Out-Null
  $source = Join-Path $PWD "kernel/target/$TargetTriple/debug/duya-kerneld.exe"
  if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw 'missing exact native CI daemon fixture' }
  foreach ($name in @('unsigned.exe','signed.exe','untrusted.exe')) {
    Copy-Item -LiteralPath $source -Destination (Join-Path $fixture $name)
  }
  $signed = Set-AuthenticodeSignature -FilePath (Join-Path $fixture 'signed.exe') -Certificate $trusted -HashAlgorithm SHA256
  if ($signed.Status -ne 'Valid') { throw "fixture signing failed: $($signed.Status)" }
  $other = Set-AuthenticodeSignature -FilePath (Join-Path $fixture 'untrusted.exe') -Certificate $untrusted -HashAlgorithm SHA256
  if (!$other.SignerCertificate -or $other.Status -eq 'Valid') { throw 'untrusted signing fixture unexpectedly trusted or absent' }
  Copy-Item -LiteralPath (Join-Path $fixture 'signed.exe') -Destination (Join-Path $fixture 'tampered.exe')
  $tampered = [IO.File]::Open((Join-Path $fixture 'tampered.exe'), [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite)
  try {
    # DOS stub byte is part of the signed PE image, not any excluded checksum.
    $tampered.Position = 96
    $byte = $tampered.ReadByte()
    if ($byte -lt 0) { throw 'short PE fixture' }
    $tampered.Position = 96
    $tampered.WriteByte(($byte -bxor 1))
  } finally { $tampered.Dispose() }
  $env:DUYA_TEST_PUBLISHER_FIXTURES = $fixture
  $env:DUYA_TEST_PUBLISHER_PIN = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($trusted.RawData)).ToLowerInvariant()
  $env:DUYA_TEST_UNTRUSTED_PIN = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($untrusted.RawData)).ToLowerInvariant()
  cargo test --manifest-path kernel/Cargo.toml --locked --target $TargetTriple -p kernel-local-ipc --test windows_publisher -- --ignored
  if ($LASTEXITCODE -ne 0) { throw "native publisher test failed: $LASTEXITCODE" }
} finally {
  if ($trusted) {
    foreach ($store in @('TrustedPublisher','Root','My')) {
      Remove-Item -LiteralPath "Cert:\CurrentUser\$store\$($trusted.Thumbprint)" -Force -ErrorAction SilentlyContinue
    }
  }
  if ($untrusted) {
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($untrusted.Thumbprint)" -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
