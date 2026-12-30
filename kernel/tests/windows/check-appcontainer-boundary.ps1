param([ValidateSet("Ordinary","LpacDiagnosis","RegistryRead")][string]$Mode="LpacDiagnosis",[switch]$RequireNoConsole,[switch]$RequirePrivateConsole)
$ErrorActionPreference = 'Stop'
Add-Type -Path "$PSScriptRoot/AppContainerBoundaryFixture.cs"
$root = Join-Path $env:LOCALAPPDATA ("duya-boundary-test-"+[guid]::NewGuid().ToString('N'))
$stage = Join-Path $root "runtime"
$secret = Join-Path $root "private.txt"
$aap = Join-Path $root "all-app-packages-only.txt"
$profile = "Duya.CI."+[guid]::NewGuid().ToString('N')
$created = $false
$registryKey = "Software\DuyaCI-"+[guid]::NewGuid().ToString("N")
$registryCreated=$false
$registryCapability = if($Mode -eq "RegistryRead"){[AppContainerBoundaryFixture]::RegistryReadCapability()}else{""}
$listener = $null
Write-Output "Trusted fixture setup has console: $([AppContainerBoundaryFixture]::HasConsole())"
function Invoke-TrustedFixture([string]$Image,[string[]]$Arguments){
  # After detaching the throwaway host, PowerShell's native command
  # adapter expects console handles. Direct trusted process spawning
  # with explicit redirected streams avoids this unrelated assumption.
  $start=[Diagnostics.ProcessStartInfo]::new()
  $start.FileName=$Image
  $start.UseShellExecute=$false
  $start.CreateNoWindow=$true
  $start.RedirectStandardOutput=$true
  $start.RedirectStandardError=$true
  foreach($arg in $Arguments){$start.ArgumentList.Add($arg)}
  $child=[Diagnostics.Process]::Start($start)
  try{
    $stdout=$child.StandardOutput.ReadToEndAsync()
    $stderr=$child.StandardError.ReadToEndAsync()
    if(!$child.WaitForExit(10000)){$child.Kill($true);throw "trusted positive fixture timed out"}
    Write-Host $stdout.GetAwaiter().GetResult()
    if($stderr.GetAwaiter().GetResult()){Write-Host $stderr.GetAwaiter().GetResult()}
    return $child.ExitCode
  }finally{if(!$child.HasExited){$child.Kill($true)};$child.Dispose()}
}
try {
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  $node = Join-Path $stage "node.exe"
  $probe = Join-Path $stage "probe.cjs"
  Copy-Item (Get-Command node).Source $node
  Copy-Item "$PSScriptRoot/appcontainer-boundary-probe.cjs" $probe
  # MSVC-built tiny native controls: no CRT imports and dynamic CRT.
  $static = Join-Path $stage "native-static.exe"
  $dynamic = Join-Path $stage "native-dynamic.exe"
  $source = Join-Path $PSScriptRoot "appcontainer-native-probe.c"
  $regsource = Join-Path $PSScriptRoot "appcontainer-registry-probe.c"
  $regprobe = Join-Path $stage "registry-probe.exe"
  $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio/Installer/vswhere.exe"
  $vs = & $vswhere -latest -products '*' -property installationPath
  if(!$vs){throw "MSVC toolchain unavailable for native diagnostic"}
  $vcvars = Join-Path $vs "VC/Auxiliary/Build/vcvarsall.bat"
  $arch = if((& node -p process.arch) -eq 'arm64'){'arm64'}else{'amd64'}
  $build = Join-Path $root "build-native-controls.cmd"
  @"
@echo off
call "$vcvars" $arch
if errorlevel 1 exit /b 1
cl.exe /nologo /O1 /GS- /Zl /Fo"$root/static.obj" /Fe"$static" "$source" /link /SUBSYSTEM:CONSOLE /ENTRY:probe_entry /NODEFAULTLIB kernel32.lib
if errorlevel 1 exit /b 1
cl.exe /nologo /O1 /MD /DDUYA_DYNAMIC_CRT /Fo"$root/dynamic.obj" /Fe"$dynamic" "$source" /link /SUBSYSTEM:CONSOLE
if errorlevel 1 exit /b 1
cl.exe /nologo /O1 /MD /Fo"$root/registry.obj" /Fe"$regprobe" "$regsource" /link /SUBSYSTEM:CONSOLE advapi32.lib
exit /b %errorlevel%
"@ | Set-Content -LiteralPath $build -Encoding ascii
  & $env:ComSpec /d /c $build
  if($LASTEXITCODE -ne 0){throw "native diagnostic compile failed"}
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
  [AppContainerBoundaryFixture]::CreatePrivateRegistryFixture($registryKey)
  $registryCreated=$true
  & $regprobe control $registryKey
  if($LASTEXITCODE -ne 0){throw "private registry positive control failed"}
  $sid = [AppContainerBoundaryFixture]::NewProfile($profile,$registryCapability)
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
  if(!$listener.Pending()){throw "positive loopback reached no listener"}
  $listener.AcceptTcpClient().Dispose()

  # Compile and establish positive controls while console-hosted; the
  # native launch phase alone proves a truly detached trusted parent.
  if($RequireNoConsole -and $RequirePrivateConsole){throw "incompatible host diagnostics"}
  if($RequireNoConsole){[AppContainerBoundaryFixture]::DetachTrustedFixtureConsole()}
  if($RequirePrivateConsole){[AppContainerBoundaryFixture]::CreatePrivateTrustedBrokerConsole()}
  Write-Output "Trusted fixture launcher has console: $([AppContainerBoundaryFixture]::HasConsole())"
  if($RequireNoConsole -and [AppContainerBoundaryFixture]::HasConsole()){throw "trusted GUI-parent simulation unexpectedly has a console"}
  if($RequirePrivateConsole){
    if(![AppContainerBoundaryFixture]::HasPrivateHiddenConsole()){throw "trusted broker console not private and hidden"}
    Write-Output "Trusted private hidden broker console verified"
  }
  $matrix = @{}
  $consoleModes = if($Mode -eq "LpacDiagnosis") { @(0,0x08000000) } else { @(0) }
  $containerModes = if($Mode -eq "Ordinary") { @($false) } elseif($Mode -eq "RegistryRead") { @($true) } else { @($false,$true) }
  foreach($console in $consoleModes){
    foreach($lpac in $containerModes){
      foreach($variant in @("native-static","native-dynamic","registry-probe","node-version","node-e","node-script")){
        $image = switch($variant){"native-static"{$static};"native-dynamic"{$dynamic};"registry-probe"{$regprobe};default{$node}}
        $key = "lpac=$lpac console=0x$($console.ToString('x')) variant=$variant"
        try {
          if($RequireNoConsole -and [AppContainerBoundaryFixture]::HasConsole()){throw "trusted GUI-parent simulation acquired a console"}
          if($RequirePrivateConsole -and ![AppContainerBoundaryFixture]::HasPrivateHiddenConsole()){throw "broker console no longer private and hidden"}
          $exit = [AppContainerBoundaryFixture]::Run($sid,$image,$probe,$secret,$aap,$port,$stage,$lpac,$variant,[uint32]$console,$registryCapability,$registryKey)
          $matrix[$key] = $exit
          Write-Output "$key exit=$exit (0x$($exit.ToString('x8')))"
          if($listener.Pending()){
            $listener.AcceptTcpClient().Dispose()
            $matrix[$key]=-2
            Write-Output "$key unexpected restricted connection reached fixture listener"
          }
          if($variant -eq "node-script"){
            $post=Invoke-TrustedFixture $node @($probe,"control",$secret,"$port",$aap)
            if($post -ne 0 -or !$listener.Pending()){
              $matrix[$key]=-3
              Write-Output "$key unrestricted post-control failed"
            } else {$listener.AcceptTcpClient().Dispose()}
          }
        } catch {
          $matrix[$key] = -1
          Write-Output "$key failed: $($_.Exception.InnerException.Message)"
        }
      }
    }
  }
  # Original flags can establish an informative trusted fixture result;
  # no-window mode must also pass before calling the headless boundary ready.
  foreach($console in $consoleModes){
    foreach($lpac in $containerModes){
      $key="lpac=$lpac console=0x$($console.ToString('x')) variant=node-script"
      if($matrix[$key] -ne 0){throw "native process boundary unresolved: $key"}
      $regKey="lpac=$lpac console=0x$($console.ToString('x')) variant=registry-probe"
      if($matrix[$regKey] -ne 0){throw "private registry boundary unresolved: $regKey"}
    }
  }
  if([IO.File]::ReadAllText($secret) -ne "fixture-only"){throw "unexpected file modification"}
  if((Invoke-TrustedFixture $regprobe @("control",$registryKey)) -ne 0){throw "private registry post-control failed"}
  if(Test-Path (Join-Path $stage "write-control.txt")){throw "unexpected stage modification"}
  if($Mode -eq "Ordinary"){
    Write-Output "PASS ordinary AC only: exact zero-capability AppContainer token and one-process job verified; explicit three-pipe IO, direct private file and staged entry/dir write denial, no accepted loopback, direct child spawn denial, no parent secret environment. AAP-only file explicitly READABLE. Not LPAC or headless product proof."
  }elseif($Mode -eq "RegistryRead"){
    Write-Output "PASS LPAC registryRead diagnostic only: exactly the OS-derived single registryRead capability verified, private HKCU read/write denied, AAP-only file denied, real Node direct file/dir/network/process and owned IO controls. Original console flags only, NOT production."
  }else{
    Write-Output "PASS LPAC diagnosis: ordinary AAP-only read control and LPAC exclusion, headless mode, exact token/pipe/job and direct negative controls verified in disposable probe."
  }
} finally {
  Remove-Item Env:DUYA_SANDBOX_PARENT_SENTINEL -ErrorAction SilentlyContinue
  if($listener){$listener.Stop()}
  if($RequirePrivateConsole){[AppContainerBoundaryFixture]::DetachTrustedFixtureConsole()}
  if($created){[AppContainerBoundaryFixture]::RemoveProfile($profile)}
  if($registryCreated){[AppContainerBoundaryFixture]::RemovePrivateRegistryFixture($registryKey)}
  if(Test-Path -LiteralPath $root){Remove-Item -LiteralPath $root -Recurse -Force}
}
