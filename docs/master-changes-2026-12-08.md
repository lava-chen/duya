# Duya source update: December 8, 2026

This is a source update, not a new packaged Desktop, CLI, or Web release.

| Area | What changed on the default branches |
| --- | --- |
| Coding | Workspace search and file-change safeguards improved. The composer and Notebook improvements went in together. See [Coding usage](coding-tasks.md) and the [Notebook guide](../agents/notebook/README.md). |
| Coordinator | Coordinator now composes the Coding runtime through opt-in hooks for its own project and worker tools, rather than duplicating the agent loop. See [Harness contracts](harness-contracts.md). |
| Plug-in Marketplace | Desktop and TUI can install supported local packages. Web can browse the same catalog without installing. The [official catalog](https://github.com/duya-ai/duya-marketplace) was reduced to six packages, including the GitHub skill and three palettes in the theme pack. Installing the GitHub skill does not authorize an account. |
| UI extensions | Plug-in contributions use the workbench registration and host boundary. Presentation previews use approved derived resources. Canvas is not in the official catalog. See [UI extension guidance](ui-extension-workbench-v1.md) and [Marketplace verification](marketplace-acceptance.md). |

Source references: [Coding tools](https://github.com/lava-chen/duya/commit/3282d6bab), [composer and Notebook](https://github.com/lava-chen/duya/commit/2d61b3281), [Coordinator runtime](https://github.com/lava-chen/duya/commit/9a967aecf), [Duya Marketplace integration](https://github.com/lava-chen/duya/pull/702), [official catalog](https://github.com/duya-ai/duya-marketplace/pull/6).

Browser login for the GitHub account connector and the newer sentence-level Notebook rewrite are not part of this merged update. They require live authorization and writing-quality verification respectively before being described as released. Use the [release history](release-history.md) for the distinction between source and downloads.
