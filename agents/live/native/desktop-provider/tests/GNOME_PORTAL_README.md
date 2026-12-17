# GNOME native PipeWire smoke (no model or desktop control)

Run in GNOME Wayland with the repository’s Electron dependencies and PipeWire / SPA development headers (`pipewire-devel` on Fedora). From the repository root:

```sh
agents/live/native/desktop-provider/tests/run-gnome-portal-capture.sh --authorized-window-selection
```

This opens a small, changing color-card window named **Duya GNOME Test <run id>**. When the real GNOME ScreenCast chooser appears, choose **only** that named window. If it is not shown, cancel. The chooser requests one Window only, not a monitor; selection isn't stored or reused. The fixture doesn't ask for a microphone, RemoteDesktop, or EIS and doesn't inject input. No screenshots, private files, credentials, or provider network calls are part of the test. It won't run in CI or normal `cargo test` without explicit opt-in.

A pass means the test captured two changing fixture frames with their own timestamps, checked the Portal logical and negotiated pixel dimensions, then closed the **actual Portal session** while the worker was still running and verified the worker no longer returned frames or cached cursor/geometry. On the first non-fixture frame it stops without exporting the frame. A timeout or other failure closes the Portal session without automatic retry. This lane is separate from input, model quality, browser, and Windows tests.

## GNOME input readiness: fail-closed gate

This is separate from the window-capture test and intentionally cannot emit
input. It launches the actual Linux desktop provider and an enforced Kernel
in temporary directories, isolates the provider from the desktop Portal bus,
and routes click and type-`hello` requests from the Live Harness with a valid
Kernel grant. Run as the normal GNOME desktop user, without access to input
devices:

```sh
cargo test --offline --manifest-path agents/live/native/desktop-provider/Cargo.toml \
  -j1 --test gnome_input_readiness -- --ignored --nocapture
```

On Fedora GNOME Wayland (2026-12-17), both requests reached the production
provider and returned the exact `CAPABILITY_DENIED` for missing physical
preemption. No Portal session opened and no input was sent. A pass here **is
not** a successful click/type or a physical takeover test.

The combined production RemoteDesktop/ScreenCast path currently requests
`SourceType::Monitor`, not a test-window-only source, and the current GNOME
backend returns an empty structural UI tree. The single-window experience
requires target identity / focus validation and a working takeover signal;
enabling monitor access or skipping the input guard is not an acceptance fix.

### Keyboard and pointer permission only (no capture or injection)

```sh
cargo run --offline --manifest-path agents/live/native/desktop-provider/Cargo.toml \
  --example gnome_input_permission -- --request-once
```

The running GNOME compositor must show the consent UI. The check requires
both device flags in the response, opens and drops the EIS FD without
sending any input, then closes the session. It does not request ScreenCast
or a persistent restore token. An approved grant does not imply physical
takeover is available; the desktop provider still fails closed without it.
