# Duya CLI 0.1.0-rc.1

First public preview of the Kernel-native CLI/TUI for Linux and macOS,
on x64 and arm64.
The archive bundles the Duya CLI, Coding Agent, Node.js runtime, and
`duya-kerneld`. Configure a model provider before starting a session.

## Install a preview explicitly

```sh
curl -fsSLo install-duya.sh https://raw.githubusercontent.com/lava-chen/duya/cli/v0.1.0-rc.1/apps/cli/install.sh
sh install-duya.sh --version 0.1.0-rc.1
duya --version
```

Use `--install-dir` and `--bin-dir` to keep this preview next to an existing
installation. The installer verifies the archive against the release's
`SHA256SUMS`. This preview is not selected by the default stable installer.

Desktop, Web, and Windows are not included. Linux-only execution profiles
that require bubblewrap or the OCI backend are not available on macOS. Do not assume in-place data
migration from the older TypeScript Host releases; back up existing data
and use a separate install and data directory when trying this preview.
For runtime isolation details, see [Execution Security](https://github.com/lava-chen/duya/blob/cli/v0.1.0-rc.1/docs/execution-security.md).
