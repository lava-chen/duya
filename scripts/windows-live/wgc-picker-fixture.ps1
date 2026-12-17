# Windows PowerShell 5.1 only. Run preflight by default; use -Interactive from the
# Windows desktop to select the visibly titled synthetic window. No other
# selection starts a capture. Surface pixels are never read, stored, or sent.
param([switch]$Interactive)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime,System.Windows.Forms
$gfx = [Windows.Graphics.Capture.GraphicsCaptureSession,Windows.Graphics,ContentType=WindowsRuntime]
$pickerT = [Windows.Graphics.Capture.GraphicsCapturePicker,Windows.Graphics,ContentType=WindowsRuntime]
$frameT = [Windows.Graphics.Capture.Direct3D11CaptureFramePool,Windows.Graphics,ContentType=WindowsRuntime]
$pixelT = [Windows.Graphics.DirectX.DirectXPixelFormat,Windows.Graphics,ContentType=WindowsRuntime]
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WgcFixtureNative
{
    [ComImport, Guid("3E68D4BD-7135-4D10-8018-9FB6D9F33FA1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IInitializeWithWindow
    {
        void Initialize(IntPtr hwnd);
    }

    [DllImport("d3d11.dll", ExactSpelling = true)]
    private static extern int D3D11CreateDevice(
        IntPtr adapter, int driverType, IntPtr software, uint flags,
        IntPtr featureLevels, uint featureLevelCount, uint sdkVersion,
        out IntPtr device, out int chosenFeatureLevel, IntPtr immediateContext);

    [DllImport("d3d11.dll", ExactSpelling = true)]
    private static extern int CreateDirect3D11DeviceFromDXGIDevice(
        IntPtr dxgiDevice, out IntPtr graphicsDevice);

    public static void SetOwner(object picker, IntPtr hwnd)
    {
        ((IInitializeWithWindow)picker).Initialize(hwnd);
    }


    [DllImport("combase.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int WindowsCreateString(string text, uint len, out IntPtr value);
    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int WindowsDeleteString(IntPtr value);
    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int RoGetActivationFactory(IntPtr classId, ref Guid iid, out IntPtr factory);

    [StructLayout(LayoutKind.Sequential)]
    private struct Size { public int Width, Height; }
    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    private delegate int CreateFreeThreaded(IntPtr self, IntPtr device, int format, int count, Size size, out IntPtr pool);

    public static object NewFramePool(int width, int height)
    {
        var name = "Windows.Graphics.Capture.Direct3D11CaptureFramePool";
        IntPtr dev = IntPtr.Zero, factory = IntPtr.Zero, pool = IntPtr.Zero, h = IntPtr.Zero;
        try
        {
            dev = CreateDevice();
            Marshal.ThrowExceptionForHR(WindowsCreateString(name, (uint)name.Length, out h));
            Guid iid = new Guid("589B103F-6BBC-5DF5-A991-02E28B3B66D5");
            Marshal.ThrowExceptionForHR(RoGetActivationFactory(h, ref iid, out factory));
            var vtable = Marshal.ReadIntPtr(factory);
            var f = (CreateFreeThreaded)Marshal.GetDelegateForFunctionPointer(
                Marshal.ReadIntPtr(vtable, 6 * IntPtr.Size), typeof(CreateFreeThreaded));
            Marshal.ThrowExceptionForHR(f(factory, dev, 87, 2, new Size { Width = width, Height = height }, out pool));
            return Marshal.GetObjectForIUnknown(pool);
        }
        finally
        {
            if (pool != IntPtr.Zero) Marshal.Release(pool);
            if (factory != IntPtr.Zero) Marshal.Release(factory);
            if (h != IntPtr.Zero) WindowsDeleteString(h);
            if (dev != IntPtr.Zero) Marshal.Release(dev);
        }
    }

    private static IntPtr CreateDevice()
    {
        IntPtr device, dxgi = IntPtr.Zero, winrt = IntPtr.Zero;
        int level;
        int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, IntPtr.Zero);
        if (hr < 0)
            hr = D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, IntPtr.Zero);
        Marshal.ThrowExceptionForHR(hr);
        try
        {
            var iid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
            Marshal.ThrowExceptionForHR(Marshal.QueryInterface(device, ref iid, out dxgi));
            Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out winrt));
            IntPtr result = winrt; winrt = IntPtr.Zero; return result;
        }
        finally
        {
            if (winrt != IntPtr.Zero) Marshal.Release(winrt);
            if (dxgi != IntPtr.Zero) Marshal.Release(dxgi);
            Marshal.Release(device);
        }
    }
}
'@

if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
    throw 'Use Windows PowerShell 5.1 with -STA.'
}
if (-not [Windows.Graphics.Capture.GraphicsCaptureSession]::IsSupported()) {
    throw 'Windows Graphics Capture not supported in this session.'
}
function Wait-TestCondition {
    param([scriptblock]$Condition,[int]$Seconds)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        if (& $Condition) { return $true }
        Start-Sleep -Milliseconds 25
    } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
    return $false
}
$owner = [Windows.Forms.Form]::new()
$owner.Text = 'Duya Live QA controller'
$owner.ClientSize = [Drawing.Size]::new(380,80)
$target = $null
$pickOperation = $null
$session = $null
$pool = $null
$closedEvent = $null
$closedName = 'DuyaWgcTargetClosed-' + [Guid]::NewGuid().ToString('n')

try {
$picker = $pickerT::new()
[WgcFixtureNative]::SetOwner($picker,$owner.Handle)
Write-Output 'PICKER_OWNER_BIND=PASS'

if (-not $Interactive) {
    $pool = [WgcFixtureNative]::NewFramePool(320,200)
    if ($null -ne $pool.TryGetNextFrame()) { throw 'Unexpected frame without a capture session.' }
    Write-Output 'WGC_FRAME_POOL_CREATE=PASS EMPTY=True'
    ([IDisposable]$pool).Dispose()
    $pool = $null
    Write-Output 'WGC_FRAME_POOL_CLOSE=PASS'
    return
}
$target = [Windows.Forms.Form]::new()
$target.Text = 'Duya Live QA only ' + [Guid]::NewGuid().ToString('n').Substring(0,8)
$target.ClientSize = [Drawing.Size]::new(320,200)
$target.BackColor = [Drawing.Color]::Crimson
$owner.Show()
$target.Show()
[Windows.Forms.Application]::DoEvents()
Write-Output "Select only '$($target.Text)' in the Windows picker."
$pickOperation = $picker.PickSingleItemAsync()
if (-not (Wait-TestCondition { $pickOperation.Status -ne 'Started' } 90)) { throw 'Picker timed out.' }
if ($pickOperation.Status -eq 'Canceled') { Write-Output 'PICKER_CANCELLED_NO_CAPTURE'; return }
$item = $pickOperation.GetResults()
if ($null -eq $item) { Write-Output 'PICKER_CANCELLED_NO_CAPTURE'; return }
if ($target.IsDisposed -or $item.DisplayName -cne $target.Text) {
    throw 'Selection is not the dedicated synthetic target. Capture was not started.'
}
$size = $item.Size
if ($size.Width -lt 100 -or $size.Height -lt 100 -or $size.Width -gt 2000 -or $size.Height -gt 1500) {
    throw 'Unexpected target dimensions. Capture was not started.'
}
Register-ObjectEvent -InputObject $item -EventName Closed -SourceIdentifier $closedName
$closedEvent = $true
$pool = [WgcFixtureNative]::NewFramePool($size.Width,$size.Height)
$session = $pool.CreateCaptureSession($item)
$session.IsCursorCaptureEnabled = $false
$session.StartCapture()
$gotFrame = Wait-TestCondition {
    $frame = $pool.TryGetNextFrame()
    if ($null -eq $frame) { return $false }
    try {
        if ($frame.ContentSize.Width -ne $size.Width -or $frame.ContentSize.Height -ne $size.Height) {
            throw 'Captured frame dimensions did not match the selected test window.'
        }
        Write-Output "WGC_FRAME_METADATA=$($frame.ContentSize.Width)x$($frame.ContentSize.Height)" | Out-Host
        return $true
    } finally { ([IDisposable]$frame).Dispose() }
} 8
if (-not $gotFrame) { throw 'No frame arrived from the selected test window.' }
$target.Close()
if (-not (Wait-TestCondition { $null -ne (Get-Event -SourceIdentifier $closedName -ErrorAction SilentlyContinue) } 8)) {
    throw 'WGC did not report Closed after test-window destruction.'
}
Write-Output 'WGC_TARGET_CLOSED=PASS'
([IDisposable]$session).Dispose()
$session = $null
([IDisposable]$pool).Dispose()
$pool = $null
Write-Output 'WGC_SESSION_AND_POOL_CLOSED=PASS'
} finally {
    if ($null -ne $pickOperation -and $pickOperation.Status -eq 'Started') { $pickOperation.Cancel() }
    if ($null -ne $session) { ([IDisposable]$session).Dispose() }
    if ($null -ne $pool) { ([IDisposable]$pool).Dispose() }
    if ($null -ne $closedEvent) {
        Unregister-Event -SourceIdentifier $closedName -ErrorAction SilentlyContinue
        Remove-Event -SourceIdentifier $closedName -ErrorAction SilentlyContinue
    }
    if ($null -ne $target) { $target.Dispose() }
    $owner.Dispose()
}
