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
The `desktop/v*` workflow stages macOS and Linux Desktop candidates for review;
it does not create or update a public Release. The separate CLI workflow
also only stages tested candidates, via pull request or manual dispatch; a
`cli/v*` tag by itself does not publish an installer. Web retains its own
`web/v*` release workflow.
A build workflow and a previously published installer are not evidence that a new
release exists. Verify the new installation on a clean machine with a compatible
Kernel before replacing any default download link.

## Retired Kernel-native CLI preview

CLI 0.1.0-rc.1 was an opt-in Linux and macOS preview for x64 and arm64.
It was retired from GitHub ahead of the first stable Kernel-native release.
Build from source using the [quickstart](quickstart.md) in the meantime.

## Kernel SDKs have separate release tracks

| Channel | Source tag | Package or artifact |
| --- | --- | --- |
| npm | `packages/v*` | `@duya-ai/protocol`, `@duya-ai/client-sdk`, `@duya-ai/harness-sdk` |
| crates.io | `kernel/v*` | `duya-protocol`; the same workflow separately produces Kernel binary archives for GitHub |
| PyPI | `python/v*` | [`duya-sdk`](https://pypi.org/project/duya-sdk/) |

A registry package version records a published SDK, not a released Desktop or
CLI build. Internal workspaces like `@duya/ai` and `@duya/desktop` are not
these registry packages. Confirm availability in the registry before advertising
an SDK version; a version in source or a workflow alone is not proof of publication.

## Legacy archive: unscoped v0.x downloads

The unscoped legacy releases predated the Kernel workbench and are no longer
available on GitHub. Their configurations, data, and plug-in APIs cannot
be assumed to migrate in place.

## Retiring old references

Use explicit component tags for current downloads; the repository-wide
`releases/latest` URL can still point to a legacy Desktop release. Keep archived
stable versions and any tag linked by current install instructions. A test-only
tag with no custom release attachments is a cleanup candidate only after checking
inbound references and preserving its exact ref, commit, and any release notes.
A tag, its GitHub Release entry, and a package-registry version are separate
objects; removing one is not a safe substitute for retiring all three.
