# @duya/cli

CLI/TUI application workspace. It owns the terminal entry points, local product-runtime wiring, and CLI installation files. The shipping product path still uses the TypeScript Host; Kernel adoption is ongoing. See [repository architecture](../../docs/architecture.md) for the current boundary.

## Commands

- Build: `npm run -w @duya/cli build`
- Typecheck: `npm run -w @duya/cli typecheck`
- Tests: `npm run -w @duya/cli test`
- Run the TUI from the repository root: `npm run build:cli && npm run dev:tui`

Use the workspace manifest and current source tree as the source of truth for CLI scripts and boundaries.
