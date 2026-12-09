# Marketplace acceptance record

Local verification on Fedora. This is not a remote release sign-off. No Kernel, Kernel SDK, Web CSP, or Agent Loop change was needed.

| Workflow | Result and evidence |
| --- | --- |
| Authoring and distribution | Current package manifests under flat `plugins/<id>/` produce the versioned catalog and immutable install descriptors under `dist/catalog/`. The legacy listing and manifest remain for older consumers. Reviewed files are explicit. Catalog reproducibility, hashes and the two-file starter pass; unapproved or unrelated files do not enter an install. |
| Desktop discovery and details | Real Electron loaded the current local catalog, filtered by contribution, opened in-page details with the actual Markdown README, denied installing a legacy entry, installed a current package, and removed a disabled skill from new-session mounts. README renders inertly: no active external elements or publisher trust claims. |
| Terminal install | Real Fedora PTY browsed and confirmed installation. The CLI saw the same installation, and a fresh local Kernel session received the skill directory read-only. |
| Presentations | Actual installed 0.4.0 bundle, generated PPTX pages, paging, a subsequent revision and teardown in Electron and Chrome. Chrome also exercised automatic refresh using a test-injected read-only directory handle with real artifact bytes. Snapshot import is the fallback when the native folder picker/handle is unavailable. |
| Removed plug-in | Conductor Canvas was removed from the current and legacy catalogs. It is outside this release; existing user data was not touched. |
| Independent checkout | Workspace typecheck passed in a detached checkout. 85 focused tests passed in that checkout when supplied with the existing Fedora Kernel binary for the raw-session integration test. Unrelated local modifications were not used for those tests. |
| Public source | Client changes merged in [Duya #702](https://github.com/lava-chen/duya/pull/702), and the six-package catalog merged in [Marketplace #6](https://github.com/duya-ai/duya-marketplace/pull/6). This is not a new packaged Desktop/CLI release. |

## Reproduce the product UI checks

Build Desktop and Web in the intended Duya checkout and use a local Marketplace checkout. The tests create disposable Kernel roots, render real fixtures, and use simulated model responses only to create a Coding session.

```sh
npm run -w @duya/desktop build
npm run -w @duya/web build
node apps/desktop/scripts/smoke-marketplace.mjs ../duya-marketplace/marketplace-v2.json
node apps/desktop/scripts/smoke-presentations.mjs ../duya-marketplace
python3 apps/cli/scripts/marketplace-smoke.py ../duya-marketplace/marketplace-v2.json
```

## Curated six-package catalog

The current index has Documents, PDF, Presentations, Spreadsheets, GitHub, and Workbench themes. GitHub is a connector-only package; GitHub account authorization is separate from package installation. The theme pack adds three selectable Workbench palettes and does not need scripts or grants.

- **Desktop:** local catalog installation, full README, GitHub connector and PDF skill mount, each of the three colors and reset were checked on real Electron.
- **Web:** the exact same manifest schema is checked by the same-origin catalog endpoint. Live Chrome browses without a running Kernel; no installation is granted.
- **TUI/CLI:** the shared catalog lists six installable packages. Fedora PTY checks browse, search, detail, confirmation and real read-only skill mounts. A separate Coding test verifies the enabled skill reaches model context and can be read, while a new disabled session cannot see it.

Remote review must keep deployment distinct from code verification. A PR branch is not the default public catalog; the official Web endpoint follows the Marketplace repository's default branch.
