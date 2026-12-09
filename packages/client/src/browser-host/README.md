# @duya/client/host (browser)

Shared Desktop/Web product host shell (`ProductHost`), configuration RPCs,
permissioned sandboxed iframe Kernel bridge, and host settings view. It consumes
`@duya/ui` (the public GUI SDK); `@duya/ui` never imports this package.
Agent-specific UI, protocol renderers, and workbench internals belong in each
agent package (e.g., `@duya/agent-coding`). The local Node bootstrap remains in
`@duya/client/host` and is not bundled into the renderer.

### Plug-in details and settings

The existing Plug-ins settings section opens one inline detail page for the
selected item. It does not navigate the active Harness or mount its workbench.
The host renders identity, activation, and declared access with the shared
settings components. A trusted bundled UI module can export a `SettingsView`
for its own controls. That view loads for the selected item only and has no
workbench sidebar slot. A trusted bundled contribution may declare
`contributes.ui.settingsOnly: true`, export only `SettingsView`, and stay out
of the workbench switcher. Installed sandbox views are not imported as
privileged React settings.

User preferences live with their plug-ins. A preference saved in the app is
not a change to Kernel grants. Project policy controls, such as Dreaming
authorization, should read and write the owning service's authoritative
configuration rather than introduce a separate browser flag.
