import { createHash, randomUUID } from "node:crypto";
import type { StateEntryRecord } from "@duya-ai/protocol";
import type { CodingCompactionEntry, CodingCompactionStage, CodingControlState } from "../../protocol.js";
import type { DraftEntryInput, RuntimeHandle } from "../extensions/types.js";
import { modelAccessFingerprint, modelBinding, type DurableModelRequest } from "./durable-request.js";
import { estimatePromptDensity, resolveContextBudget } from "./budget.js";
import type { SharedCompactionPrefix } from "./prefix-binding.js";
import {
  chooseCompactionFit, compactionInstallTarget, estimateInstalledCompaction, estimateViewTokens, generateEpochCompaction, installEpochCompaction, planCodingCompaction,
  prepareEpochCompaction, resolveCompactionPolicy, type PlanCodingCompactionInput, type RunEpochCompactionOptions,
} from "./compaction.js";

type Runtime = RuntimeHandle<CodingControlState>;
type View = Omit<PlanCodingCompactionInput, "state" | "nowMs" | "modelProfile"> & {
  sharedPrefix?: SharedCompactionPrefix;
};
type Flight = {
  meta: CodingCompactionStage;
  controller: AbortController;
  result?: CodingCompactionEntry | null;
  responseEntry?: DraftEntryInput;
  request?: DurableModelRequest;
  generatedTokens: number;
  promise: Promise<CodingCompactionEntry | null>;
  options: RunEpochCompactionOptions;
};

const flights = new WeakMap<Runtime, Flight>();
const now = () => performance.now();
const SPECULATIVE_TIMEOUT_MS = 18_000;

function digest(entries: readonly StateEntryRecord[]): string {
  return createHash("sha256").update(JSON.stringify(entries.map(entry => entry.entry_id))).digest("hex");
}

function sameEpoch(rt: Runtime, meta: CodingCompactionStage): boolean {
  return (rt.state.compactionEpoch ?? 0) === meta.epoch && rt.state.modelProfile === meta.modelProfile;
}

/** Preview the formal snapshot followed by the entire current verbatim tail. */
function fits(view: View, candidate: CodingCompactionEntry, options: RunEpochCompactionOptions, reserve = 0): boolean {
  return estimateInstalledCompaction(view.entries, candidate, options) +
    Math.ceil(reserve * (options.fit?.density ?? 1)) <= compactionInstallTarget(view.policy);
}

function createFit(rt: Runtime, view: View) {
  return { fixedTokens: view.fixedTokens, currentMask: rt.state.observationMaskBeforeEntryId,
    density: estimatePromptDensity(view.entries, rt.state.modelProfile) };
}

function provisionalEntry(prepared: NonNullable<ReturnType<typeof prepareEpochCompaction>>): CodingCompactionEntry {
  return { kind: "conversation.compaction", summary: "", compactedUpToEntryId: prepared.lastFoldedId,
    tailStartEntryId: prepared.tailStartEntryId, epoch: prepared.epoch,
    pinnedUserMessages: prepared.pinnedUserMessages };
}

/** Ask the existing planner for a safe cut and L1 preview without changing the view. */
function previewStagedCompaction(rt: Runtime, view: View, nowMs: number) {
  return planCodingCompaction({
    ...view, state: rt.state, modelProfile: rt.state.modelProfile, nowMs,
    policy: { ...view.policy, hardTriggerRatio: 0, postMaskTargetRatio: 0 },
  });
}

export async function maybeStageCompaction(rt: Runtime, view: View, expectedGrowthTokens = 0): Promise<void> {
  const policy = resolveCompactionPolicy(view.policy);
  const epoch = rt.state.compactionEpoch ?? 0;
  const previous = rt.state.stagedCompaction;
  if (!policy.enabled || !policy.precompute || !resolveContextBudget(view.policy).knownWindow ||
      rt.abortSignal.aborted || !rt.headEntryId || flights.has(rt)) return;
  const sameAttemptScope = previous?.epoch === epoch && previous.modelProfile === rt.state.modelProfile;
  const attempt = sameAttemptScope ? (previous.attempt ?? 1) + 1 : 1;
  if (sameAttemptScope && (previous.state !== "discarded" || attempt > 2 || previous.triggerTokens === undefined)) return;

  const nowMs = Date.now();
  const preview = previewStagedCompaction(rt, view, nowMs);
  if (preview.action !== "fold" ||
      preview.projectedTokens + expectedGrowthTokens < Math.ceil(policy.budget * policy.precomputeTriggerRatio)) return;
  if (sameAttemptScope && preview.projectedTokens < previous.triggerTokens! + Math.max(1_500, Math.round(policy.budget * 0.10))) return;
  const options = chooseCompactionFit(rt.state, view.entries, {
    cutIndex: preview.cutIndex, policy: view.policy, projection: view.projection, fit: createFit(rt, view),
    ...(view.sharedPrefix ? { sharedPrefix: view.sharedPrefix } : {}),
  });
  if (!options) return;
  const prepared = prepareEpochCompaction(rt.state, view.entries, options);
  if (!prepared || !prepared.tailStartEntryId || !fits(view, provisionalEntry(prepared), options, prepared.policy.summaryMaxTokens)) return;
  // Speculation must never create an approval prompt. Be conservative: a
  // constrained or potentially expiring allow is insufficient to start.
  const resource = prepared.profile.startsWith("/models/") ? prepared.profile : `/models/${prepared.profile}`;
  const grants = (await rt.kernel.actors.capabilities()).filter(grant =>
    grant.revoked_at_ms === null && (grant.expires_at_ms === null || grant.expires_at_ms > nowMs) &&
    (grant.actions.includes("complete") || grant.actions.includes("*")) &&
    (grant.resource_pattern === "*" || grant.resource_pattern === resource ||
      (grant.resource_pattern.endsWith("/*") && resource.startsWith(grant.resource_pattern.slice(0, -1)))));
  if (grants.some(grant => grant.policy !== "allow") || !grants.some(grant => grant.policy === "allow" &&
      (grant.expires_at_ms === null || grant.expires_at_ms > nowMs + SPECULATIVE_TIMEOUT_MS) &&
      Object.values(grant.constraints).every(value => value == null))) return;

  const meta: CodingCompactionStage = { version: 1, epoch, modelProfile: rt.state.modelProfile, sourceHeadId: rt.headEntryId,
    startEntryId: prepared.folded[0]!.entry_id, endEntryId: prepared.lastFoldedId,
    tailStartEntryId: prepared.tailStartEntryId, sourceDigest: digest(prepared.folded),
    estimatedSavedTokens: Math.max(0, preview.projectedTokens - estimateViewTokens({
      entries: view.entries.slice(preview.cutIndex), fixedTokens: view.fixedTokens, projection: view.projection,
    }) - policy.summaryMaxTokens),
    state: "running", attempt, triggerTokens: preview.projectedTokens };

  // Reserve the stage before the request admission advances the Actor head.
  try {
    await rt.commit({ expectedHeadId: rt.headEntryId, controlState: { ...rt.state, stagedCompaction: meta } });
  } catch { return; }
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, rt.abortSignal, AbortSignal.timeout(SPECULATIVE_TIMEOUT_MS)]);
  const flight: Flight = { meta, controller, generatedTokens: 0, promise: Promise.resolve(null), options };
  flights.set(rt, flight);
  let admitted!: () => void;
  const admission = new Promise<void>(resolve => { admitted = resolve; });
  flight.promise = generateEpochCompaction(rt, prepared, signal, tokens => { flight.generatedTokens += tokens; }, {
    admitted: request => { flight.request = request; admitted(); },
    responded: entry => { flight.responseEntry = entry; },
  }).catch(() => null).then(result => {
    flight.result = signal.aborted ? null : result;
    return flight.result;
  }).finally(admitted);
  await admission;
}

/** Save a provisional body on a detached DAG branch without advancing the conversation head. */
async function persistCandidate(rt: Runtime, flight: Flight, data: CodingCompactionEntry): Promise<boolean> {
  const request = flight.request;
  if (!request || !sameEpoch(rt, flight.meta) || rt.state.stagedCompaction?.sourceDigest !== flight.meta.sourceDigest ||
      request.accessFingerprint !== await modelAccessFingerprint(rt) || request.modelBinding !== await modelBinding(rt, request.profile)) {
    return false;
  }
  if (flight.meta.entryId) return true;
  const entryId = `e_${randomUUID()}`;
  const meta = { ...flight.meta, state: "ready" as const, entryId, generatedTokens: flight.generatedTokens };
  if (flight.responseEntry) {
    await rt.commit({ appendEntries: [flight.responseEntry] });
    flight.responseEntry = undefined;
  }
  const head = rt.headEntryId;
  try {
    await rt.commit({
      expectedHeadId: head, headEntryId: head,
      controlState: { ...rt.state, stagedCompaction: meta },
      appendEntries: [{ entryId, parentId: null, kind: "coding.compaction_candidate",
        data: { summary: data.summary } }],
    });
    flight.meta = meta;
    return true;
  } catch { return false; }
}

export async function discardStagedCompaction(rt: Runtime): Promise<void> {
  const flight = flights.get(rt);
  if (flight) {
    flight.controller.abort();
    flights.delete(rt);
  }
  const meta = rt.state.stagedCompaction;
  if (!meta || meta.state === "discarded") return;
  try {
    const generatedTokens = flight?.generatedTokens ?? meta.generatedTokens ?? 0;
    await rt.commit({ expectedHeadId: rt.headEntryId,
      controlState: { ...rt.state, stagedCompaction: { ...meta, state: "discarded", generatedTokens } },
      ...(flight?.responseEntry ? { appendEntries: [flight.responseEntry] } : {}),
      events: [{ event_type: "coding.compaction_stage_discarded", payload: { generated_tokens: generatedTokens } }],
    });
  } catch { /* Best-effort metadata: no foreground behavior depends on it. */ }
}

/** Before lease release, save a ready body for diagnostics; a new lease never trusts it. */
export async function settleStagedCompactionBeforePark(rt: Runtime): Promise<void> {
  const flight = flights.get(rt);
  if (!flight) return;
  // If a new user message races the park, the same lease can still use the ready candidate.
  if (!flight.result || !(await persistCandidate(rt, flight, flight.result))) await discardStagedCompaction(rt);
}

/** Avoid competing for the same model quota on ordinary foreground requests. */
export async function deferStagedCompaction(rt: Runtime): Promise<void> {
  const flight = flights.get(rt);
  if (!flight) return;
  if (!flight.result || !(await persistCandidate(rt, flight, flight.result))) await discardStagedCompaction(rt);
}

/** At the soft line, adopt already-finished work without waiting for an in-flight summary. */
export async function tryInstallReadyStagedCompaction(rt: Runtime, view: View): Promise<boolean> {
  const flight = flights.get(rt);
  if (!flight?.result || rt.abortSignal.aborted) return false;
  const policy = resolveCompactionPolicy(view.policy);
  if (!policy.enabled || !policy.precompute) return false;

  const preview = previewStagedCompaction(rt, view, Date.now());
  if (preview.action !== "fold" || preview.projectedTokens < Math.ceil(policy.budget * policy.precomputeTriggerRatio)) {
    return false;
  }
  const cutIndex = view.entries.findIndex(entry => entry.entry_id === flight.meta.tailStartEntryId);
  // Do not invalidate a still-valid candidate just because the soft path cannot use it yet.
  if (cutIndex <= 0 || cutIndex > preview.cutIndex) return false;
  const options = { policy: view.policy, projection: view.projection, cutIndex, reason: "auto" as const,
    maskRetained: flight.options.maskRetained, fit: createFit(rt, view) };
  const installedTokens = estimateInstalledCompaction(view.entries, flight.result, options);
  // Avoid consuming cache to install a snapshot that saves almost nothing.
  if (preview.projectedTokens - installedTokens < Math.max(64, Math.ceil(policy.budget * 0.02))) return false;
  return tryInstallStagedCompaction(rt, view, options);
}

export async function tryInstallStagedCompaction(
  rt: Runtime, view: View, options: RunEpochCompactionOptions,
): Promise<boolean> {
  const flight = flights.get(rt);
  if (!flight || options.cutIndex === undefined) return false;
  const meta = flight.meta;
  const cut = view.entries.findIndex(entry => entry.entry_id === meta.tailStartEntryId);
  const install = { ...options, cutIndex: cut, fit: createFit(rt, view),
    maskRetained: flight.options.maskRetained, summaryTokenLimit: flight.options.summaryTokenLimit };
  const prepared = cut > 0 && cut <= options.cutIndex
    ? prepareEpochCompaction(rt.state, view.entries, install) : null;
  if (!sameEpoch(rt, meta) || !view.entries.some(entry => entry.entry_id === meta.sourceHeadId) ||
      !prepared || prepared.folded[0]?.entry_id !== meta.startEntryId || prepared.lastFoldedId !== meta.endEntryId ||
      digest(prepared.folded) !== meta.sourceDigest || (!flight.result && !fits(view, provisionalEntry(prepared), install, prepared.policy.summaryMaxTokens))) {
    await discardStagedCompaction(rt);
    return false;
  }

  const started = now();
  const delivery = flight.result ? "staged_ready" : "staged_join";
  const candidate = await flight.promise;
  if (rt.abortSignal.aborted) {
    await discardStagedCompaction(rt);
    throw Object.assign(new Error("Compaction cancelled"), { code: "CANCELLED" });
  }
  if (!candidate || !sameEpoch(rt, meta) || !fits(view, candidate, install) || !(await persistCandidate(rt, flight, candidate))) {
    await discardStagedCompaction(rt);
    return false;
  }
  try {
    const installed = await installEpochCompaction(rt, { ...candidate, delivery, blockingMs: Math.round(now() - started) }, { ...install, entries: view.entries });
    if (!installed) await discardStagedCompaction(rt);
    return installed !== null;
  } finally {
    flights.delete(rt);
  }
}
