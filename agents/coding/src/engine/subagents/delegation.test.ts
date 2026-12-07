import { expect, it, vi } from "vitest";
import type { CodingControlState } from "../../protocol.js";
import type { RuntimeHandle } from "../shared.js";
import { buildDelegatedGrants, publishDelegatedResult } from "./delegation.js";
import { defaultRolePolicies } from "./roles.js";
import type { CapabilityGrant } from "@duya-ai/protocol";

it("commits before sending and reuses the committed result on replay", async () => {
  const result = { task_id: "task-1", status: "completed" as const, summary: "done", changed_files: [],
    verification: [], artifacts: [], open_questions: [] };
  const entries: unknown[] = [];
  const commit = vi.fn(async ({ appendEntries }) => {
    entries.push({ ...appendEntries[0], entry_seq: 1 });
  });
  const send = vi.fn(async () => {
    expect(entries).toHaveLength(1);
  });
  const rt = { readEntries: async () => entries, commit, kernel: { actors: { send } } } as unknown as RuntimeHandle<CodingControlState>;
  const task = { parentActorId: "parent", taskId: "task-1", mode: "one_shot" as const };
  await publishDelegatedResult(rt, task, result);
  await publishDelegatedResult(rt, task, { ...result, summary: "different replay" });
  expect(commit).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
});

it("narrows receipt authority to the parent and never delegates actor spawn to an explorer", () => {
  const grant = { grant_id: "actors", actor_id: "parent", resource_pattern: "/actors/*", actions: ["send", "spawn"],
    policy: "allow", expires_at_ms: null, revoked_at_ms: null, created_at_ms: 0,
    constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, allowed_secrets: null, max_timeout_ms: null, max_bytes: null, extra: null } } as CapabilityGrant;
  const result = buildDelegatedGrants(defaultRolePolicies.explorer!, [grant], "parent");
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ resource_pattern: "/actors/parent", actions: ["send"] });
  expect(() => buildDelegatedGrants(defaultRolePolicies.explorer!, [], "parent")).toThrow();
});
