# RFC-002: Resource Sessions, Capability Handles, Ephemeral Events & Local IPC

- **Status**: Draft (Deferred until after Duya Live userspace validation)
- **Target Protocol**: `duya-protocol` `0.2.0` (backward-compatible with `0.1.0` RPC resources)
- **Impacted Crates**: `duya-protocol`, `kernel-core`, `kernel-drivers`, `kernel-host`

---

## 1. Motivation & Problem Statement

`duya-protocol 0.1.0` models external providers as stateless request/response RPCs (`provider.invoke(resource, action, args)`). This fits discrete tools (`/fs`, `/process`, `/models`), but breaks down when Harnesses interact with **long-lived, continuous, interruptible devices** (e.g., real-time desktop capture/input, continuous audio streams, video editing pipelines, robotics sensors/actuators).

End-to-end verification of Duya Live Phase 1 against real `duya-kerneld` exposed four concrete kernel-level gaps:

1. **Per-Call Short-Lived UDS Transport (`kernel-drivers/src/provider.rs`)**: `invoke_uds_provider` opens a fresh `UnixStream` per call and sends only `{ actor_id, resource, action, args, stream }` without kernel-minted `lease_epoch` or `cancel_gen`. Providers are forced to invent parallel session tables, ephemeral tokens, and side-channel sockets.
2. **Pull-Only Resource Model**: External providers have no kernel-governed channel to push asynchronous interrupts (e.g., `<15 ms` hardware preemption, device disconnect, frame-changed notifications) back to an owning Actor.
3. **Effect Ledger Settlement Gaps (`kernel-host/src/host.rs`, `kernel-drivers/src/provider.rs`)**:
   - **Provider crash (`SIGKILL` / unexpected EOF)** mid-`side_effect = true` returns `KernelErrorCode::DriverError` and settles as `FAILED` instead of `UNKNOWN`, risking unsafe retries.
   - **Cancellation (`cancel_call`)** unconditionally settles `side_effect = true` as `UNKNOWN` (`cancelled_mid_side_effect`) even when the provider proves `0` external mutations occurred, stalling high-frequency interactive flows with unnecessary reconciliation.
4. **Unix-Only External Provider Transport (`duya-protocol/src/resource.rs`)**: `ProviderEndpoint` supports only `UnixSocket { path }` and `CurrentConnection`, blocking out-of-process native providers on Windows.

---

## 2. Design Principles & Non-Goals

### Principles
- **Mechanism, Never Policy**: The kernel MUST remain completely agnostic to desktop UI, audio/video codecs, AI models, or motor loops. It introduces only OS-grade device session primitives.
- **Additive Evolution**: Existing stateless `invoke()` resources (`/fs`, `/process`, `/models`, `/ext/*`) remain 100% supported without breaking `0.1.0` Harnesses.
- **Control Plane Authority**: Even when high-bandwidth data flows over an authorized data plane (SHM / dedicated local stream), session creation, scope ceilings, budget reservation, revocation, and audit settlement remain strictly under Kernel authority.

### Non-Goals
- No audio/video encoding, frame diffing, or media buffering inside `duya-kerneld`.
- No lifting `MAX_FRAME_BYTES` (4 MiB) to tunnel raw uncompressed video frames through control-plane NDJSON.
- No bypassing `AwaitingTrap` for discrete high-risk actions.

---

## 3. Core Kernel Additions

### 3.1 Resource Sessions & Capability Handles (`resource.open` / `resource.close`)

Introduce Plan 9 / Zircon–style session handles alongside stateless `invoke()`:

```rust
pub struct OpenSessionRequest {
    pub resource: String,            // e.g. "/ext/desktop/session"
    pub mode: SessionMode,           // ReadOnly | ReadWrite | Exclusive
    pub scope: serde_json::Value,    // Provider-validated scope bound to grant/trap hash
    pub ttl_ms: Option<u64>,         // Bounded by provider max_ttl and actor lease
    pub effect_mode: SessionEffectMode, // None | SessionScoped
}

pub struct CapabilityHandle {
    pub handle_id: HandleId,         // Kernel-minted opaque ID
    pub actor_id: ActorId,
    pub resource: String,
    pub lease_epoch: u64,            // Bound to actor lease
    pub expires_at_ms: u64,
    pub data_plane: Option<DataPlaneGrant>, // Optional read-only/scoped data-plane handoff
}

pub enum DataPlaneGrant {
    LocalIpc { endpoint: LocalIpcEndpoint, token: String, read_only: bool },
    #[cfg(unix)]
    SharedMemory { name: String, size_bytes: usize, read_only: bool },
}
Lifecycle & Automatic Revocation Invariants:Authorization: resource.open runs the full Phase 1 grant/budget/trap pipeline (including AwaitingTrap with RFC 8785 JCS request_hash over { resource, mode, scope }).Actor Ownership Table: kernel-host tracks actor_id -> Vec<HandleId>.Mandatory Kernel Revocation: When an Actor transitions to Parked (if close_on_park), Stopping, Terminated, Failed, loses its lease, or has its capability grant revoked, kernel-host automatically sends provider.revoke_handle({ handle_id, reason }) to the Provider and invalidates the handle. Providers no longer implement custom orphan/TTL cleanup independently.3.2 Persistent Multiplexed Provider Connection & Ephemeral Event ChannelReplace per-call UnixStream::connect in kernel-drivers/src/provider.rs with a persistent multiplexed bidirectional connection per registered Provider:Kernel-Authored Fence Headers: Every frame dispatched from Kernel to Provider carries:Rustpub struct KernelCallEnvelope {
    pub call_id: CallId,
    pub actor_id: ActorId,
    pub lease_epoch: u64,
    pub cancel_gen: u64,
    pub handle_id: Option<HandleId>,
}
Providers validate lease_epoch / cancel_gen directly from the trusted Kernel envelope instead of trusting Harness-supplied arguments.Ephemeral Event Channel (provider.emit_event):A Provider holding an active HandleId may push lightweight events (<= 64 KiB) to the owning Actor without entering SQLite or the Effect Ledger.Events declare a delivery class and backpressure policy:Interrupt (e.g., hardware preemption, device lost): routed directly to the Actor's steer lane, triggering Push(STEER_READY) immediately; never dropped.Coalesce(topic) (e.g., latest screen diff summary, sensor tick): bounded ring per (handle_id, topic) that drops oldest unread events under backpressure so slow consumers never OOM duya-kerneld.3.3 Effect Ledger Semantics Fixes & Session-Scoped EffectsA. Fix 1: Provider Crash -> UNKNOWN (Not FAILED)In kernel-drivers/src/provider.rs & kernel-host/src/host.rs:Track whether a side_effect = true request has been flushed onto the Provider transport (dispatched_to_provider = true).If the Provider connection drops (EOF / SIGKILL / broken pipe) after dispatch and before a terminal response, return KernelErrorCode::EffectUnknown (reason: provider_disconnected_mid_side_effect) so kernel-host settles the ledger entry as EffectStatus::Unknown and freezes reserved budget until explicit resolve_effect.Connection failures before dispatch (e.g., socket unreachable on connect) continue to settle as FAILED.B. Fix 2: Structured Cancellation Receipt (CancelledClean vs. CancelledAmbiguous)Extend the Provider response to provider.cancel({ call_id }):Rustpub enum CancelOutcome {
    /// Provider guarantees zero external state mutation occurred before halt.
    CancelledClean,
    /// Provider already committed >= 1 external mutation or cannot prove zero mutation.
    CancelledAmbiguous { committed_ops: Option<u64>, detail: String },
}
On CancelledClean (within a short bounded cancel-ack grace window, e.g., 200 ms): kernel-host settles the effect as CANCELLED and releases reserved budget immediately.On CancelledAmbiguous or cancel-ack timeout: kernel-host settles as EffectStatus::Unknown (preserving strict fail-closed safety).C. Session-Scoped Effects (High-Frequency Bounded Governance)Opening a handle with effect_mode: SessionScoped writes one EFFECT_INTENT on resource.open and one summary settlement on resource.close / handle.revoke (recording aggregate metrics such as total_ops and duration_ms).High-frequency bounded commands bound to that handle_id (e.g., 30 Hz trajectory playback) execute without per-tick SQLite commits, while discrete sensitive resources (e.g., /ext/desktop/sensitive) continue using standard per-call side_effect = true + AwaitingTrap.Optional read-only fast path: extend /fs non-SQLite read fast path to external /ext/* calls explicitly declared side_effect = false in provider.list.3.4 Cross-Platform Local IPC (ProviderEndpoint)Replace Unix-only socket assumptions in duya-protocol/src/resource.rs and kernel-drivers/src/provider.rs:Rust#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ProviderEndpoint {
    CurrentConnection,
    #[serde(alias = "unix_socket")]
    LocalIpc {
        /// Unix: filesystem socket path (0600).
        /// Windows: Named Pipe path (e.g. `\\.\pipe\duya-desktop-<uid>`).
        path: String,
    },
}
Unix (Linux / macOS): tokio::net::UnixStream / UnixListener (0600 socket file).Windows: tokio::net::windows::named_pipe::{ClientOptions, ServerOptions} with current-user DACL (pipe_mode(PipeMode::Byte) + reject_remote_clients(true)), matching Unix socket local-only security guarantees without exposing TCP ports.Maintain #[serde(alias = "unix_socket")] for full backward compatibility with 0.1.0 manifests and registrations.4. Compatibility & Staged Rollout PlanDo not implement all four items in one monolithic PR. Roll out in four small, independently verifiable PRs after Duya Live Phase 2–3 userspace data is collected:StageScopeVerification GatePR 1 (Bugfix / Hardening)Fix SIGKILL -> UNKNOWN and CancelOutcome::CancelledClean in kernel-drivers & kernel-host.Existing packages/client/src/host/desktop-provider.test.ts updated to assert SIGKILL -> UNKNOWN and 0-op cancel -> CANCELLED.PR 2 (Windows Unblock)Add ProviderEndpoint::LocalIpc + Windows Named Pipe client/server in duya-protocol & kernel-drivers.Windows CI passes real duya-kerneld + duya-live-desktopd --backend mock E2E test.PR 3 (Multiplexing + Events)Persistent multiplexed Provider connection, kernel-injected lease_epoch/cancel_gen, and provider.emit_event (Interrupt + Coalesce).Latency microbenchmark (1,000 calls) + hardware preemption routed via kernel Interrupt lane under <5 ms overhead.PR 4 (Resource Sessions)resource.open / resource.close / handle.revoke, DataPlaneGrant, and SessionScoped Effect Ledger entries.Refactor agents/live/native/desktop-provider/src/session.rs to delete parallel session/TTL boilerplate and delegate lifecycle to duya-kerneld.5. Impact on Duya Live & Future HarnessesOnce RFC-002 lands:Duya Live drops its custom session.rs TTL/fence management and side-channel preemption routing, keeping only pure OS capture/input/hardware-guard code in desktop-provider.Windows Desktop Provider becomes first-class E2E under duya-kerneld with zero TCP port exposure.Future Harnesses (continuous audio/video editors, browser DevTools streams, physical robotics controllers) reuse the exact same CapabilityHandle + Ephemeral Event Channel + SessionScoped ledger primitives with zero new Kernel changes.
