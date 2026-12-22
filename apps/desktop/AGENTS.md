# Desktop shell

`src/main` contains only Electron lifecycle, native window/menu, local Kernel
process/discovery and named OS bridges. Do not add business IPC, agent execution,
file/Git/terminal handlers, a database or a second backend here. The renderer
connects to the authenticated Kernel WebSocket directly. Coding views and their
workspace/session selection live in `agents/coding/src/ui`.

## Local development

Run `npm run electron:dev` from the repo root. The first run prepares missing
outputs. Subsequent runs reuse unchanged outputs. Renderer changes use Vite
HMR; changes to bundled Electron code or agent runtime code rebuild the affected
outputs and restart the dev window. Kernel source changes rebuild the binary
but do not stop a shared Kernel; restart it when no sessions are active to use
the new binary. The release build is separate.
