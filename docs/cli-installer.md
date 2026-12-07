# CLI installer

The standalone package bundles the CLI/TUI, Coding Agent, Node.js and the Duya Kernel. It supports Linux and macOS on x64 and arm64. No sudo or shell profile edits are needed.

| Goal | Options |
| --- | --- |
| Install a specific release | `sh install.sh --version VERSION` |
| Keep an existing Duya installation | `sh install.sh --preview --version VERSION` |
| Inspect paths without writes or downloads | `sh install.sh --check --preview --version VERSION` |

Preview mode installs `~/.local/bin/duya-preview` and isolates its runtime and state under `~/.duya-preview/`. Start it with `duya-preview tui` (or the full launcher path if that directory is not on PATH). Normal Duya credentials and sessions are not copied. These options are newer than 0.1.0-rc.1; for that release use the custom directories and separate `DUYA_DATA_DIR` documented in its release notes.

Use the installer from a published [GitHub release](https://github.com/lava-chen/duya/releases). In CI, use `curl -fsSL URL -o install.sh && sh install.sh ...` so a failed script download cannot be treated as a successful install. Check the official tag and download URL before running a script.

## Upgrade, rollback and uninstall

- `duya upgrade --version VERSION` or `duya-preview upgrade --version VERSION` stays in the same installation. Normal mode can default to stable; preview mode always requires an explicit version.
- `duya rollback VERSION` or `duya-preview rollback VERSION` activates a cached version without network access. Stop and close active Duya sessions first, and back up state before downgrading: neither rollback nor reinstall migrates session data backwards. Older bundles may not support the newer upgrade subcommands; use a newer installer to activate another version in that case.
- `duya uninstall` or `duya-preview uninstall` removes only its managed command and activation. It deliberately keeps user data, configuration, and cached runtime directories, and does not terminate running agents.
- The installer checks ownership before downloading, verifies SHA-256, and probes the CLI and Kernel executables before switching versions. If a terminated installer leaves a lock, check the path and PID in the error; remove it only once the installer is no longer running.
