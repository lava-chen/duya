# Desktop, TUI, and Web

All three clients use the Rust Kernel. They do not automatically see the same sessions if they point at different daemons or data directories. A Coding session needs a registered Coding Harness and a working model provider on the connected Kernel.

| Client | Local start | Kernel connection |
| --- | --- | --- |
| TUI | `npm run build:cli`, then `npm run dev:tui` | Starts or reuses a local daemon through a Unix socket. |
| Desktop | `npm run electron:dev` | Starts an embedded Kernel or attaches to a compatible protected endpoint. |
| Web | `npm run build:web`, then `npm run web-app` | Serves the UI on loopback; connects to a separately running authenticated Kernel. |

Build the daemon first with `npm run kernel:build`. The commands assume the [Quickstart](quickstart.md) prerequisites.

## Desktop

1. If the Electron binary is missing, run `node node_modules/electron/install.js` from the repository root.
2. Run `npm run electron:dev`. If the binary cannot be found, set `DUYA_KERNEL_BIN` to the absolute path of the matching `duya-kerneld`.
3. In **Settings → Models & providers**, choose **Add model** when supported by the current host. Select the provider and model. If the dialog offers **Test connection**, verify the key before saving. Configure provider sign-in in the TUI if the Desktop host cannot add the account.
4. Open the Coding Harness and start a session for a workspace. Keep the default approval behavior until you have checked the session's scope.

When Desktop launches a Kernel, it owns that process; quitting the app can stop its jobs. When Desktop attaches to an external Kernel, closing the app does not stop that external daemon. See [what survives a disconnect](coding-tasks.md#what-survives-a-disconnect).

## TUI

### Release packages

The previous CLI preview has been retired; its installer and download links
no longer resolve. Until the first stable Kernel-native CLI release is
available, follow the [source quickstart](quickstart.md).

Once a stable `cli/v*` release is available, run the [CLI installer](../apps/cli/install.sh)
from that release's checkout, then run `duya` from your project directory. The
archive supplies Node.js, `duya-kerneld`, and the Coding Harness. It does not
require npm, Cargo, or a source checkout at runtime. Configure a model with
`/login` and `/model`; model credentials are not part of the package.

Run **Stage CLI release candidate** manually or on a pull request to verify a
candidate without publishing. For x64 and arm64 on Linux and macOS, it runs the
public install script with local candidate bytes and their checksum, completes
one TUI turn using a local fixture model, and verifies recovery after a forced
Kernel restart. The workflow stages each tested archive with a checksum and
source/run manifest, then verifies that all four candidates came from the same
commit and workflow attempt. Rerun the whole workflow rather than combining
successful jobs from different attempts.

GitHub Actions artifacts are temporary test evidence, not public downloads.
Pushing a `cli/v*` tag does not create a Release in this workflow. The public
installer still requires an independently approved stable release with matching
assets and checksums. Windows is not covered by this release staging workflow.

### Commands

- `←` from an empty composer, or `/sessions`, opens the session overview. Use `←/→` to filter by enabled Harness, `↑/↓` and Enter to resume, or `n` to create a session under the selected Harness. `/new` starts another session with the active Harness. Host must still be explicitly confirmed.
- On Linux, `/new auto` starts from a Git export of committed HEAD in a dedicated container workspace. Set the [trusted local image](execution-security.md#auto-isolated-source-and-an-oci-job) first.
- On Linux, `/new dev` starts a writable workspace with brokered access to public npm, PyPI, and Cargo registries. See [local dev egress](execution-security.md#local-dev-egress) for the DNS requirements.
- `/new inspect` keeps the current environment and workspace but selects the read-only profile. It drops inherited write and direct-network exceptions; the default process can read the workspace and system runtime, write scratch, and cannot connect to the network. Structured operations still follow their own Kernel authorization.
- `/new host` displays the no-sandbox warning. Only `/new host CONFIRM` creates that session. Side effects still require operation approval.
- In an auto session, `/auto review` opens the diff. Only an explicit approval can apply the reviewed patch; applying leaves unstaged changes, not a Git commit. See the [review workflow](execution-security.md#review-patch-and-apply).

- Type `/` to browse actions. `/login` configures a provider. In a Coding session, `/model` lists saved profiles first, or use `/model <profile-id-or-model>` to switch directly. Switch while idle. The selection belongs to the session and does not change the default for new sessions. Use `/model default` to return to the configured default.
- An available catalog model uses the configured provider account and switches on Enter, without manual profile registration or reopening the TUI. Use an explicit saved profile for custom endpoints or to choose a specific account. Local endpoints such as Strata still need their inference server running. Use `/model effort` to adjust reasoning effort.
- `/switch <session ID>` switches to an existing session or known child. Use the full Actor ID when a prefix is ambiguous.
- `npm run dev:tui -- --inline` starts the TUI with native terminal scrollback.
- For one prompt without opening the TUI, use `node apps/cli/dist/index.js run --prompt "Reply with Ready." --print`; use `--json` instead for event output. These flags do not turn pending approvals into approvals.

### Third-party Harness session

Use `duya agent list` to see registered Harness names. Start a session for an
active Harness with:

```sh
duya session new --harness <registered-name> --cwd <workspace>
duya session show <actor-id>
```

The session uses that Harness's own protocol and granted capabilities. An
inactive or unknown name fails instead of falling back to Coding. This command
creates the session and returns its Actor ID. Alternatively, use
`duya tui --harness <registered-name>` or select it in the TUI session overview. Trusted plugin manifests may contribute a specialized TUI view and
commands. The shell owns shared actions such as `/new`, `/model`, and
`/sessions`; a protocol without an interactive adapter gets a read-only
fallback timeline. Model switching requires support from the active Harness.
`duya run` remains the non-interactive Coding entry point. After changing contract bindings, open a fresh session before
continuing a delegated task.

### Project memory (experimental)

[Project memory](project-memory.md) is off by default. An explicitly
authorized foreground Coding run can read approved memory, and a CLI or TUI
controller can check the opt-in Auto-Dreaming policy. Desktop and Web do not
yet expose that scheduler or its review status.

## Web

For a local source preview, start the current CLI/TUI with a working model and leave it open. When the CLI starts a new shared daemon, it publishes an owner-only endpoint descriptor, `kernel-endpoint.json`, under `DUYA_DATA_DIR` (default `~/.duya`). Use a protected Kernel started by the same user. Reusing an existing Unix-socket-only daemon does not add a WebSocket endpoint to it.

1. In another shell, run `npm run build:web` and `npm run web-app`.
2. Open `http://127.0.0.1:5174` (`DUYA_WEB_PORT` overrides the port).
3. Open **Settings → Kernel → External Kernel → Configure**. Enter the protected local WebSocket address and connection token. For a CLI-managed daemon, these are the `wsUrl` and `token` fields of the owner-only descriptor. Do not paste the token into prompts, logs, or issue reports.
4. Verify that the app shows **Kernel connected**, then open Coding. If only the connection works, confirm that the target Kernel has the Coding Harness and a usable model profile.

The static server is not a Kernel launcher, credential proxy, or remote multi-user gateway. Keep this workflow on loopback.
