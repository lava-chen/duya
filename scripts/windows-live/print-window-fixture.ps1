# Windows-only OS smoke. Captures only a window created here. No input injection,
# third-party windows, disk images, or production Windows Graphics Capture claim.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
if (-not ('DuyaWindowFixtureNative' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DuyaWindowFixtureNative {
    [DllImport("user32.dll", SetLastError=true)]
    public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hwnd);
}
'@
}

function Read-SyntheticWindow([System.Windows.Forms.Form] $form) {
    $bmp = New-Object System.Drawing.Bitmap ($form.Width),($form.Height)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $dc = $gfx.GetHdc()
        try { $ok = [DuyaWindowFixtureNative]::PrintWindow($form.Handle, $dc, 2) }
        finally { $gfx.ReleaseHdc($dc) }
        if (-not $ok) { throw 'PrintWindow rejected owned fixture' }
        return $bmp.GetPixel([int]($bmp.Width / 2), [int]($bmp.Height / 2)).ToArgb()
    } finally { $gfx.Dispose(); $bmp.Dispose() }
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Duya Live - synthetic window test'
$form.ClientSize = New-Object System.Drawing.Size 420,240
$form.StartPosition = 'CenterScreen'
$form.BackColor = [System.Drawing.Color]::FromArgb(215,45,52)
try {
    $form.Show()
    [System.Windows.Forms.Application]::DoEvents()
    $hwnd = $form.Handle
    $first = Read-SyntheticWindow $form
    $form.BackColor = [System.Drawing.Color]::FromArgb(36,92,218)
    $form.Refresh()
    [System.Windows.Forms.Application]::DoEvents()
    $second = Read-SyntheticWindow $form
    if ($first -ne [System.Drawing.Color]::FromArgb(215,45,52).ToArgb() -or
        $second -ne [System.Drawing.Color]::FromArgb(36,92,218).ToArgb()) {
        throw ('Owned window did not yield the two known pixel states: {0:x8} {1:x8}' -f $first,$second)
    }
} finally {
    $form.Close()
    $form.Dispose()
    [System.Windows.Forms.Application]::DoEvents()
}
if ([DuyaWindowFixtureNative]::IsWindow($hwnd)) { throw 'Fixture window unexpectedly survived cleanup' }
Write-Output ('PASS: real owned HWND native PrintWindow: red {0:x8} -> blue {1:x8}; HWND destroyed; no third-party window, no input events.' -f $first,$second)
