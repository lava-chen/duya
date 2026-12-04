# @duya/client/host (browser)

Shared Desktop/Web product host shell (`ProductHost`), configuration RPCs,
permissioned sandboxed iframe Kernel bridge, and host settings view. It consumes
`@duya/ui` (the public GUI SDK); `@duya/ui` never imports this package.
Agent-specific UI, protocol renderers, and workbench internals belong in each
agent package (e.g., `@duya/agent-coding`). The local Node bootstrap remains in
`@duya/client/host` and is not bundled into the renderer.
