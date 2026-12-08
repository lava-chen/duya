# Workbench plug-in pilot

This is the unprivileged, declarative pilot, not an SDK for executing third-party React or JavaScript.

**One author-facing declaration.** The existing plug-in manifest points to `contributes.ui.entry`. The entry contains one inert `<script type="application/json" id="duya-workbench-ui">` block (see `packages/plugin/tests/fixtures/workbench-demo`). It declares a version, a list of `id / point / title / text` views, and optional hexadecimal color tokens. The manifest points to the entry; the entry is not evaluated. This uses the existing authorized `config.plugins.list/open` transport, which does not expose the full manifest to ProductHost. The transport choice is provisional; it is not a second plug-in manifest or a parallel registry.

**Registration path.** ProductHost filters the installed/enabled inventory, opens bounded unprivileged entries, parses the declaration and filters against the active Harness's published points. Coding opts into `workbench.panel/v1` and `workbench.sidebar/v1` and maps these to the existing panel, Rail and sidebar registration calls. Other Harnesses can choose different placements or opt out entirely. Files, Review and native extensions continue using the same Coding Registry; no third-party frame gets React props, trusted Host methods or a session identifier. The only new public types used by a Harness are the small opening declaration on `AgentUiPlugin` and the prepared views on `HostContext`; plugin authors need neither TypeScript API.

**Isolation and cleanup.** Views are regenerated as escaped, static iframe documents with an empty sandbox, no bridge, no scripts, no resource grants, and a restrictive child CSP. ProductHost never injects plugin CSS into the shell: theme contributions are filtered by the existing Design Token allowlist, only for an opted-in Harness, with plug-in IDs ordering precedence deterministically. Safe UI disables installed contributions. On session change each mount gets a fresh iframe; on disable, host/route change or failed load no old view is retained, and Coding closes any orphaned plug-in drawer. The inventory probe is bounded to the first 24 eligible IDs; each entry resolves independently so a slow load does not block a different plugin. This is not a production-scale discovery index.


**Verification.** From the repository root, build Desktop and Web, then run:

```sh
DUYA_SMOKE_MODE=coding-dev DUYA_SMOKE_HEADLESS=1 \
DUYA_SMOKE_WORKBENCH_EXTENSION=1 DUYA_SMOKE_WORKBENCH_WEB=1 \
node apps/desktop/scripts/smoke-shell.mjs
```

The fixture uses a temporary Kernel data directory. Electron and Chrome verify the same installed declaration, actual panel and sidebar text, sandbox attributes, and computed accent; Electron checks teardown and restoration of the original theme. Focused tests additionally cover malformed/permissioned declarations, a stale load completing after disable, session changes, independent load failures.

## Consumer migration gates

- **PPT:** Keep the current skill usable without a graphical Host. The probe in `docs/artifact-preview-step0.md` proved isolated binary delivery from a trusted publisher, not real Skill publication. The next real milestone is an authorized, artifact-scoped publication/read contract plus revision validation and cleanup, not permanent attachment snapshots or Host format conversion. Then bind a read-only renderer to the same registered surface. Do not substitute a static label for slide preview.
- **Canvas:** The legacy Conductor editor relies on its old Mini App bind/invoke adapter and mutable Canvas capabilities (including editing and capture). It cannot be loaded under this zero-permission contract without dropping functionality. First attach a read-only Canvas snapshot to the same artifact boundary; evaluate editing separately with explicit data/version scope, or choose a standalone Harness if Canvas owns the primary workflow. Do not reinstall the old bridge.
