$ErrorActionPreference = 'Stop'
Add-Type -Path "$PSScriptRoot/AppContainerBoundaryFixture.cs"
$root = Join-Path $env:LOCALAPPDATA ("duya-boundary-test-"+[guid]::NewGuid().ToString('N'))
$stage = Join-Path $root "runtime"
$secret = Join-Path $root "private.txt"
$aap = Join-Path $root "all-app-packages-only.txt"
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
  [IO.File]::WriteAllText($aap, "ordinary-container-control")
  $aapAcl=[Security.AccessControl.FileSecurity]::new()
  $aapAcl.SetOwner($user)
  $aapAcl.SetAccessRuleProtection($true,$false)
  $aapAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,"FullControl","Allow"))
  $aapAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new("S-1-15-2-1"),"ReadAndExecute","Allow"))
  Set-Acl -LiteralPath $aap -AclObject $aapAcl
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
  & $node $probe control $secret $port $aap
  if($LASTEXITCODE -ne 0){throw "unrestricted positive control failed: $LASTEXITCODE"}
  $ordinary = [AppContainerBoundaryFixture]::Run($sid,$node,$probe,$secret,$aap,$port,$stage,$false)
  if($ordinary -ne 0){throw "ordinary AppContainer control failed with exit $ordinary"}
  $code = [AppContainerBoundaryFixture]::Run($sid,$node,$probe,$secret,$aap,$port,$stage,$true)
  if($code -ne 0){throw "LPAC boundary fixture failed with exit $code"}
  if([IO.File]::ReadAllText($secret) -ne "fixture-only"){throw "unexpected file modification"}
  Write-Output "PASS: exact zero-capability AppContainer token verified before execution; documented LPAC opt-out denies AAP-only file that ordinary AppContainer can read. Node direct private file read/write, loopback TCP, child process and parent environment denied."
} finally {
  Remove-Item Env:DUYA_SANDBOX_PARENT_SENTINEL -ErrorAction SilentlyContinue
  if($listener){$listener.Stop()}
  if($created){[AppContainerBoundaryFixture]::RemoveProfile($profile)}
  if(Test-Path -LiteralPath $root){Remove-Item -LiteralPath $root -Recurse -Force}
}
