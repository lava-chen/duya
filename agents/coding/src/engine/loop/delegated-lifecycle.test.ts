import { expect, it, vi } from "vitest";
import type { CapabilityGrant, ChannelMessage, StateEntryRecord } from "@duya-ai/protocol";
import type { CodingControlState } from "../../protocol.js";
import type { RuntimeHandle } from "../shared.js";
import { createCodingActor } from "./actor.js";

it.each(["one_shot", "reusable"] as const)("replays a completed %s task and selects its lifecycle", async (mode) => {
  const actor = createCodingActor();
  const state = { ...actor.initialState(), turnStatus: "completed", turnId: "turn", phase: "idle",
    delegatedTask: { parentActorId: "parent", taskId: "task", mode } };
  const result = { task_id: "task", status: "completed", summary: "finished", changed_files: [],
    verification: [], artifacts: [], open_questions: [] };
  const send = vi.fn(async () => ({}));
  const exitNormally = vi.fn(async () => {});
  const parkWithOutcome = vi.fn(async () => ({ status: "parked" }));
  const commit = vi.fn(async () => ({}));
  const rt = { state, readEntries: async () => [{ kind: "coding.subagent_result", data: result }],
    commit, kernel: { actors: { send } }, exitNormally, parkWithOutcome } as never;
  await actor.onResume?.(rt);
  expect(commit).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ target_actor_id: "parent", correlation_id: "task" }));
  expect(exitNormally).toHaveBeenCalledTimes(mode === "one_shot" ? 1 : 0);
  expect(parkWithOutcome).toHaveBeenCalledTimes(mode === "reusable" ? 1 : 0);
});

it("does not mistake ordinary first actor messages for Kernel-stamped delegations", async () => {
  const actor = createCodingActor();
  const commit = vi.fn(async () => ({}));
  const rt = { state: actor.initialState(), commit } as never;
  await actor.onMessage({
    seq: 1, priority: "normal", idempotency_key: "ordinary",
    sender: { kind: "actor", id: "sender" }, causation_ref: "sender:11",
    payload: { kind: "user_msg", delegation: { task_id: "t", mode: "one_shot", model_profile: "not-authorized" } },
  } as never, rt);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ ackedSeqs: [1] });
});

it("does not trust a non-Kernel cancellation control message", async () => {
  const actor = createCodingActor();
  const commit = vi.fn(async () => ({}));
  const rt = { state: { ...actor.initialState(), activeTurnId: "turn", turnStatus: "streaming" }, commit } as never;
  await actor.onMessage({
    seq: 2, priority: "control", sender: { kind: "actor", id: "sender" },
    payload: { kind: "cancelled" },
  } as never, rt);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ ackedSeqs: [2] });
});

function modelGrant(resource: string, overrides: Partial<CapabilityGrant> = {}): CapabilityGrant {
  return {
    actor_id: "worker", grant_id: resource, resource_pattern: resource, actions: ["complete"],
    policy: "allow", created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
    constraints: {}, ...overrides,
  } as CapabilityGrant;
}

function assignment(seq: number, taskId: string, profile?: unknown): ChannelMessage {
  return {
    seq, sender: { kind: "actor", id: "parent" }, priority: "normal",
    idempotency_key: seq === 1 ? "init:spawn" : `assign:${taskId}`,
    causation_ref: seq === 1 ? "parent:1" : null, correlation_id: taskId, created_at_ms: seq,
    payload: { kind: "user_msg", content: [{ type: "text", text: "Review." }],
      delegation: { task_id: taskId, mode: "reusable", ...(profile === undefined ? {} : { model_profile: profile }) } },
  } as ChannelMessage;
}

function workerRuntime(initial: CodingControlState, grants: CapabilityGrant[] | (() => CapabilityGrant[]),
  restored: StateEntryRecord[] = []) {
  let state = initial;
  const entries = [...restored];
  const send = vi.fn(async () => ({}));
  const invoke = vi.fn(async (_resource: string) => ({ call_id: "reply", output: {
    content: [{ type: "text", text: "Reviewed" }], stopReason: "end_turn",
    usage: { inputTokens: 5, outputTokens: 3 },
  } }));
  const runtime = {
    actorId: "worker", get state() { return state; }, extensions: [], resources: { list: async () => [] },
    entries, mounts: [], kernel: { invoke, actors: { send, capabilities: async () => typeof grants === "function" ? grants() : grants } },
    readEntries: async () => entries,
    parkWithOutcome: async () => ({ status: "parked" }),
    commit: async (patch: { controlState?: CodingControlState; appendEntries?: Record<string, unknown>[] }) => {
      if (patch.controlState) state = structuredClone(patch.controlState);
      for (const entry of patch.appendEntries ?? []) {
        entries.push({ ...entry, entry_id: entry.entryId ?? String(entries.length) } as StateEntryRecord);
      }
    },
  };
  return { get state() { return state; }, rt: runtime as unknown as RuntimeHandle<CodingControlState>, invoke, send, entries };
}

it("pins the authenticated spawn profile across later jobs and checkpoint recovery", async () => {
  const options = { modelProfile: "default", tools: [] };
  const grants = [modelGrant("/models/*"), modelGrant("/models/worker-model")];
  const actor = createCodingActor(options);
  const first = workerRuntime(actor.initialState(), grants);
  await actor.onMessage(assignment(1, "task-one", "worker-model"), first.rt);
  expect(first.invoke.mock.calls.map(call => call[0])).toEqual(["/models/worker-model"]);
  expect(first.state.delegatedTask).toMatchObject({ taskId: "task-one", modelProfile: "worker-model" });
  const restarted = createCodingActor(options);
  const next = workerRuntime(JSON.parse(JSON.stringify(first.state)), grants, first.entries);
  await restarted.onMessage(assignment(2, "task-two"), next.rt);
  expect(next.invoke.mock.calls.map(call => call[0])).toEqual(["/models/worker-model"]);
  expect(next.state.delegatedTask).toMatchObject({ taskId: "task-two", modelProfile: "worker-model" });
  for (const [seq, taskId, profile] of [
    [3, "task-three", "different-model"],
    [4, "task-four", "worker-model"],
  ] as const) {
    await restarted.onMessage(assignment(seq, taskId, profile), next.rt);
    expect(next.invoke).toHaveBeenCalledOnce();
    expect(next.state.delegatedTask?.modelProfile).toBe("worker-model");
    expect(next.send).toHaveBeenLastCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ result: expect.objectContaining({
        task_id: taskId, status: "failed", summary: expect.stringContaining("initial spawn"),
      }) }),
    }));
  }
});

it.each([
  ["wildcard only", [modelGrant("/models/*")], "worker-model"],
  ["revoked", [modelGrant("/models/worker-model", { revoked_at_ms: 2 })], "worker-model"],
  ["expired", [modelGrant("/models/worker-model", { expires_at_ms: 2 })], "worker-model"],
  ["denied", [modelGrant("/models/worker-model", { policy: "deny" }), modelGrant("/models/worker-model")], "worker-model"],
  ["non-completion grant", [modelGrant("/models/worker-model", { actions: ["discover"] })], "worker-model"],
  ["invalid", [], "../invalid"],
] as const)("fails closed for a %s explicit profile", async (_case, grants, profile) => {
  const actor = createCodingActor({ tools: [] });
  const runtime = workerRuntime(actor.initialState(), [...grants]);
  await actor.onMessage(assignment(1, "task-one", profile), runtime.rt);
  expect(runtime.invoke).not.toHaveBeenCalled();
  expect(runtime.state.turnStatus).toBe("failed");
  expect(runtime.send).toHaveBeenCalledWith(expect.objectContaining({
    payload: expect.objectContaining({ result: expect.objectContaining({ task_id: "task-one", status: "failed" }) }),
  }));
});

it("rejects a revoked pinned profile after recovery rather than using wildcard access", async () => {
  const actor = createCodingActor({ tools: [] });
  const rt = workerRuntime({
    ...actor.initialState(), modelProfile: "worker-model", turnStatus: "streaming",
    phase: "running", activeTurnId: "recovered-turn", turnId: "recovered-turn",
    delegatedTask: { parentActorId: "parent", taskId: "task", mode: "reusable", modelProfile: "worker-model" },
  }, [modelGrant("/models/*")]);
  await actor.onResume?.(rt.rt);
  expect(rt.invoke).not.toHaveBeenCalled();
  expect(rt.state.turnStatus).toBe("failed");
});


it("rechecks pinned access at invocation after context preparation", async () => {
  const actor = createCodingActor({ tools: [] });
  let checks = 0;
  const rt = workerRuntime(actor.initialState(), () => ++checks === 1
    ? [modelGrant("/models/worker-model")] : [modelGrant("/models/*")]);
  await actor.onMessage(assignment(1, "task", "worker-model"), rt.rt);
  expect(checks).toBe(2);
  expect(rt.invoke).not.toHaveBeenCalled();
  expect(rt.state.turnStatus).toBe("failed");
});


it("persists a rejected initial profile so even a follow-up after restart cannot run the default", async () => {
  const opts = { tools: [], modelProfile: "default" };
  const actor = createCodingActor(opts);
  const grants = [modelGrant("/models/default")];
  const first = workerRuntime(actor.initialState(), grants);
  await actor.onMessage(assignment(1, "initial", null), first.rt);
  expect(first.invoke).not.toHaveBeenCalled();
  expect(first.state.delegatedTask?.modelProfileRejected).toBe(true);
  const restarted = createCodingActor(opts);
  const next = workerRuntime(JSON.parse(JSON.stringify(first.state)), grants, first.entries);
  await restarted.onMessage(assignment(2, "followup"), next.rt);
  expect(next.invoke).not.toHaveBeenCalled();
  expect(next.state.delegatedTask?.modelProfileRejected).toBe(true);
  expect(next.send).toHaveBeenLastCalledWith(expect.objectContaining({
    payload: expect.objectContaining({ result: expect.objectContaining({
      task_id: "followup", status: "failed", summary: expect.stringContaining("Invalid explicit"),
    }) }),
  }));
});

const recoveryChild = "act_01M9AYKGZ7HTJQPPVWV3N8E35V";
const failedChild = { task_id: "review-task", status: "failed", failure_code: "EFFECT_UNKNOWN", summary: "Lost receipt",
  changed_files: [], verification: [], artifacts: [], open_questions: [] };

it("wakes an idle supervisor with one verified failure and sends the cause to its model", async () => {
  const actor = createCodingActor({ tools: [] });
  const owner = workerRuntime({ ...actor.initialState(), childAgents: {
    [recoveryChild]: { name: "Reviewer", role: "reviewer", taskId: "review-task", mode: "reusable" },
  } }, [modelGrant("/models/*")]);
  const report = {
    seq: 7, priority: "normal", sender: { kind: "actor", id: recoveryChild },
    idempotency_key: "subagent-result:review-task", correlation_id: "review-task",
    payload: { kind: "coding.subagent_result", result: failedChild },
  } as ChannelMessage;
  await actor.onMessage(report, owner.rt);
  expect(actor.hasIdleWork?.(owner.rt)).toBe(true);
  await actor.onMessage({ ...report, seq: 8 }, owner.rt);
  expect(owner.entries.filter(entry => entry.kind === "coding.subagent_report")).toHaveLength(1);
  expect(await actor.runIdleWork?.(owner.rt, async () => false)).toBe(false);
  expect(owner.invoke).not.toHaveBeenCalled();
  expect(await actor.runIdleWork?.(owner.rt, async () => true)).toBe(true);
  expect(owner.invoke).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(owner.invoke.mock.calls)).toContain("EFFECT_UNKNOWN");
  expect(JSON.stringify(owner.invoke.mock.calls)).toContain("reuse_if_available");
  expect(actor.hasIdleWork?.(owner.rt)).toBe(false);
});

it("recovers a terminal child without requiring the child to send a report; ignores spoofed exits", async () => {
  const actor = createCodingActor({ tools: [] });
  const owner = workerRuntime({ ...actor.initialState(), childAgents: {
    [recoveryChild]: { role: "worker", taskId: "review-task", mode: "one_shot" },
  } }, []);
  owner.rt.kernel.actors.entries = vi.fn(async () => ({ entries: [{ kind: "coding.subagent_result", data: failedChild }] })) as never;
  const exit = {
    seq: 13, priority: "control", sender: { kind: "system", id: "kernel" },
    idempotency_key: `child_exited:${recoveryChild}`,
    payload: { kind: "child_exited", child_actor_id: recoveryChild, status: "FAILED" },
  } as ChannelMessage;
  await actor.onMessage({ ...exit, sender: { kind: "actor", id: "untrusted" } }, owner.rt);
  expect(actor.hasIdleWork?.(owner.rt)).toBe(false);
  await actor.onMessage(exit, owner.rt);
  const report = owner.entries.find(entry => entry.kind === "coding.subagent_report");
  expect(report?.data).toMatchObject({ continuation: "replacement_if_safe", failure_code: "EFFECT_UNKNOWN" });
  expect(actor.hasIdleWork?.(owner.rt)).toBe(true);
});

it("records failures from a recovery assignment without waking another retry", async () => {
  const actor = createCodingActor({ tools: [] });
  const owner = workerRuntime({ ...actor.initialState(), childAgents: {
    [recoveryChild]: { role: "worker", taskId: "review-task", mode: "reusable", triageAssignment: true },
  } }, []);
  await actor.onMessage({
    seq: 7, priority: "normal", sender: { kind: "actor", id: recoveryChild },
    idempotency_key: "subagent-result:review-task", correlation_id: "review-task",
    payload: { kind: "coding.subagent_result", result: failedChild },
  } as ChannelMessage, owner.rt);
  expect(owner.entries.some(entry => entry.kind === "coding.subagent_report")).toBe(true);
  expect(actor.hasIdleWork?.(owner.rt)).toBe(false);
});
