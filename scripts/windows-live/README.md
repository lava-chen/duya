# Windows Live fixture

On Windows in an interactive user session, run `pwsh -File scripts/windows-live/print-window-fixture.ps1`. Its own temporary window changes from a known red to a known blue. The probe reads only that HWND through Win32 PrintWindow, checks both pixels, and verifies that the window handle was destroyed. No image is saved; no keyboard/mouse input is injected.

This is a native OS and test-fixture check, not the Duya Windows capture or executor implementation. It does not use Windows Graphics Capture; the actual supported-app path should use Windows Graphics Capture with a system-selected window, then close on revocation, with independent preemption before input is enabled. The PowerShell WGC availability query returned Access Denied in the tested process; that is not evidence the device lacks WGC.

The provider's separate integration probes live in `agents/live/native/desktop-provider/tests/windows_readiness.rs`. They check that an unsupported Windows daemon does not touch transport paths, and that the Windows named-pipe fixture invokes the real perception protocol handler and rejects an invalid session before sending a frame.

## 2026-12-16: WIN11-US verified

- The interactive Win32 fixture read the two expected colors and closed the HWND. This is not a WGC or Duya Live capture result.
- Binaries were built on Fedora for `x86_64-pc-windows-gnullvm` via verified LLVM-MinGW, then checked against the same ZIP SHA-256 after transfer. On Windows, the real Rust `local_pipe_rejects_unknown_session_before_perception` test passed.
- Invoking the actual daemon directly from PowerShell, the equivalent CLI sentinel test passed: exit 1, `UNSUPPORTED_TRANSPORT`, sentinel unchanged, and no perception file created. This is a PowerShell reimplementation of the assertion, not the Cargo integration test with the Linux build path embedded.
- No Windows toolchain install, user-window capture, keyboard/mouse injection, or production provider mount.
