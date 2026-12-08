# Coding UI Extensions

Coding’s workbench owns its layout, drawer state, session projection, and protocol renderers. Its existing registry uses the workbench view and rail contribution types and selection rules from `@duya/ui/workspace`. Coding supplies its own typed context and mounts contributions in its own layout. The Coding-local extension API is not the third-party ProductHost loading contract.

## Styles

Keep feature selectors beside the extension, preferably in a CSS Module imported by its component. Use the shared theme variables (`--text`, `--surface`, `--border`, etc.) instead of fixed light or dark colors. `views/files/files.module.css` is an example. Shared styles come from `@duya/ui/styles.css`. Coding's scoped Tailwind adapter (`workbench/workbench.css`) is scoped to `WorkbenchSurface`.

## Language

Coding passes `locale` to `UiExtensionProvider`; `useUiLocale()` observes changes. Extensions own their catalogs and fallback rules, as in `views/files/messages.ts`.
