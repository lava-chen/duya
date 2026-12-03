# Desktop and Web Workbench

Desktop uses Electron for windows, lifecycle and OS access; both Desktop and Web
mount the shared React Workbench. This is a product shell, not an Agent UI.

| Owner | Responsibility |
| --- | --- |
| `apps/desktop` / `apps/web` | Startup, native or web adapters, and the connection to Kernel. Electron access stays behind preload. |
| `packages/ui` | Workbench layout and tabs, session binding, extension activation, default rendering, and a small shared theme layer. |
| `agents/<name>/src/ui` | Agent-specific views, message cards and styles. Match the session protocol and register contributions rather than importing them into the product shell. |
| Shared extensions | Cross-Agent features enabled through the same registry, not special cases in the shell. |

Start with message renderers and panels. The host owns tab navigation and
provides a generic session view without an Agent UI contribution. Extension
styles should be scoped to their roots and use shared theme variables, not
mutate host-wide selectors. Keep third-party extensions inside the existing
isolation boundary; UI contributions do not implicitly gain preload access.

The legacy App and global stylesheet are no longer entrypoints. The old standalone detached panel and the Desktop Orb and Voice surfaces have been retired. The current
Coding renderer remains a built-in until its Agent package provides the
contribution through the public UI contract.

## Localization

The host supplies the locale through `UiLocaleProvider`. Workbench owns shell
strings, and each extension keeps its own catalog and English fallback.
Agent views should use the host locale and keep their messages alongside the
view. Do not add feature copy to the old global `src/i18n` dictionaries; those
files only retain compatibility strings for callers that still depend on them.

## Separate Electron startup

`npm run -w @duya/desktop dev:workbench` starts the Workbench-only Electron
process, with an already running `duya-kerneld` at `$DUYA_KERNEL_SOCKET` (or
`$DUYA_DATA_ROOT/kernel.sock`, defaulting to `~/.duya/kernel.sock`). Its
preload exposes the Kernel session bridge and plug-in activation payload only.
Set `DUYA_WORKBENCH_PROJECT` explicitly to load project-local plug-ins.

This path does not start the old Agent Server, local Host API, gateway,
automation or memory worker. The existing Desktop development and installer
paths remain available in this step. Native file browsing, Git review and
terminal are optional bridges and are not yet wired into the standalone path.
