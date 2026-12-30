$ErrorActionPreference = 'Stop'
Add-Type -Path "$PSScriptRoot/AppContainerBoundaryFixture.cs"
$root = Join-Path $env:LOCALAPPDATA ("duya-boundary-test-"+[guid]::NewGuid().ToString('N'))
$stage = Join-Path $root "runtime"
$secret = Join-Path $root "private.txt"
$profile = "Duya.CI."+[guid]::NewGuid().ToString('N')
$created = $false
$listener = $null
try {
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  $node = Join-Path $stage "node.exe"
  $probe = Join-Path $stage "probe.cjs"
  Copy-Item (Get-Command node).Source $node
  Copy-Item "$PSScriptRoot/appcontainer-boundary-probe.cjs" $probe
  [IO.File]::WriteAllText($secret, "fixture-only")
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,"FullControl","Allow"))
  Set-Acl -LiteralPath $secret -AclObject $acl
  $sid = [AppContainerBoundaryFixture]::NewProfile($profile)
  $created = $true
  # Scope ACL to this disposable runtime only; never grant access to
  # the surrounding user profile, real state, or the private control file.
  & icacls.exe $root /grant "*${sid}:(RX)" | Out-Null
  if($LASTEXITCODE -ne 0){throw "fixture root ACL failed"}
  & icacls.exe $stage /grant "*${sid}:(OI)(CI)(RX)" | Out-Null
  if($LASTEXITCODE -ne 0){throw "fixture runtime ACL failed"}
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
  $listener.Start()
  $port = ([Net.IPEndPoint]$listener.LocalEndpoint).Port
  $env:DUYA_SANDBOX_PARENT_SENTINEL = "fixture-only"
  & $node $probe control $secret $port
  if($LASTEXITCODE -ne 0){throw "unrestricted positive control failed: $LASTEXITCODE"}
  try {
    $code = [AppContainerBoundaryFixture]::Run($sid,$node,$probe,$secret,$port,$stage,$env:SystemRoot)
  } catch {
    Write-Output ("Original staging launch: "+$_.Exception.InnerException.Message)
    # Same security policy, designated per-container native profile location;
    # only the staged disposable copy changes. Never loosen token or host ACL.
    $profilePath = [AppContainerBoundaryFixture]::ProfileFolder($sid)
    $profileStage = Join-Path $profilePath ("duya-ci-runtime-"+[guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $profileStage | Out-Null
    $nativeNode = Join-Path $profileStage "node.exe"
    $nativeProbe = Join-Path $profileStage "probe.cjs"
    Copy-Item $node $nativeNode
    Copy-Item $probe $nativeProbe
    foreach($file in @($nativeNode,$nativeProbe)) {
      $fileAcl = [Security.AccessControl.FileSecurity]::new()
      $fileAcl.SetOwner($user)
      $fileAcl.SetAccessRuleProtection($true,$false)
      $fileAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,"FullControl","Allow"))
      $fileAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),"ReadAndExecute","Allow"))
      Set-Acl -LiteralPath $file -AclObject $fileAcl
    }
    & $nativeNode $nativeProbe control $secret $port
    if($LASTEXITCODE -ne 0){throw "profile-staged positive control failed: $LASTEXITCODE"}
    $code = [AppContainerBoundaryFixture]::Run($sid,$nativeNode,$nativeProbe,$secret,$port,$profileStage,$env:SystemRoot)
  }
  if($code -ne 0){throw "LPAC boundary fixture failed with exit $code"}
  if([IO.File]::ReadAllText($secret) -ne "fixture-only"){throw "unexpected file modification"}
  Write-Output "PASS: native zero-capability LPAC verified before execution; Node direct file read/write, loopback TCP, child process and parent environment denied."
} finally {
  Remove-Item Env:DUYA_SANDBOX_PARENT_SENTINEL -ErrorAction SilentlyContinue
  if($listener){$listener.Stop()}
  if($created){[AppContainerBoundaryFixture]::RemoveProfile($profile)}
  if(Test-Path -LiteralPath $root){Remove-Item -LiteralPath $root -Recurse -Force}
}
