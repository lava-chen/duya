import { digest } from "../model.mts";
import type { MemoryStore } from "../store.mts";
import { ReflectionFailure, runReflectionActor } from "../runtime/reflect.mts";
import type { ReflectionClient } from "../runtime/port.mts";
import type { AutoCutoff, AutoLease } from "./ledger.mts";
import { authorizeAutoModel, AUTO_LEASE_MS, AUTO_SCAN_INTERVAL_MS, type AutoDecision, type AutoDreamPolicy, type AutoSkipReason, type ModelDestination } from "./policy.mts";

export type AutoModelRoute = {
  destination: ModelDestination;
  current: () => boolean;
  available: boolean;
};
export type AutoDreamHost = {
  client: ReflectionClient;
  socket: string;
  policyCurrent: () => boolean;
  model: (profile: string) => Promise<AutoModelRoute | undefined>;
  foregroundBusy: () => Promise<boolean>;
  export: (after: ReadonlyMap<string, number>, idle: number, now: number) =>
    Promise<{ evidence: unknown; cutoffs: AutoCutoff[] }>;
  cleanup: (expired: { run_key: string; actor_id: string | null }) => Promise<void>;
  mountModel: (lease: AutoLease, authorized: () => boolean) => Promise<{ resource: string; close: () => Promise<void> }>;
  bundle: () => string;
  program?: string;
  retryWaitingMs?: number;
  reflectionTemplate?: string;
};

export async function checkAutoDream(store: MemoryStore, policy: AutoDreamPolicy, host: AutoDreamHost,
  options: { run: boolean; explicit?: boolean; signal?: AbortSignal }): Promise<AutoDecision> {
  const ledger = store.autoDream;
  const now = Date.now();
  const skip = (reason: AutoSkipReason, next = Date.now() + AUTO_SCAN_INTERVAL_MS): AutoDecision => {
    // Polling callers should not slide a durable cooldown further into the future.
    if (reason !== "scan_cooldown") ledger.checked(Date.now(), reason, next);
    return { decision: "skip", reason, next_check_ms: next };
  };
  if (options.signal?.aborted) return { decision: "skip", reason: "cancelled" };
  if (!ledger.enabled(policy) || !host.policyCurrent()) return skip("disabled");
  const model = policy.profile && await host.model(policy.profile);
  if (!model) return skip("model_unavailable");
  if (!authorizeAutoModel(store.projectId, policy, model.destination)) return skip("egress_not_approved");
  if (!model.available || !model.current()) return skip("model_unavailable");
  const local = model.destination.localService !== null;
  if (local && await host.foregroundBusy()) return skip("foreground_busy", Date.now() + (host.retryWaitingMs ?? AUTO_SCAN_INTERVAL_MS));
  // Recovery is conservative. A dead controller's Worker is retired before new work.
  for (const expired of ledger.reclaim(now)) {
    await host.cleanup(expired);
    ledger.released(expired.run_key);
  }
  const gate = ledger.beginScan(now, policy, !!options.explicit);
  if (gate) return skip(gate.reason, gate.next);
  const baseline = store.reflectionBaseline();
  const after = ledger.watermarks();
  const { evidence, cutoffs } = await host.export(after, policy.idleMs, now);
  if (!cutoffs.length) return skip("no_increment", Date.now() + (host.retryWaitingMs ?? AUTO_SCAN_INTERVAL_MS));
  const plan = store.planCodingEvidence(evidence);
  const sessions = new Set(plan.windows.map(w => w.window.session_id)).size;
  if (!sessions) return skip("no_increment", Date.now() + (host.retryWaitingMs ?? AUTO_SCAN_INTERVAL_MS));
  const status = ledger.status(now, policy);
  if (sessions < policy.minSessions && now - (status.last_success_ms ?? status.first_check_ms) < policy.maxWaitMs) {
    return skip("insufficient_sessions");
  }
  if (!options.run) {
    ledger.checked(Date.now(), "eligible");
    return { decision: "eligible", sessions, windows: plan.windows.length };
  }
  if (options.signal?.aborted) return skip("cancelled");
  if (local && await host.foregroundBusy()) return skip("foreground_busy", Date.now() + (host.retryWaitingMs ?? AUTO_SCAN_INTERVAL_MS));
  const policyCurrent = () => host.policyCurrent() && model.current() && ledger.enabled(policy);
  if (!policyCurrent()) return skip("baseline_changed");
  const lease = ledger.claim({
    policy, policyDigest: digest({ policy, route: model.destination }), now: Date.now(), socket: host.socket,
    plan, cutoffs, baseline, after, authorized: policyCurrent,
  });
  if (!lease) return skip("lease_busy");

  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const authorized = () => !signal.aborted && policyCurrent() && ledger.current(lease, Date.now());
  let mounted: Awaited<ReturnType<AutoDreamHost["mountModel"]>> | undefined;
  let checking: Promise<void> | undefined;
  let renewAt = Date.now() + AUTO_LEASE_MS / 3;
  const monitor = setInterval(() => {
    checking ??= (async () => {
      if (!authorized() || (local && await host.foregroundBusy())) {
        controller.abort();
        return;
      }
      const checked = Date.now();
      if (checked >= renewAt) {
        if (!ledger.renew(lease, checked)) controller.abort();
        else renewAt = checked + AUTO_LEASE_MS / 3;
      }
    })().catch(() => controller.abort()).finally(() => { checking = undefined; });
  }, local ? 500 : 5_000);
  monitor.unref();
  try {
    if (!authorized()) throw new Error("Auto-Dreaming authorization changed before extraction");
    store.cacheCodingEvidence(plan, lease);
    if (!local) mounted = await host.mountModel(lease, authorized);
    const result = await runReflectionActor(host.client, store, undefined, {
      profile: model.destination.profile, bundle: host.bundle(), program: host.program, approvedCodingPlan: plan,
      templateName: host.reflectionTemplate,
      automatic: { lease, authorized, modelResource: mounted?.resource }, signal,
    });
    return { decision: "completed", run_key: lease.key, candidate_id: result.changes.length ? result.candidate_id : null };
  } catch (error) {
    ledger.fail(lease, Date.now(), signal.aborted, error instanceof ReflectionFailure ? error.reason : undefined);
    if (signal.aborted) return { decision: "skip", reason: "cancelled" };
    throw error;
  } finally {
    clearInterval(monitor);
    await checking;
    await mounted?.close();
  }
}
