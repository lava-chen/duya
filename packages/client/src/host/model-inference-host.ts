import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ModelRuntime } from "@duya/ai";
import type { AccountStore } from "@duya/ai/auth";
import { awaitLease, type Authorization, type CapabilityToken, type CredentialProvider, type LeaseGuard, type ProviderRoute, type UsageCheckpoint, type UsageMeasurement } from "@duya/ai/inference";
import type { KernelClient } from "@duya-ai/client-sdk";

const OPEN_ACTION = "open_model_inference";
const LIVE_ACTORS = new Set(["CREATED", "STARTING", "ACTIVE", "PARKED"]);
export const MAX_FRAME_BYTES = 64 * 1024;
const denied = () => new Error("Model inference lease is not active");

// Same matching language as Kernel: exact, segment-delimited trailing /* or global *.
// Deliberately conservative about overrides; only non-overlapping routes may coexist.
function coversResource(pattern: string, resource: string): boolean {
  if (pattern === "*" || pattern === resource) return true;
  if (!pattern.endsWith("/*")) return false;
  const prefix = pattern.slice(0, -2);
  return resource === prefix || resource.startsWith(prefix + "/");
}

function checkedEndpoint(input: string): URL {
  const url = new URL(input);
  if (!(url.protocol === "https:" || (url.protocol === "http:" &&
      ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
      url.username || url.password || url.hash || url.search || url.href !== input) {
    throw new Error("Model inference requires a canonical endpoint without credentials");
  }
  return url;
}

/** Separate Kernel resource per reviewed route. No wildcard or generation/complete migration. */
export function inferenceGrant(route: ProviderRoute) {
  checkedEndpoint(route.endpoint);
  const digest = createHash("sha256").update(JSON.stringify([
    route.profileId, route.model.providerId, route.model.modelId, route.accountId,
    route.endpoint, route.capabilityId, route.revision,
  ])).digest("hex");
  return { resource_pattern: `/ext/model-inference/${digest}`, actions: [OPEN_ACTION] };
}

/** API-key-only prototype: independent origin + exact endpoint verification on the existing Host store. */
export function hostInferenceCredentials(store: AccountStore): CredentialProvider<string> {
  return { async resolve(route, signal) {
    signal.throwIfAborted();
    const url = checkedEndpoint(route.endpoint);
    const entry = await store.read(route.accountId);
    signal.throwIfAborted();
    if (!entry || entry.meta.accountId !== route.accountId || entry.meta.providerId !== route.model.providerId ||
        entry.meta.status !== "ready" || entry.meta.authType !== "api_key" || entry.credential.type !== "api_key" ||
        entry.meta.endpointOrigin !== url.origin || entry.meta.endpointBaseUrl !== route.endpoint ||
        (entry.meta.expiresAt !== undefined && entry.meta.expiresAt <= Date.now()) ||
        typeof entry.credential.key !== "string" || !entry.credential.key.trim()) {
      throw new Error("Model inference credentials unavailable for this route");
    }
    return entry.credential.key;
  } };
}

export interface HostInferenceLease extends LeaseGuard {
  assertActive(): void;
  close(): void;
  /** Most recent persisted usage; undefined if no usage sink is configured. */
  usage?(): UsageCheckpoint | undefined;
  /** Called by the trusted Host only after a confirmed provider terminal receipt. */
  settle(): void;
}

type KernelAuthority = Pick<KernelClient, "onClose" | "actors" | "resources" | "journal">;
export interface InferenceLeaseRequest {
  readonly actorId: string;
  /** Explicit Kernel grant generation, chosen by the trusted host; never reuse after revoke. */
  readonly grantId: string;
  readonly actorEpoch?: number;
  readonly cancelGeneration?: number;
}

/**
 * Experimental same-host authority bridge. Existing Kernel exposes grant query/revoke,
 * not a synchronous revoke push for this data plane. External revocation is bounded by
 * a short freshness window; no production Live or SDK writes are routed here.
 */
export class TrustedInferenceHost {
  private readonly leases = new Map<string, Set<HostInferenceLease>>();
  private readonly fencing = new Set<string>();
  private closed = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly kernel: KernelAuthority, private readonly runtime: ModelRuntime,
    private readonly pollMs = 50, private readonly freshnessMs = 200,
    private readonly usage?: { record(checkpoint: UsageCheckpoint): undefined | void }) {
    if (pollMs < 5 || freshnessMs < pollMs * 2 || freshnessMs > 500 || !Number.isFinite(freshnessMs) || !Number.isFinite(pollMs)) {
      throw new Error("Invalid lease freshness window");
    }
    this.unsubscribe = kernel.onClose(() => this.close());
  }

  async open<Service>(token: CapabilityToken<Service>, route: ProviderRoute,
    requester: InferenceLeaseRequest, callerSignal?: AbortSignal): Promise<{ service: Service; lease: HostInferenceLease }> {
    let lease: HostInferenceLease | undefined;
    const request = { ...requester };
    const authorization: Authorization = { authorize: async reviewed => {
      if (lease) throw denied();
      lease = await this.startLease(reviewed, request, callerSignal);
      return lease;
    } };
    try {
      const service = await this.runtime.capability(token, route, authorization);
      if (!lease) throw denied();
      lease.assertActive();
      return { service, lease };
    } catch (error) {
      lease?.close();
      throw error;
    }
  }

  /** Resolve capability once, then establish a provider-specific session under the same lease. */
  async openSession<Service, Session>(token: CapabilityToken<Service>, route: ProviderRoute,
    requester: InferenceLeaseRequest, connect: (service: Service, lease: HostInferenceLease) => Session | Promise<Session>,
    callerSignal?: AbortSignal):
    Promise<{ session: Session; lease: HostInferenceLease }> {
    const { service, lease } = await this.open(token, route, requester, callerSignal);
    try {
      const session = await awaitLease(lease.signal, () => { lease.assertActive(); return connect(service, lease); });
      lease.assertActive();
      return { session, lease };
    } catch (error) { lease.close(); throw error; }
  }

  private async startLease(route: ProviderRoute, request: InferenceLeaseRequest, callerSignal?: AbortSignal): Promise<HostInferenceLease> {
    callerSignal?.throwIfAborted();
    const id = JSON.stringify([request.actorId, request.grantId]);
    if (this.closed || this.fencing.has(id)) throw denied();
    const active = this.leases.get(id) ?? new Set<HostInferenceLease>();
    if (active.size >= 1 || this.leases.size >= 32) throw denied();
    this.leases.set(id, active);
    const required = inferenceGrant(route);
    const controller = new AbortController();
    let freshness = performance.now() + this.freshnessMs;
    let expiry = 0;
    let ready = false;
    let timer: NodeJS.Timeout | undefined;
    let scheduled: NodeJS.Timeout | undefined;
    let unwatch: (() => Promise<void>) | undefined;
    const operationId = randomUUID();
    let sequence = 0, measurements: readonly UsageMeasurement[] = [];
    let startedUsage = false, complete = false;
    let lastUsage: UsageCheckpoint | undefined;
    const checkpoint = (status: UsageCheckpoint["status"]) => {
      if (!this.usage) return;
      const next = { operationId, sequence: sequence++, measurements, status };
      this.usage.record(next);
      lastUsage = structuredClone(next);
    };
    const lease: HostInferenceLease = {
      signal: controller.signal,
      assertActive() {
        if (!ready || performance.now() >= freshness || Date.now() >= expiry) lease.close();
        controller.signal.throwIfAborted();
      },
      reportUsage: measures => {
        lease.assertActive();
        if (!this.usage || complete) return;
        const next = measures.map(measure => ({ ...measure }));
        const prior = measurements;
        measurements = next;
        try { checkpoint("partial"); }
        catch (error) { measurements = prior; lease.close(); throw error; }
      },
      usage: () => lastUsage && structuredClone(lastUsage),
      settle: () => {
        lease.assertActive();
        checkpoint("complete");
        complete = true;
        lease.close();
      },
      close: () => {
        if (controller.signal.aborted) return;
        clearTimeout(timer);
        clearTimeout(scheduled);
        callerSignal?.removeEventListener("abort", lease.close);
        active.delete(lease);
        if (!active.size) this.leases.delete(id);
        controller.abort(denied());
        if (startedUsage && !complete) {
          // Failure to mark incomplete cannot preserve an active session.
          // Existing checkpoints remain available to recovery after owner exit.
          try { checkpoint("incomplete"); } catch { /* error is confined to accounting */ }
        }
        if (unwatch) void unwatch().catch(() => {});
      },
    };
    active.add(lease);
    callerSignal?.addEventListener("abort", lease.close, { once: true });
    const refresh = async () => {
      const started = performance.now();
      try {
        const [{ grants }, { actor }] = await Promise.race([
          Promise.all([this.kernel.resources.grants(request.actorId), this.kernel.actors.get(request.actorId)]),
          new Promise<never>((_, reject) => {
            const rejectOnClose = () => reject(denied());
            if (controller.signal.aborted) { rejectOnClose(); return; }
            controller.signal.addEventListener("abort", rejectOnClose, { once: true });
            const until = Math.min(freshness, started + this.freshnessMs);
            timer = setTimeout(() => lease.close(), Math.max(0, until - performance.now()));
            // Per-refresh abort listener removed by the finally below.
            removePending = () => controller.signal.removeEventListener("abort", rejectOnClose);
          }),
        ]);
        const now = Date.now();
        const usable = grants.filter(g => g.revoked_at_ms == null && (g.expires_at_ms == null || g.expires_at_ms > now));
        const exact = usable.find(g => g.grant_id === request.grantId && g.actor_id === request.actorId);
        // Refuse overlapping rules (including an applicable wildcard), not an independent route.
        // Do not reimplement precedence or claim to interpret non-empty constraints.
        if (controller.signal.aborted || performance.now() >= freshness || !LIVE_ACTORS.has(actor.status) ||
            (request.actorEpoch !== undefined && actor.lease_epoch !== request.actorEpoch) ||
            (request.cancelGeneration !== undefined && actor.cancel_gen !== request.cancelGeneration) ||
            !exact || exact.resource_pattern !== required.resource_pattern || exact.policy !== "allow" ||
            exact.actions.length !== 1 || exact.actions[0] !== OPEN_ACTION ||
            Object.entries(exact.constraints).some(([key, value]) => value != null &&
              !(key === "extra" && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)) ||
            usable.some(g => g !== exact && coversResource(g.resource_pattern, required.resource_pattern) &&
              g.actions.some(a => a === OPEN_ACTION || a === "*"))) throw denied();
        freshness = started + this.freshnessMs;
        expiry = exact.expires_at_ms ?? Infinity;
        ready = true;
      } catch {
        lease.close();
        throw denied();
      } finally {
        clearTimeout(timer);
        removePending();
      }
      // A delayed timer cannot extend data-plane access: both directions also assert monotonic freshness.
      timer = setTimeout(() => lease.close(), Math.min(freshness - performance.now(), expiry - Date.now()));
      scheduled = setTimeout(() => { clearTimeout(timer); void refresh().catch(() => {}); }, this.pollMs);
    };
    let removePending = () => {};
    // Best effort journal fast path; the grants RPC is authoritative and continues
    // to provide the hard freshness bound if a watch fails or loses a notification.
    void this.kernel.journal.watch(
      { actor_id: request.actorId, from_seq: 0, include_ephemeral: false, include_children: false },
      { onEvent: event => {
        const payload = event.payload;
        if (event.actor_id !== request.actorId) return;
        if (event.event_type === "ACTOR_TERMINATED" ||
            (event.event_type === "ACTOR_CANCELLED" && request.cancelGeneration !== undefined &&
              payload && typeof payload === "object" && !Array.isArray(payload) &&
              typeof payload.cancel_gen === "number" && payload.cancel_gen > request.cancelGeneration) ||
            ((event.event_type === "GRANT_REVOKED" || event.event_type === "GRANT_POLICY_CHANGED") && payload && typeof payload === "object" &&
              !Array.isArray(payload) && payload.grant_id === request.grantId)) lease.close();
      } },
    ).then(watch => {
      unwatch = () => watch.unwatch();
      if (controller.signal.aborted) void unwatch().catch(() => {});
    }).catch(() => {});
    await refresh();
    try {
      lease.assertActive();
      if (this.usage) { checkpoint("partial"); startedUsage = true; }
    } catch (error) { lease.close(); throw error; }
    return lease;
  }

  /** Fence this Host before sending the RPC. An uncertain RPC never reopens the fenced generation. */
  async revoke(request: InferenceLeaseRequest): Promise<{ revoked: boolean }> {
    const id = JSON.stringify([request.actorId, request.grantId]);
    if (!this.fencing.has(id) && this.fencing.size >= 1024) {
      this.close();
      throw denied();
    }
    this.fencing.add(id);
    for (const lease of this.leases.get(id) ?? []) lease.close();
    return this.kernel.resources.revoke(request.actorId, request.grantId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    for (const set of this.leases.values()) for (const lease of set) lease.close();
  }
}

export interface InferenceByteTransport {
  send(bytes: Uint8Array): Promise<void>;
  receive(): Promise<Uint8Array>;
  close(): void;
}

/** Bounded, no queue or automatic replay. Transport implementations must enforce frame limits before allocating. */
export function guardInferenceTransport(lease: HostInferenceLease, transport: InferenceByteTransport): InferenceByteTransport {
  let sending = false, receiving = false, closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    lease.signal.removeEventListener("abort", stop);
    try { transport.close(); } catch { /* fencing remains closed */ }
  };
  if (lease.signal.aborted) stop();
  else lease.signal.addEventListener("abort", stop, { once: true });
  const check = () => { lease.assertActive(); if (closed) throw denied(); };
  return {
    async send(bytes) {
      check();
      if (sending || !(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FRAME_BYTES) throw new Error("Inference send limit");
      sending = true;
      try {
        await awaitLease(lease.signal, () => { check(); return transport.send(Uint8Array.from(bytes)); });
        check();
      } catch (error) { lease.close(); throw error; }
      finally { sending = false; }
    },
    async receive() {
      check();
      if (receiving) throw new Error("Inference receive limit");
      receiving = true;
      try {
        const bytes = await awaitLease(lease.signal, () => { check(); return transport.receive(); });
        check();
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_FRAME_BYTES) { lease.close(); throw new Error("Inference receive limit"); }
        return Uint8Array.from(bytes);
      } catch (error) { lease.close(); throw error; }
      finally { receiving = false; }
    },
    close() { lease.close(); stop(); },
  };
}
