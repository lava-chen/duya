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
$package = $null
try {
  Write-Host 'Creating two transient CI-only code-signing certificates'
  $trusted = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Duya CI ONLY $(New-Guid)" `
    -CertStoreLocation Cert:\CurrentUser\My -HashAlgorithm SHA256 -NotAfter (Get-Date).AddDays(2)
  $untrusted = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Duya UNTRUSTED CI ONLY $(New-Guid)" `
    -CertStoreLocation Cert:\CurrentUser\My -HashAlgorithm SHA256 -NotAfter (Get-Date).AddDays(2)
  $certPath = Join-Path $fixture 'fixture.cer'
  Export-Certificate -Cert $trusted -FilePath $certPath | Out-Null
  Write-Host 'Trusting only the first fixture certificate in the disposable runner machine store'
  # CurrentUser\Root triggers a Windows root-install confirmation dialog
  # even for certutil -f. GitHub-hosted runners are disposable and elevated;
  # use LocalMachine stores only there, not on a user computer. This does not
  # disable Windows signature, root or revocation validation.
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Expected an elevated disposable GitHub runner'
  }
  certutil.exe -f -addstore Root $certPath
  if ($LASTEXITCODE -ne 0) { throw 'fixture root import failed' }
  certutil.exe -f -addstore TrustedPublisher $certPath
  if ($LASTEXITCODE -ne 0) { throw 'fixture publisher import failed' }
  $source = Join-Path $PWD "kernel/target/$TargetTriple/debug/duya-kerneld.exe"
  if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw 'missing exact native CI daemon fixture' }
  foreach ($name in @('unsigned.exe','signed.exe','untrusted.exe')) {
    Copy-Item -LiteralPath $source -Destination (Join-Path $fixture $name)
  }
  Write-Host 'Signing temporary executable copies'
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
  # Bind opaque JSON bytes through a signed SHA-256 catalog. The fixture
  # deliberately includes no executable/script methods in that JSON.
  Write-Host 'Signing temporary manifest catalogs'
  $manifest = Join-Path $fixture 'provider-runtime.json'
  [IO.File]::WriteAllText($manifest, '{"schema":1,"fixture":"original"}')
  $catalog = Join-Path $fixture 'signed.cat'
  New-FileCatalog -Path $manifest -CatalogFilePath $catalog -CatalogVersion 2.0 | Out-Null
  Copy-Item -LiteralPath $catalog -Destination (Join-Path $fixture 'unsigned.cat')
  Copy-Item -LiteralPath $catalog -Destination (Join-Path $fixture 'untrusted.cat')
  $verifiedCatalog = Set-AuthenticodeSignature -FilePath $catalog -Certificate $trusted -HashAlgorithm SHA256
  if ($verifiedCatalog.Status -ne 'Valid') { throw "fixture catalog signing failed: $($verifiedCatalog.Status)" }
  Set-AuthenticodeSignature -FilePath (Join-Path $fixture 'untrusted.cat') -Certificate $untrusted -HashAlgorithm SHA256 | Out-Null
  [IO.File]::WriteAllText((Join-Path $fixture 'tampered.json'), '{"schema":1,"fixture":"modified"}')
  $unrelated = Join-Path $fixture 'unrelated.cat'
  New-FileCatalog -Path (Join-Path $fixture 'tampered.json') -CatalogFilePath $unrelated -CatalogVersion 2.0 | Out-Null
  Set-AuthenticodeSignature -FilePath $unrelated -Certificate $trusted -HashAlgorithm SHA256 | Out-Null
  $env:DUYA_TEST_PUBLISHER_FIXTURES = $fixture
  $env:DUYA_TEST_PUBLISHER_PIN = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($trusted.RawData)).ToLowerInvariant()
  $env:DUYA_TEST_UNTRUSTED_PIN = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($untrusted.RawData)).ToLowerInvariant()
  Write-Host 'Executing native publisher and exact catalog membership tests'
  cargo test --manifest-path kernel/Cargo.toml --locked --target $TargetTriple -p kernel-local-ipc --test windows_publisher -- --ignored
  if ($LASTEXITCODE -ne 0) { throw "native publisher test failed: $LASTEXITCODE" }
  Write-Host 'Assembling exact native test-only provider package and signed manifest'
  $package = Join-Path $env:LOCALAPPDATA ("duya-signed-package-fixture-" + [Guid]::NewGuid())
  $runtime = Join-Path $package 'resources/bin'
  New-Item -ItemType Directory -Path $runtime | Out-Null
  Copy-Item -LiteralPath $source -Destination (Join-Path $runtime 'duya-kerneld.exe')
  Copy-Item -LiteralPath (Join-Path $PWD "kernel/target/$TargetTriple/debug/duya-model-provider-bridge.exe") -Destination (Join-Path $runtime 'duya-model-provider-bridge.exe')
  Copy-Item -LiteralPath (Get-Command node).Source -Destination (Join-Path $runtime 'node.exe')
  Copy-Item -LiteralPath (Join-Path $env:RUNNER_TEMP 'private-provider-worker/provider-worker.cjs') -Destination (Join-Path $runtime 'provider-worker.cjs')
  [IO.File]::WriteAllText((Join-Path $runtime 'NODE-LICENSE'), 'test fixture license placeholder; never distributed')
  function FileRecord([string]$Name) {
    $file = Join-Path $runtime $Name
    return @{ bytes=(Get-Item -LiteralPath $file).Length; sha256=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() }
  }
  $arch = if ($TargetTriple.StartsWith('aarch64')) { 'arm64' } else { 'x64' }
  $manifest = Join-Path $runtime 'provider-runtime.json'
  $content = @{
    schema=1; architecture=$arch; commit=$env:DUYA_BUILD_SOURCE_COMMIT;
    files=@{ daemon=(FileRecord 'duya-kerneld.exe'); bridge=(FileRecord 'duya-model-provider-bridge.exe');
      node=(FileRecord 'node.exe'); nodeLicense=(FileRecord 'NODE-LICENSE'); worker=(FileRecord 'provider-worker.cjs') }
  } | ConvertTo-Json -Depth 5 -Compress
  [IO.File]::WriteAllText($manifest, $content)
  $catalog = Join-Path $runtime 'provider-runtime.cat'
  New-FileCatalog -Path $manifest -CatalogFilePath $catalog -CatalogVersion 2.0 | Out-Null
  $signed = Set-AuthenticodeSignature -FilePath $catalog -Certificate $trusted -HashAlgorithm SHA256
  if ($signed.Status -ne 'Valid') { throw "signed package catalog fixture status: $($signed.Status)" }
  $env:DUYA_TEST_SIGNED_PROVIDER_PACKAGE = $package
  $env:DUYA_TEST_SCOPED_OWNER_BUNDLE = Join-Path $fixture 'approved-scoped-owner.mjs'
  npx --no-install esbuild sdk/typescript/packages/harness-sdk/test/owned-stdio-fixture.mjs --bundle --platform=node --target=node22 --format=esm "--outfile=$env:DUYA_TEST_SCOPED_OWNER_BUNDLE"
  if ($LASTEXITCODE -ne 0) { throw 'independent scoped owner bundle failed' }
  node sdk/typescript/packages/client-sdk/test/windows-scoped-owner-fixture.mjs
  if ($LASTEXITCODE -ne 0) { throw 'signed native scoped owner integration failed' }
  node sdk/typescript/packages/client-sdk/test/windows-scoped-owner-loss-fixture.mjs
  if ($LASTEXITCODE -ne 0) { throw 'signed native owner disconnect integration failed' }
  $env:DUYA_TEST_SCOPED_ACTIVE_MODEL_BUNDLE = Join-Path $fixture 'approved-scoped-active-model-loss.mjs'
  npx --no-install esbuild sdk/typescript/packages/harness-sdk/test/windows-scoped-active-model-loss.mjs --bundle --platform=node --target=node22 --format=esm "--outfile=$env:DUYA_TEST_SCOPED_ACTIVE_MODEL_BUNDLE"
  if ($LASTEXITCODE -ne 0) { throw 'active model loss fixture bundle failed' }
  node sdk/typescript/packages/client-sdk/test/windows-scoped-active-model-loss-fixture.mjs
  if ($LASTEXITCODE -ne 0) { throw 'signed native active model loss integration failed' }
  $env:DUYA_TEST_LPAC_MODEL_BUNDLE = Join-Path $fixture 'approved-lpac-model.mjs'
  npx --no-install esbuild sdk/typescript/packages/harness-sdk/test/owned-stdio-model-fixture.mjs --bundle --platform=node --target=node22 --format=esm "--outfile=$env:DUYA_TEST_LPAC_MODEL_BUNDLE"
  if ($LASTEXITCODE -ne 0) { throw 'approved SDK model fixture bundle failed' }
  $env:DUYA_TEST_LPAC_MODEL_DIGEST = (Get-FileHash -LiteralPath $env:DUYA_TEST_LPAC_MODEL_BUNDLE -Algorithm SHA256).Hash.ToLowerInvariant()
  $env:DUYA_TEST_NODE_BIN = (Get-Command node).Source
  cargo test --manifest-path kernel/Cargo.toml --locked --target $TargetTriple -p kerneld --features windows-runtime-fixture --test windows_signed_provider -- --ignored
  if ($LASTEXITCODE -ne 0) { throw "native signed provider package test failed: $LASTEXITCODE" }
} finally {
  if ($trusted) {
    foreach ($store in @('TrustedPublisher','Root')) {
      certutil.exe -f -delstore $store $trusted.Thumbprint
    }
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($trusted.Thumbprint)" -Force -ErrorAction SilentlyContinue
  }
  if ($untrusted) {
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($untrusted.Thumbprint)" -Force -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
  if ($package) { Remove-Item -LiteralPath $package -Recurse -Force -ErrorAction SilentlyContinue }
}
