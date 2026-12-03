# UI extensions

The shell provides layout, a registry and common context. Features contribute their own pages, sections, commands, renderers and, when needed, a replacement workbench stage. `builtin/index.ts` composes the built-ins; hosts can pass ports to their factories or provide other extensions through `extraExtensions`.

## Styles

Keep feature selectors beside the extension, preferably in a CSS Module imported by its component. Use the shared theme variables (`--text`, `--surface`, `--border`, etc.) instead of fixed light or dark colors. `builtin/files/files.module.css` is an example. CSS Modules scope class names but do not unload their stylesheet when a panel closes; the bundler loads CSS with its module. Sandboxed plugins own their styles inside their iframe. The workbench uses `styles/workbench.css` for its common foundation; the legacy entry retains `styles/globals.css` and its existing imports.

## Language

The host supplies `locale` to `UiExtensionProvider` or `UiWorkbenchLoader`; `useUiLocale()` observes changes. An extension owns its catalogs and fallback rules, as in `builtin/files/messages.ts`. Registration labels may provide `localizeTitle`, `localizeLabel` or `localizeDescription`; the original string remains the fallback. The Desktop and Web workbench currently initialize from `navigator.language`. The legacy settings-backed language preference is not yet connected to this provider, and extensions without catalogs still display their existing English text.

## Host capabilities

Define a browser-safe port in the feature and pass an implementation to its factory. `UiFilesPort`, `UiReviewPort` and `UiTerminalPort` illustrate the pattern. Desktop adapters translate the port to preload IPC; Web adapters use same-origin BFF endpoints. Validate data and enforce workspace access in the host, not in the component. A missing port must render an unavailable state. Extensions must not import Electron, Node, legacy client packages or host implementations.

## Session transport

A host can supply a `UiSessionHub` to `UiWorkbenchLoader`. The Web workbench connects it to the local Kernel through a same-origin BFF WebSocket that permits only the operations needed by the session UI; the BFF connects to the configured Unix socket and never exposes that socket to browser code. The Desktop workbench has capability adapters but does not yet supply a Kernel session hub. Neither workbench currently starts the Kernel or creates an initial actor.

For new UI, prefer `@duya/ui/primitives`, `@duya/ui/settings`,
`@duya/ui/workspace`, and `@duya/ui/agent`. Prefer CSS Modules inside
`@layer duya.plugin` and consume `--duya-*` semantic tokens. Legacy Workbench
CSS is scoped to `WorkbenchSurface` by the UI PostCSS config; do not rely on
it to style a plug-in's portals or other UI outside that boundary.
