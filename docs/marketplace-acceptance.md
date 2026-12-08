# Marketplace acceptance record

Local verification on Fedora. This is not a remote release sign-off. No Kernel, Kernel SDK, Web CSP, or Agent Loop change was needed.

| Workflow | Result and evidence |
| --- | --- |
| Authoring and distribution | Current package manifests under flat `plugins/<id>/` produce the v1 catalog and immutable install descriptors under `dist/catalog/`. The legacy listing and manifest remain for older consumers. Reviewed files are explicit. Catalog reproducibility, hashes and the two-file starter pass; unapproved or unrelated files do not enter an install. |
| Desktop discovery and details | Real Electron loaded the current local catalog, filtered by contribution, opened in-page details with the actual Markdown README, denied installing a legacy entry, installed a current package, and removed a disabled skill from new-session mounts. README renders inertly: no active external elements or publisher trust claims. |
| Terminal install | Real Fedora PTY browsed and confirmed installation. The CLI saw the same installation, and a fresh local Kernel session received the skill directory read-only. |
| Presentations | Actual installed 0.4.0 bundle, generated PPTX pages, paging, a subsequent revision and teardown in Electron and Chrome. Chrome also exercised automatic refresh using a test-injected read-only directory handle with real artifact bytes. Snapshot import is the fallback when the native folder picker/handle is unavailable. |
| Canvas editor and save | The original editor, its scoped MessagePort and the real Canvas backend passed a sandboxed Chrome fixture: edit plain text, persist, reopen, no change to another document. Revision conflicts, revocation and unsupported operations are tested. This is a fixture, not a released ProductHost mount. |
| Independent checkout | Workspace typecheck passed in a detached checkout. 85 focused tests passed in that checkout when supplied with the existing Fedora Kernel binary for the raw-session integration test. Unrelated local modifications were not used for those tests. |
| Public release | Not pushed. The Marketplace workflow is defined and its component checks were run locally; remote GitHub CI has not run for these commits. |

## Reproduce the product UI checks

Build Desktop and Web in the intended Duya checkout and use a local Marketplace checkout. The tests create disposable Kernel roots, render real fixtures, and use simulated model responses only to create a Coding session.

```sh
npm run -w @duya/desktop build
npm run -w @duya/web build
node apps/desktop/scripts/smoke-marketplace.mjs ../duya-marketplace/marketplace-v1.json
node apps/desktop/scripts/smoke-presentations.mjs ../duya-marketplace
python3 apps/cli/scripts/marketplace-smoke.py ../duya-marketplace/marketplace-v1.json
```

## Outstanding production gate: Canvas

The current product can mount the sandboxed declarative extension, including the Presentation viewer. It does not activate the Canvas executable bundle in that mount. Its generic static Web policy does not execute installed HTML script bundles; the legacy session bridge must not substitute for a document capability. The standalone Canvas smoke uses an isolated test asset server and an explicitly selected document, neither of which constitutes platform installation.

Next acceptance must show all of these together: install/enable a reviewed Canvas bundle; serve its checked assets to an opaque frame without widening product CSP or reviving the Mini App bridge; let the Host bind one explicitly selected document to the verified port; edit, save and reopen inside the normal workbench Registry; and deny writes after permission is revoked or the panel closes, except a valid save already dispatched. No arbitrary workspace, provider settings, general tools, or document paths should reach the editor. Keep other Canvas features explicitly disabled until individually supported.
