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
The foundation is plain CSS. The scoped Tailwind adapter and iframe loader live
in `@duya/client/host`, which Desktop and Web share. Its xterm selectors apply only within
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

The active workbench uses the shared `SplitPane`, `Panel`, `TabBar`,
`TreeView`, and `EmptyState`. The shell store still owns open tabs and panel
selection; the views receive callbacks. Common renderer extensions adapt journal
entries into `MessageList`, `ThinkingBlock`, `ToolCallCard`, `DiffView`, and
`MarkdownView`. The session stage binds `Composer` to send/steer/stop callbacks,
and Coding uses `AnsiOutput` for read-only tool output; interactive terminal
transport is unchanged. Desktop's `ModelPicker` copies a saved provider profile
into the existing `default` alias and never exposes account credentials.

Use `npm run -w @duya/ui typecheck:foundation` for the portable component set
and `npm run -w @duya/client build` for the live runtime adapters. The package build and
regular typecheck cover active `src`. The former Electron renderer was archived
outside the repository; its legacy subpaths and check are no longer exported.


### Desktop Coding development

`npm run electron:dev` uses the shared local Client bootstrap to register the
bundled Coding harness and local model providers before Electron connects. It
does not start a configured MCP server or create an Actor automatically.
In Plugin Hub open Coding, then choose **New session** and select a workspace.
Only the local development connection gets this action. The new session uses
the same workspace binding and approval grants as the CLI. A valid model
provider account is needed for real model responses.

### Removing the standalone renderer host (handoff)

`@duya/client/host/views` owns browser-safe view contracts, static loader lookup
and opaque iframe props. The Node `@duya/client/host` entry re-exports them, but
the browser uses the narrow subpath so Node drivers stay out of its bundle.
Desktop uses this bridge; the Web file adapter uses its port types.

Before removing the standalone workspace, replace the remaining
`@duya/client/host` references rather than copying its implementation:
- Coding: `agents/coding/src/ui/{index,coding-extension}.tsx` needs a direct
  Coding view over `UiSessionHub` and existing `@duya/ui` components. Keep its
  create/send/approval flow, without using the generic shell or registry.
- Web: `apps/web/src/client/workbench-root.tsx` still boots the old renderer and
  styles. Keep the Kernel connection and file adapter; replace the loader and
  any required activation/sandbox UI at the Web composition layer.
- After both callers are migrated, remove workspace/lock references, Vite
  PostCSS path overrides, obsolete tests (or rewrite them against the new
  entry points) and the package itself. Do not move its CSS or shell engine
  into Client. The suite must still cover a real Coding dev turn.
