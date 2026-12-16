import { expect, it, vi } from "vitest";
import type { ChannelMessage, JournalEvent, UserJournalEventDraft } from "@duya-ai/protocol";
import type { CodingRuntime } from "@duya/agent-coding";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { coordinatorPresentation } from "../presentation.js";
import { routeInput } from "./native-coordinator.js";
import { actionsByName, modelTools } from "./native-tools.js";
import { restoreProject } from "./project-store.js";
import { isDirectExecutionTool } from "./round-budget.js";
import { buildCoordinatorStateBlock } from "./state-block.js";

const draft = { title: "Check coverage", prompt: "Inspect existing tests." };
function fixture() {
  const events: UserJournalEventDraft[] = [];
  const delegate = vi.fn(async (_slot: string, args: { idempotencyKey: string }) =>
    ({ child_actor_id: args.idempotencyKey, harness_template: "coding" }));
  const capabilities = vi.fn(async () => ["/actors", "/fs", "/process"].map(resource_pattern => ({
    resource_pattern, actions: ["*"], policy: "allow", revoked_at_ms: null, expires_at_ms: null, constraints: {},
  })));
  const conn = { actorId: "root", contracts: { get: (name: string) => name === "coding_worker" ? { kind: "harness" } : undefined },
    actors: { capabilities, delegate } } as unknown as HarnessConnection;
  const ctx = { project: restoreProject(null, "root"), conn, events, key: "key", history: [], checkpoint: async () => {} };
  const propose = (input: unknown = draft, key = "key") => actionsByName.get("suggest_thread")!.run(input, { ...ctx, key });
  let seq = 100;
  async function decide(id: string, options: { actor?: boolean; delegated?: boolean; control?: boolean; dismiss?: boolean;
    extra?: object; crash?: boolean } = {}) {
    const msg = { seq: seq++, created_at_ms: 1, priority: options.control ? "control" : "normal",
      sender: { kind: options.actor ? "actor" : "client", id: "other" },
      payload: { kind: "project.suggestion.decide", id, action: options.dismiss ? "dismiss" : "start", ...options.extra },
    } as unknown as ChannelMessage;
    await routeInput(msg, { actorId: "root", kernel: conn, state: {
      extensionState: { "duya.coordinator": ctx.project }, delegatedTask: options.delegated ? { parentActorId: "other" } : undefined,
    }, commit: async (entry: { controlState?: { extensionState: Record<string, unknown> }; events?: UserJournalEventDraft[] }) => {
      if (options.crash) throw new Error("lost commit");
      if (entry.controlState) ctx.project = restoreProject(JSON.parse(JSON.stringify(entry.controlState.extensionState["duya.coordinator"])), "root");
      events.push(...(entry.events ?? []));
    } } as unknown as CodingRuntime);
  }
  function replay() {
    let state = coordinatorPresentation.initialize("root", "duya.coordinator/v1");
    for (const [i, draft] of events.entries()) {
      const event = { ...draft, actor_id: "root", seq: i + 1 } as JournalEvent;
      state = coordinatorPresentation.reduce(state, { type: "journal_event", event });
      state = coordinatorPresentation.reduce(state, { type: "journal_event", event });
    }
    return state;
  }
  return { ctx, propose, decide, replay, delegate, capabilities };
}

it("persists a bounded, visible proposal, not a task or worker; dismissal is final for old clicks", async () => {
  const f = fixture();
  expect(isDirectExecutionTool("suggest_thread")).toBe(false);
  expect((await modelTools(f.ctx.conn, true)).map(tool => tool.name)).not.toContain("suggest_thread");
  await f.propose();
  await f.propose(draft, "retry");
  const id = f.ctx.project.suggestedThreads![0]!.id;
  expect(f.replay().suggestedThreads).toEqual([{ ...draft, id }]);
  expect(buildCoordinatorStateBlock(f.ctx.project).join("")).toContain(draft.title);
  expect(f.ctx.project.tasks).toEqual([]);
  expect(f.ctx.project.pendingQueue).toBeUndefined();
  await f.decide(id, { dismiss: true });
  await f.decide(id);
  expect(f.replay().suggestedThreads).toEqual([]);
  expect(f.delegate).not.toHaveBeenCalled();
  await expect(f.propose({ ...draft, scope: "worktree" })).rejects.toThrow();
  await expect(f.propose({ ...draft, prompt: "x".repeat(801) })).rejects.toThrow();
  for (let i = 0; i < 4; i++) await f.propose({ ...draft, prompt: String(i) }, String(i));
  await expect(f.propose()).rejects.toThrow("Too many");
  expect(f.replay().suggestedThreads).toHaveLength(4);
});

it("refuses worker, delegated, control, substituted, stale and revoked approvals; retries without losing proposal", async () => {
  const f = fixture();
  await f.propose();
  const id = f.ctx.project.suggestedThreads![0]!.id;
  await f.decide(id, { actor: true });
  await f.decide(id, { delegated: true });
  await f.decide(id, { control: true });
  await f.decide(id, { extra: { prompt: "different assignment" } });
  await f.decide("0".repeat(32));
  f.capabilities.mockResolvedValueOnce([]);
  expect((await modelTools(f.ctx.conn)).map(tool => tool.name)).not.toContain("suggest_thread");
  f.capabilities.mockResolvedValueOnce([]);
  await f.decide(id);
  expect(f.delegate).not.toHaveBeenCalled();
  expect(f.replay().notice?.message).toContain("unavailable");
  f.delegate.mockRejectedValueOnce(new Error("busy"));
  await f.decide(id);
  expect(f.replay().suggestedThreads).toHaveLength(1);
  expect(f.replay().agents).toEqual({});
  await f.decide(id);
  expect(f.replay().suggestedThreads).toEqual([]);
});

it("uses one deterministic read-only dispatch on crash replay; no false ancestry or duplicate after commit", async () => {
  const f = fixture();
  f.ctx.project.sourceMessageSeq = 77;
  await f.propose();
  const id = f.ctx.project.suggestedThreads![0]!.id;
  await expect(f.decide(id, { crash: true })).rejects.toThrow("lost commit");
  await f.decide(id);
  await f.decide(id);
  expect(f.delegate).toHaveBeenCalledTimes(2);
  expect(f.delegate.mock.calls[0]).toEqual(f.delegate.mock.calls[1]);
  expect(f.delegate.mock.calls[0]).toMatchObject(["coding_worker", {
    initialMessage: { content: [{ text: draft.prompt }] }, readOnlyWorkspace: true, mounts: [{ mode: "read_only" }],
    grants: [{ resource_pattern: "/fs", actions: ["read", "stat", "readdir"] }, { resource_pattern: "/actors/root", actions: ["send"] }],
  }]);
  const view = f.replay();
  expect(view.userMessages).toEqual([]);
  expect(Object.values(view.agents)).toHaveLength(1);
  expect(Object.values(view.agents)[0]!.jobs![0]).not.toHaveProperty("sourceMessageSeq");
});

it("only queues after approval and does not duplicate the queued request", async () => {
  const f = fixture();
  f.ctx.project.maxConcurrentAgents = 0;
  await f.propose();
  const id = f.ctx.project.suggestedThreads![0]!.id;
  await f.decide(id);
  await f.decide(id);
  expect(f.ctx.project.pendingQueue).toHaveLength(1);
  expect(f.ctx.project.pendingQueue![0]).toMatchObject({ prompt: draft.prompt, scope: "read_only" });
  expect(f.delegate).not.toHaveBeenCalled();
  expect(f.replay().agents).toEqual({});
});
