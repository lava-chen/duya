# Launch trusted fixture host without any console; the sandboxed child
# continues using the original CreateProcess flags and exact three pipe list.
param([ValidateSet("Ordinary","RegistryRead")][string]$Mode="RegistryRead",[switch]$PrivateConsole)
$ErrorActionPreference="Stop"
$start=[Diagnostics.ProcessStartInfo]::new()
$start.FileName=(Get-Process -Id $PID).Path
$start.UseShellExecute=$false
$start.CreateNoWindow=$true
$start.RedirectStandardOutput=$true
$start.RedirectStandardError=$true
$parentMode=if($PrivateConsole){"-RequirePrivateConsole"}else{"-RequireNoConsole"}
foreach($arg in @("-NoProfile","-NonInteractive","-File","$PSScriptRoot/check-appcontainer-boundary.ps1","-Mode",$Mode,$parentMode)){$start.ArgumentList.Add($arg)}
$child=[Diagnostics.Process]::Start($start)
try {
  $stdout=$child.StandardOutput.ReadToEndAsync()
  $stderr=$child.StandardError.ReadToEndAsync()
  if(!$child.WaitForExit(120000)){
    $child.Kill($true)
    throw "trusted no-console diagnostic exceeded time limit"
  }
  Write-Output $stdout.GetAwaiter().GetResult()
  if($stderr.GetAwaiter().GetResult()){Write-Output $stderr.GetAwaiter().GetResult()}
  if($child.ExitCode -ne 0){throw "trusted no-console diagnostic failed: $($child.ExitCode)"}
} finally {
  if(!$child.HasExited){$child.Kill($true)}
  $child.Dispose()
}
