# Duya Web client (local-only)

This is the early-stage browser interface for Duya's shared agent foundation, not a hosted multi-user product. Desktop is the primary public-beta client and the TUI has its own terminal entry point; the surfaces do not yet have feature parity.

This private workspace currently provides the T40a Node BFF and a browser
client that mounts `@duya/ui` (see `src/main.tsx`). The BFF listens only on
`127.0.0.1` and connects to an existing standalone Host. The release is a standalone archive for a local Web process.

From a fresh checkout, install dependencies and build/start the standalone Host
in one terminal:

```sh
npm ci
npm run -w @duya/cli build
node apps/cli/bundle/cli.cjs serve
```

In another terminal, build and start the Web client from the repository root:

```sh
npm run -w @duya/web build
npm run -w @duya/web start
```

`npm run -w @duya/web build` emits two halves: the browser bundle (Vite, into
`dist/client/`) and the BFF server (`scripts/build-server.mjs`, into
`dist/server/main.js`). The server is a self-contained ESM bundle rather than
a `tsc` emit, so `npm run -w @duya/web start` runs it with plain Node — no resolver shim,
no `--import` flag. It reaches the Host only through `@duya/host/http-client`
and reads the runtime descriptor through `@duya/host/host-runtime`, so its
module graph holds no package whose emit plain Node cannot resolve.

To run a release archive, extract it and run `node package/dist/server/main.js` with Node.js 22 or newer.

The BFF discovers the standard Host runtime descriptor beneath
`DUYA_DATA_ROOT` (default `~/.duya`). `DUYA_HOST_ORIGIN` plus `DUYA_HOST_TOKEN`
can override discovery for another local Host. Neither is a browser setting.
`DUYA_WEB_PORT` optionally selects a port; the default is ephemeral. The BFF's
loopback binding and CSRF checks do not provide authentication for network access.

Browser API routes:

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/api/bootstrap` | Per-process CSRF token, never the Host bearer |
| GET | `/api/handshake` | Protocol/capability summary |
| GET | `/api/sessions` | Session list |
| GET | `/api/sessions/:id` | Session record |
| GET | `/api/sessions/:id/messages` | Messages with optional cursor/limit |
| GET | `/api/sessions/:id/runs` | Run list |
| GET | `/api/sessions/:id/approvals` | Pending worker permission requests |
| POST | `/api/runs/start` | Start `{sessionId, prompt}` |
| POST | `/api/runs/:id/cancel` | Cancel, optional `{reason}` |
| POST | `/api/approvals/:id/resolve` | `{decision: "allow" | "always" | "deny"}` |
| GET | `/api/runs/:id/events` | SSE; `afterSeq` or `Last-Event-ID` |

Mutation requests require exact same-origin `Origin`, JSON content type,
and `x-duya-csrf` from bootstrap. Cross-site fetches and foreign Host headers
are rejected. The server exposes no arbitrary proxy and adds no CORS grants.
SSE preserves Host envelopes/sequence numbers and aborts the upstream reader
on browser disconnect. This slice includes no App iframe,
remote deployment, or authentication for network access.

Tests use a real Host HTTP listener and temporary SQLite storage. Run
start/cancel mapping uses a controlled execution port; approval tests resolve
the real permission-request ledger with a simulated polling waiter. A full
worker/browser chat and refresh-recovery acceptance remain subsequent work.
