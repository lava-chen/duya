# Duya release history

## Current: Kernel workbench

The current source runs the product clients against `duya-kerneld`. These
source milestones are not release tags:

| Change | Commit |
| --- | --- |
| Retired the legacy desktop UI | [65381a47a](https://github.com/lava-chen/duya/commit/65381a47a) |
| Rebuilt the Electron shell around the Kernel | [c4b8bca22](https://github.com/lava-chen/duya/commit/c4b8bca22) |
| Shared the product shell between Desktop and Web | [962fc9132](https://github.com/lava-chen/duya/commit/962fc9132) |
| Split out standalone Kernel SDKs | [ebf980a76](https://github.com/lava-chen/duya/commit/ebf980a76) |
| Moved agent policy into Coding, leaving thin hosts | [9bfb5967d](https://github.com/lava-chen/duya/commit/9bfb5967d) |

Use the [source quickstart](quickstart.md) to try the current workbench.
The [December master audit](master-changes-2026-12-07.md) records the
newer execution, packaging, delegation, cache and Dreaming changes and
links to the source milestones.
Desktop, CLI and Web release workflows use `desktop/v*`, `cli/v*` and `web/v*`.
A build workflow and a previously published installer are not evidence that a new
release exists. Verify the new installation on a clean machine with a compatible
Kernel before replacing any default download link.

## Kernel-native CLI preview

- [CLI 0.1.0-rc.1](https://github.com/lava-chen/duya/releases/tag/cli%2Fv0.1.0-rc.1) is an opt-in prerelease
  for Linux and macOS (x64 and arm64), with bundled Node.js, Kernel, and Coding runtime.
  It does not replace the default stable download or publish Desktop, Web, or SDK packages.
  See [isolated preview installation](clients.md#release-packages).

## Legacy archive: unscoped v0.x downloads

The [previous GitHub releases](https://github.com/lava-chen/duya/releases)
(including [v0.8.1](https://github.com/lava-chen/duya/releases/tag/v0.8.1))
predate the Kernel workbench. They remain available for existing installs and
historical reference. Don't use them to evaluate the current source or assume
that their configurations, data, or plug-in APIs can be upgraded in place.
