# UI extensions

The shell provides layout, a registry and common context. Features contribute their own pages, sections, commands, renderers and, when needed, a replacement workbench stage. `builtin/index.ts` composes the built-ins; hosts can pass ports to their factories or provide other extensions through `extraExtensions`.

## Styles

Keep feature selectors beside the extension, preferably in a CSS Module imported by its component. Use the shared theme variables (`--text`, `--surface`, `--border`, etc.) instead of fixed light or dark colors. `builtin/files/files.module.css` is an example. CSS Modules scope class names but do not unload their stylesheet when a panel closes; the bundler loads CSS with its module. Sandboxed plugins own their styles inside their iframe. Shared styles come from `@duya/ui/styles.css`. The host-only Tailwind adapter is scoped to the workbench surface.

## Language

The host supplies `locale` to `UiExtensionProvider` or `UiWorkbenchLoader`; `useUiLocale()` observes changes. An extension owns its catalogs and fallback rules, as in `builtin/files/messages.ts`. Registration labels may provide `localizeTitle`, `localizeLabel` or `localizeDescription`; the original string remains the fallback. Desktop passes its selected locale; Web derives its locale from the browser. Extensions without catalogs fall back to their original labels.

## Host capabilities

Define a browser-safe port in the feature and pass an implementation to its factory. `UiFilesPort`, `UiReviewPort` and `UiTerminalPort` illustrate the pattern. Host adapters can supply scoped Kernel or platform capabilities; The Web bridge omits features without a browser implementation. Validate data and enforce workspace access in the host, not in the component. A missing port must render an unavailable state. Extensions must not import Electron, Node, legacy client packages or host implementations.

## Session transport

Coding supplies a Kernel-backed `UiSessionHub` to `UiWorkbenchLoader` on both platforms. Web and Desktop use the shared product host and connect to Kernel over authenticated WebSocket. The Desktop dev launcher can bootstrap Coding locally.

For new UI, prefer `@duya/ui/primitives`, `@duya/ui/settings`,
`@duya/ui/workspace`, and `@duya/ui/agent`. Prefer CSS Modules inside
`@layer duya.plugin` and consume `--duya-*` semantic tokens. Legacy Workbench
CSS is scoped to `WorkbenchSurface` by the UI PostCSS config; do not rely on
it to style a plug-in's portals or other UI outside that boundary.
