# Desktop: a native plug-in shell

Desktop opens to Plugin Hub. The host owns navigation, connection status, global settings,
and a viewport. The bundled Coding plug-in is lazy-loaded from `agents/coding/src/ui`;
it owns workspace selection, session switching, and the composition of generic Agent UI.
Installed HTML views run in an opaque sandbox. The shared UI kit does not import Coding
or Electron in its active Workbench surface. Session management lives in the Client
and is instantiated by the plug-in; shared controls live under `@duya/ui/primitives`.

The five main-process files handle lifecycle, window, menu, Kernel discovery/launch, and
a small named OS bridge. IPC returns a connection endpoint, not Kernel replies or streams.
The renderer connects to the Kernel's authenticated WebSocket. Model profiles and
plug-in preferences go through protected local Kernel RPCs. Models are configured against
provider accounts already provisioned by Duya CLI; credentials are never returned to the UI.

For development: build the workspace Kernel with `npm run kernel:build`, then run
`npm run -w @duya/desktop dev`. Desktop can start a local Kernel when the data directory
has no existing socket. To attach instead, run a protected WebSocket on the existing Kernel
and supply `DUYA_KERNEL_WS_URL` and `DUYA_KERNEL_WS_TOKEN`. Remote addresses require WSS.
`DUYA_KERNEL_BIN` sets the local executable explicitly. The desktop never replaces an
existing Kernel socket or opens an unauthenticated WebSocket for its own session.

No File, Git or PTY channels are exposed by Desktop. Existing Coding sessions can be opened
from the plug-in; initial session creation currently goes through the CLI. Tool panels belong
in Agent UI and should be wired to Kernel-backed capabilities, not the Electron main process.

Run the local Electron smoke with `npm run -w @duya/desktop test:e2e` after
building `duya-kerneld`. It uses a temporary Kernel profile and sandbox fixture.
Model accounts are still provisioned via Duya CLI; this shell edits profiles
and provider overrides against those accounts. Without a bundled platform
Kernel, an installer needs an external protected endpoint or an explicit
`DUYA_KERNEL_BIN`.

### Local Kernel discovery

CLI/TUI still discover the daemon at `$DUYA_DATA_DIR/kernel.sock` (default `~/.duya/kernel.sock`) (or its explicitly
configured socket). The default persistent CLI daemon also opens an authenticated
loopback WebSocket on an ephemeral port and publishes `kernel-endpoint.json` in
its data directory with owner-only permissions. The descriptor contains a local
credential; do not copy, commit, or log it. Desktop health-checks the Unix socket
and checks that the descriptor identifies that same socket before it connects.
Only Desktop-owned daemons are stopped by Desktop. A stale socket is checked and
recovered by kerneld while it holds the data-directory lock.

A daemon already started in UDS-only mode is left running. Once its active work
can be interrupted, stop it through its owner and start the updated CLI/TUI, then
reconnect from Desktop. To preview Desktop without touching the current Kernel,
launch against a separate, empty data directory:

```sh
DUYA_DATA_ROOT="$(mktemp -d)" npm run -w @duya/desktop dev
```

A separately managed endpoint can still be configured under Settings → Kernel.
Local listeners use authenticated `ws://` over loopback; remote connections
require `wss://`.

### Portable UI foundation

Desktop and Web load `@duya/ui/styles.css` before feature styles. The order is
`duya.reset → duya.tokens → duya.primitives → duya.host → duya.plugin → duya.override`.
The foundation is plain CSS; the existing Tailwind workbench remains a scoped
adapter. Its legacy defaults and xterm selectors are applied only within
`WorkbenchSurface`. CSS Modules are preferred for a plug-in's own components.
For exceptional integration selectors, combine `@layer duya.plugin` with the
nearest `[data-duya-plugin="<id>"]` boundary. CSS scoping prevents accidental
leakage; untrusted plug-ins must still run in their sandboxed iframe.

- `@duya/ui/primitives`: Button, Input, Select, Switch and Dialog.
- `@duya/ui/settings`: sidebar, layout, sections, groups and setting rows.
- `@duya/ui/shell`: frame, activity rail, hub and plug-in viewport.
- `@duya/ui/workspace` and `@duya/ui/agent`: portable workbench and agent components.

Use semantic `--duya-*` properties, not legacy palette names, in new surface
styles. Public selectors are `[data-duya-shell]`, `[data-duya-slot="rail"]`,
`"hub"`, `"viewport"`, and `"settings"`, plus `[data-duya-plugin]` for
individual plug-in surfaces. The shell root declares the light/dark theme and
the active plug-in or settings state.

The host can honor a bundled view's declared shell mode and whitelisted colors
while the view is active. Settings and the Hub never inherit that override;
Safe UI in Appearance disables both plug-in theme and layout overrides.
Immersive mode always exposes a return action. There is no arbitrary CSS
loader or host-wide styling permission for external plug-ins in this version.
