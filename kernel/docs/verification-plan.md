## 11. Verification and conformance gates

### 11.1 P0 mandatory conformance suite (real `duya-kerneld` over UDS)

1. **Turn & replay**: `spawn` -> `send` -> `receive` -> streaming `invoke` ->
   `commit` -> `journal.watch(0)` matches stored history bit-for-bit.
2. **4-tuple lease fence**: reject stale `epoch` (`STALE_EPOCH`), expired TTL
   (`LEASE_EXPIRED`), replayed `lease_token` (`UNAUTHORIZED`), and wrong
   `connection_id` (`UNAUTHORIZED`).
3. **Concurrent budget reserve**: two concurrent calls estimated at `70` under
   budget `100` -> one runs, second fails `QUOTA_EXCEEDED`; settling at `40`
   allows a next `50` call.
4. **Incremental state tree, CAS, rewind & fork**: `commit({ append_entries })`
   + `bootstrap()` branch walk; concurrent `commit` hits `CHECKPOINT_CONFLICT`;
   duplicate/orphan entry hits `ENTRY_CONFLICT`; `actors.rewind` & $O(1)$
   `actors.fork` preserve ancestry with zero entry copies.
5. **Cross-priority explicit ack**: acking `steer(seq=3)` leaves unread
   `normal(seq=2)` intact for subsequent `receive()`.
6. **`CANCEL` vs `KILL` & cascade**: `CANCEL` aborts a 10s tool in <200ms while
   actor stays `ACTIVE`; parent `KILL` cascades to `CascadeKill` children while
   `Detach` children survive.
7. **`SIGKILL` mid-effect & `UNKNOWN` reconciliation**: `kill -9` mid-mutation
   -> `UNKNOWN` holds budget reserve -> `EFFECT_UNKNOWN` on duplicate key ->
   `resolve_effect(confirmed_not_executed)` frees reserve and unlocks retry.
8. **Request-scoped idempotency & retryable `FAILED`**: post-settle dropped
   reply replays from cache (driver count = `1`); mutating `resource`, `action`,
   or `args` fails `EFFECT_CONFLICT`; `side_effect=false` `FAILED(retryable=1)`
   retries cleanly.
9. **`/fs` fast path, ETag CAS & symlink guard**: reads skip SQLite and honor
   immediate `resources.revoke`; `MustNotExist` & `IfMatch` return
   `VERSION_CONFLICT { actual_etag }` under contention; external symlinks fail
   `CAPABILITY_DENIED`; cross-mount `rename` fails `CROSS_MOUNT_RENAME`.
10. **Dynamic provider mount (`/models/*` & `/ext/mock/*`)**: mount
    `mock-provider-ts` via `resources.register_provider` -> verify streaming
    `Delta` + `usage` budget settlement on `/models/mock` -> `grant(policy="ask")`
    on `/ext/mock/*` -> `resources.list` visibility check -> two-phase `invoke`
    triggers `Trap` -> `traps.resolve` completes -> `unregister_provider`
    unmounts cleanly.
11. **`park()`, `TRAP_PENDING`, blob GC & backoff races**: 100-round `park()` vs
    `channels.send` (with `> 64 KiB` zstd blobs in `blob_refs` + 24h GC check),
    50-round `TRAP_PENDING` vs `traps.resolve`, and crash-loop exponential
    backoff to `FAILED`.
12. **Language neutrality & subtree watch**: `pi-minimal-ts` (with custom tools)
    and `planner-loop-py` run unmodified against one `duya-kerneld`;
    `journal.watch(parent, include_children = true)` captures child `seq = 1`
    with intact `correlation_id` and `causation_ref`.

### 11.2 Post-P0 milestones

- **P1**: OS-enforced sandboxing (`bwrap`/Landlock/seccomp, Seatbelt,
  AppContainer) from `MountSpec`; production `/net`, interactive `/process`,
  WebSocket transport, and Duya's official user-space Model Provider
  (`/models/*`, e.g. `@duya/ai`) and MCP Provider (`/ext/mcp/*`) plugins.
- **P2**: Cut over `duya` (`packages/cli` -> `apps/web` + Bot/Coordinator
  plugins -> `apps/desktop` sidecar) and delete legacy `router.ts`,
  `http-server.ts`, `db-bridge.ts`, `packages/agent`, and parallel inboxes.

