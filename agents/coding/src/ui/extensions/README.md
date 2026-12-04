# Coding UI Extensions

Coding's workbench hosts its own panel wall, sidebar sections, rail actions, and stage inside `agents/coding/src/ui/workbench/` and `agents/coding/src/ui/views/`, while protocol-level rendering (`createCodingUiExtension`) uses the public `@duya/ui` SDK contracts (`UiExtension`, `UiRenderContext`).

## Styles

Keep feature selectors beside the extension, preferably in a CSS Module imported by its component. Use the shared theme variables (`--text`, `--surface`, `--border`, etc.) instead of fixed light or dark colors. `views/files/files.module.css` is an example. Shared styles come from `@duya/ui/styles.css`. Coding's scoped Tailwind adapter (`workbench/workbench.css`) is scoped to `WorkbenchSurface`.

## Language

Coding passes `locale` to `UiExtensionProvider`; `useUiLocale()` observes changes. Extensions own their catalogs and fallback rules, as in `views/files/messages.ts`.
