param(
  [switch] $Uninstall
)

$ErrorActionPreference = 'Stop'
$source = Invoke-RestMethod 'https://raw.githubusercontent.com/lava-chen/duya/master/apps/cli/install.ps1'
& ([scriptblock]::Create($source)) -Uninstall:$Uninstall
