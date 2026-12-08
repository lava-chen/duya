# UI extension audit and first extraction

## Baseline and scope

The audit was made against the Fedora `master` worktree at `3282d6b`.
It began with 141 modified tracked paths, 43 untracked paths and an empty
index. Those pre-existing changes include work beyond UI extensions and
were neither reverted nor staged.

Keep the Marketplace catalog/installer, skills and their read-only session
mounts, and the Desktop/Web artifact-delivery probe. The attachment API is
only a way to test transport, not a decision about permanent artifact storage.
Keep the existing files, code review, terminal and settings views. No PPT-only
production registry or artifact store existed to remove. No Kernel, SDK,
agent-loop or package layout changes are needed for this extraction.

## Who owns what today

| Area | Existing path | Finding |
| --- | --- | --- |
| Plugin metadata | `packages/plugin/src/{manifest,plan}.ts` | Describes one UI entry and themes; the activation plan can resolve entries safely. It does not describe where a UI contribution mounts in a harness. CLI uses the disk activation plan; the browser host does not consume that same plan for installed UI entries. |
| Product host | `packages/client/src/browser-host/product-host.tsx`, `sandbox/frame.tsx` | Loads a bundled React `AgentUiPlugin.View` or a standalone sandbox view. Owns navigation, native connection setup and the iframe bridge. Installed plugin inventory/HTML responses do not yet expose an authorized embedded contribution plan for both Web and Desktop. |
| Shared UI | `packages/ui/src/{workspace,shell,styles,types.ts}` | Owns WorkbenchSurface, panels, split panes, shared shell and tokens. The existing theme override allows named color tokens of valid hex form, not arbitrary CSS. Notebook and Coordinator already use shared primitives with their own layouts. |
| Coding runtime | `agents/coding/src/ui/extensions/{rendering,types}.ts`, `workbench/runtime/{registry,activation}.tsx` | Both rendering APIs are currently Coding-local (despite some comments calling the smaller interface public). `activateUi` creates one Registry, registers built-ins and optional trusted extensions, then resolves shell and Markdown services. Its Provider injects that object and locale; it is not the product loader. |
| Coding workbench | `agents/coding/src/ui/workbench/{WorkbenchShell.tsx,workbench-store.ts}` | Harness owns the drawer, rail, sidebar, keyboard interactions and history. `UiShellHost` binds session projections, composer uploads, and the Coding send/steer codec. Keep those together. |
| Terminal UI | `packages/tui/src/types.ts`, `apps/cli/src/tui/runtime/{registry,plugin-loader}.ts` | Separate registry and rendering model for terminal content. Share contribution metadata where useful, not React, iframe lifetimes or graphical slot contracts. |

The real seam is declaration/discovery versus where the active harness mounts a
contribution. A second scheduler, store, registry, or embedded view router
would duplicate the existing choices; moving Coding's full context into the UI
package would also smuggle its data and command model into other harnesses.

## Step 1: equivalent Files and Review

Move the panel/tab and rail item declarations and their deterministic
resolution rules to `packages/ui/src/workspace/contributions.ts`. Publicly
export them from the existing `@duya/ui/workspace` entry. Coding supplies its
existing typed context and keeps its only Registry instance. Remove the copied
panel/rail declarations and ordering implementation from the Coding files;
preserve priority, ties, list order, pane IDs, the render callbacks, and all
permissions. No new registry, claims of third-party activation, layout switch,
or automatic override policy. Regression commands:

```sh
npm run check
npm run typecheck
npx vitest run agents/coding/src/ui/workbench agents/coding/src/ui/views/files \
  agents/coding/src/ui/views/code-review packages/client/src/browser-host \
  packages/ui/src/workspace packages/plugin
```

## Follow-on gates

1. Define one activation-to-mount path in the existing Client Host that feeds
   host-approved registrations into the active workbench's existing extension
   API. The harness specifies the available mount points. Explicitly resolve
   the Desktop/Web metadata and sandbox loader boundary before accepting
   downloaded code; do not pass the trusted React context across the iframe.
   Use a small non-PPT fixture with fallback and revocation tests first.
2. Treat `artifact.preview/v1` as one content renderer contribution, not a new
   runtime. Add artifact cards to the existing file-opening path if needed.
   Validate an authorized Skill publishing flow and opt-in derived renderer
   before offering PPT previews. Renderer receives only an opaque, revocable
   artifact handle. Host never renders Office formats or restores the old
   Mini App bridge. Context goes into the draft; TUI receives ordinary text on
   send. Keep the shared design tokens and current sandbox CSP.
3. After the first useful installed extension works, evaluate the same
   mechanism with Canvas and theme contributions. Avoid a separate generic
   slots controller or unrestricted CSS API without a concrete second use.

## Step 1 verification result

24 test files / 108 assertions passed before the extraction; 25 files /
110 assertions passed afterward. The full type check and architecture checks
also passed. The Fedora Electron coding-dev smoke opened Files, previewed a
file and syntax highlighting, expanded and closed the pane, and exercised
Changes including the side-by-side diff and base-branch selection. One
initial run timed out waiting for the `review-base` menu item; a control build
with the prior registry and an unmodified rerun of the extracted build both
passed. The timeout was not reproducible; no test assertion was removed.

This establishes behavior for the two existing consumers, not third-party
mounting or a shared extension runtime. No changes were committed or pushed.
