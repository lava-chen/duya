import { expect, it } from "vitest";
import type { ChannelMessage, UserJournalEventDraft } from "@duya-ai/protocol";
import type { CodingRuntime } from "@duya/agent-coding";
import { routeInput } from "./native-coordinator.js";
import { restoreProject } from "./project-store.js";

function fixture(status: "reported" | "verified") {
  let project = restoreProject(null, "root");
  project.agents.push({
    id: "act_worker", label: "Reader", harness: "coding", mode: "worker", status: "PARKED",
    jobs: { job_test: { jobId: "job_test", goal: "A job", status, startedAtMs: 1, updatedAtMs: 1 } },
  });
  const events: UserJournalEventDraft[] = [];
  const run = (seq: number, sender: ChannelMessage["sender"], actorId = "act_worker") =>
    routeInput({
      seq, created_at_ms: 1, priority: "normal", sender,
      payload: { kind: "project.job.accept", actor_id: actorId, job_id: "job_test" },
    } as ChannelMessage, {
      actorId: "root",
      state: { extensionState: { "duya.coordinator": project } },
      kernel: { actorId: "root" },
      config: {},
      commit: async (result: { events?: UserJournalEventDraft[]; controlState?: { extensionState?: Record<string, unknown> } }) => {
        if (result.events) events.push(...result.events);
        const checkpoint = result.controlState?.extensionState?.["duya.coordinator"];
        if (checkpoint) project = restoreProject(JSON.parse(JSON.stringify(checkpoint)), "root");
      },
    } as unknown as CodingRuntime);
  return { run, events, status: () => project.agents[0]?.jobs?.job_test?.status };
}
const user = { kind: "client", id: "client" } as const;
it("accepts an exact verified job once, only from a client", async () => {
  const f = fixture("verified");
  expect(f.status()).toBe("verified");
  await f.run(1, { kind: "actor", id: "act_worker" });
  expect(f.status()).toBe("verified");
  await f.run(2, user, "act_other");
  expect(f.status()).toBe("verified");
  await f.run(3, user);
  await f.run(4, user);
  expect(f.status()).toBe("closed");
  expect(f.events.filter(event => event.event_type === "coordinator.agent.updated")).toHaveLength(1);
});
it("does not treat a reported outcome as accepted", async () => {
  const f = fixture("reported");
  await f.run(1, user);
  expect(f.status()).toBe("reported");
  expect(f.events.at(-1)?.event_type).toBe("coordinator.notice");
});
