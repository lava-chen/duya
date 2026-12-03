# @duya/desktop

Electron Desktop application. It owns the main process, preload bridge, desktop integrations, renderer entry, and installer configuration. Shared React UI lives in `@duya/ui`.

Desktop's shipping product path still uses the TypeScript Host. The Rust Kernel is a separate runtime with product integration in progress. See [repository architecture](../../docs/architecture.md) for the current boundary.

## Commands

- Development: `npm run -w @duya/desktop dev`
- Build: `npm run -w @duya/desktop build`
- Typecheck: `npm run -w @duya/desktop typecheck:source`
- Tests: `npm run -w @duya/desktop test:source`

Check `apps/desktop/package.json` and the current source tree before changing runtime or packaging dependencies; older guides may refer to retired package directories.
