# Desktop shell

`src/main` contains only Electron lifecycle, native window/menu, local Kernel
process/discovery and named OS bridges. Do not add business IPC, agent execution,
file/Git/terminal handlers, a database or a second backend here. The renderer
connects to the authenticated Kernel WebSocket directly. Coding views and their
workspace/session selection live in `agents/coding/src/ui`.
