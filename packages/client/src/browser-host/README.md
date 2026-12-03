# @duya/client/host (browser)

Shared Desktop/Web integration: plug-in registry and activation, projected
session views and workbench state, sandboxed frames and the scoped Tailwind
adapter. It consumes `@duya/ui`; the visual component package never imports
this package. Coding-specific protocol, UI choices and permission defaults
remain owned by the Coding plug-in. The local Node bootstrap remains in
`@duya/client/host` and is not bundled into the renderer.
