# Host Independence: Decouple Desktop & Gateway

- Status: `in_progress`
- Owner: `@duya/host` / Gateway decoupling session (`codex/host-gateway-decoupling`)
- Branch: `codex/host-gateway-decoupling` (base `origin/master` @ `e37742bbd`)
- Created: `2026-11-28`
- Last Updated: `2026-11-28`

## 1. Goal

Decouple `@duya/gateway` and IM channel/gateway lifecycle & message routing from Electron Main (`apps/desktop/src/main/gateway/*` and `apps/desktop/src/main/cli/cli-api-server.ts`) so `@duya/host` independently owns, configures, supervises, and serves the Gateway control-plane and runtime over the Host HTTP surface (`HostSessionHttpServer` / `startLocalHost` / `duya serve`).

Once complete:
1. A headless Host (`duya serve` / `startLocalHost`) can load `config.toml` + `secrets.json`, spawn/supervise `@duya/gateway`, handle inbound IM messages/commands/allowlists/sessions/outbound replies through `HostRunExecutionController`, and survive with **no Electron process running**.
2. `duya gateway` (`status`/`start`/`stop`/`restart`) and `duya channel` (`list`/`info`/`platforms`/`status`/`send`) operate directly against the Host HTTP API (`runtime/host-api.json`), falling back to Desktop's `cli-api.json` only when needed.
3. Desktop (`apps/desktop`) delegates Gateway supervision, config building, channel directory/status queries, and HTTP handlers to `@duya/host`'s Gateway service rather than maintaining a second Electron-only Gateway controller, while keeping Desktop IPC (`ipcMain`), renderer compatibility, and per-bot channel flows intact.
4. Module boundaries remain clean (`duya-host` remains `managed: true` with zero new violations in `npm run architecture:check`).

## 2. Non-Goals

- Changing IM platform protocol adapters themselves (`packages/gateway/src/adapters/*`) or OAuth/relay product features (separate follow-up work).
- Removing per-bot channels (`bot-channels.ts` / `bot-dispatcher.ts`); instead, Gateway delivery coexists cleanly alongside per-bot durable delivery.
- Migrating non-Gateway CLI commands (`doctor`, `cron`, `backup`, `update`, etc.) off `cli-api-server.ts`.
- Merging the PR without explicit user authorization.

## 3. Architecture & File Ownership

| Slice | Package | Target Files | Responsibility |
| --- | --- | --- | --- |
| 1. Protocol Contract | `@duya/agent-protocol` | `src/gateway-control.ts`, `src/index.ts`, `package.json` | Transport-neutral `HostGatewayControlApiV1` and DTOs for gateway lifecycle, channels, platforms, channel send, allowlist, and Feishu QR |
| 2. Host Gateway Runtime | `@duya/host` | `src/gateway/types.ts`, `src/gateway/config.ts`, `src/gateway/lifecycle.ts`, `src/gateway/service.ts`, `src/gateway/index.ts`, `src/index.ts`, `package.json` | Electron-free `buildGatewayInitConfig`, `GatewayProcessSupervisor`, `HostGatewayService` (inbound allowlist/commands/session creation/run dispatch, outbound/agent_busy, Feishu QR, `db:request` bridge) |
| 3. Host HTTP & Local Host | `@duya/host` | `src/http-server.ts`, `src/http-client.ts`, `src/local-host.ts` | Register `/v1/gateway*`, `/v1/channels*`, `/v1/platforms*` routes on `HostSessionHttpServer`, client methods on `HostSessionHttpClient`, Gateway supervisor wiring & `channelDelivery` support in `startLocalHost` |
| 4. CLI Headless Control | `@duya/cli` | `src/gateway-path.ts`, `src/index.ts`, `src/commands/gateway.ts`, `src/commands/channel.ts` | Resolve `@duya/gateway` entry for `duya serve`; route `duya gateway` and `duya channel` through Host HTTP runtime (`host-api.json`) first with legacy `CliApiClient` fallback |
| 5. Desktop Delegation | `apps/desktop` | `src/main/gateway/*`, `src/main/cli/desktop-host-api.ts`, `src/main/cli/handlers/{gateway,channels,extra}.ts`, `src/main/index.ts` | Delegate Desktop Gateway supervision, channel directory/status, CLI handlers, and IPC handlers to `@duya/host/gateway` without duplicating runtime state |

### Boundary & Constraint Notes
- `@duya/host` is `managed: true` (`duya-host` in `architecture-policy.yaml`): it must **never** statically import `packages/gateway` or `electron` or `apps/desktop`. Instead, `Host` spawns the gateway entry file by path (same pattern as `workerPath` / `worker-manager.ts`) over Node child-process IPC.
- Production code in `@duya/host` must use the structured logger (no `console.log/warn/error`), strict TypeScript with `unknown` narrowing at HTTP/IPC boundaries, and English comments.
- Rebuild Electron and verify `worker-entry` bundle if worker closure inputs change.

## 4. Progress & Verification Log

### Baseline (2026-11-28, worktree `codex/host-gateway-decoupling` @ `e37742bbd`)
- `npm run build:packages`: exit `0` (22/22 packages + web bundle built cleanly)
- `npm run architecture:check`: exit `0` (`cycle: 1`, `module-dependency: 92`, `total: 3207`, `tolerated: 3207`, OK — no new boundary violations)
- Targeted baseline vitest (`packages/agent-protocol/tests`, `packages/host/tests/bot-channels.test.ts`, `packages/host/tests/local-host.test.ts`, `apps/desktop/src/main/gateway/config.test.ts`, `apps/desktop/src/main/gateway/inbound-request.test.ts`, `packages/cli/src/__tests__/cli-options.test.ts`): exit `0` (5 files, 20 tests passed)

### Final Verification (2026-11-28, worktree `codex/host-gateway-decoupling` from `e37742bbd`)
- `npm run electron:build`: exit `0` (rebuilt `@duya/desktop` deps, `worker-entry.js`, `BashWorker.js`, `cli.cjs`, `gateway-process-entry.js`, Vite renderer, Electron main/preload/agent-server, and native modules)
- `npm run typecheck:all`: exit `0` (`check:encoding`, `check:manifest-keys`, `check:test-coverage`, `check:no-ts-suppress`, `check:packaged-artifacts`, `build:packages` 22/22, `typecheck:protocol`, `typecheck:client-core`, `typecheck:core`, `typecheck:workflow`, `typecheck:runtime:prepared`, `typecheck:web:prepared`, `typecheck:electron:prepared` 0 new errors, `typecheck:cli:prepared`, `typecheck:web-app`, `typecheck:voice`, `typecheck:evals`, `eval:agent:core:check` 4/4)
- `npm run architecture:check`: exit `0` (`cycle: 1`, `module-dependency: 90` [down from 92], `module-dependency-permitted: 3121`, `package-boundary-escape: 13` [down from 14], OK — no new boundary violations)
- Targeted vitest (`packages/agent-protocol/test`, `packages/host/tests/gateway-service.test.ts`, `packages/host/tests/local-host.test.ts`, `packages/host/tests/health-capabilities.test.ts`, `packages/host/tests/bot-channels.test.ts`, `packages/cli/src/__tests__/gateway-host-routing.test.ts`, `packages/cli/src/__tests__/cli-options.test.ts`, `apps/desktop/src/main/gateway/config.test.ts`, `apps/desktop/src/main/gateway/inbound-request.test.ts`, `apps/desktop/src/main/cli/__tests__/desktop-host-workspace-lifecycle.test.ts`): exit `0` (38 files, 496/496 tests passed)

### Slice Checklist
- [x] Worktree created and dependencies linked
- [x] Execution plan written and registered
- [x] Slice 1: `@duya/agent-protocol/gateway-control` DTOs & interface
- [x] Slice 2: `@duya/host` Gateway supervisor, config builder & `HostGatewayService`
- [x] Slice 3: `HostSessionHttpServer`, `HostSessionHttpClient` & `startLocalHost` wiring
- [x] Slice 4: `@duya/cli` `duya serve` gateway support + `duya gateway` / `duya channel` Host-first routing
- [x] Slice 5: `apps/desktop` delegation to `@duya/host/gateway` + preservation of Desktop IPC & `cli-api-server`
- [x] Slice 6: New unit/integration tests + full verification gates (`build:packages`, `typecheck:all`, `architecture:check`, `check:encoding`, `bundle:worker`, `bundle:verify`, `electron:build`)

## 5. Recovery / Handoff

- **Worktree**: `/home/lavachen/Projects/duya/.claude/worktrees/host-gateway-decoupling`
- **Branch**: `codex/host-gateway-decoupling`
- **Status**: All slices implemented, verified, committed, and pushed for PR review. Next action: address any PR CI or reviewer feedback before user-authorized merge.
