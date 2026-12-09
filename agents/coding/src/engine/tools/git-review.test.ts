import { expect, it, vi } from "vitest";
import type { CapabilityGrant } from "@duya-ai/protocol";
import type { ToolInvokeContext } from "../shared.js";
import { buildRoleGrants, defaultRolePolicies } from "../subagents/roles.js";
import { createGitReviewTools } from "./git-review.js";
import { codingToolVisible } from "./registry.js";

const parent: CapabilityGrant = {
  grant_id: "parent", actor_id: "outer", resource_pattern: "*", actions: ["*"], policy: "allow",
  constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null },
  created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
};
const grants = buildRoleGrants(defaultRolePolicies.reviewer!, [parent]).map((grant, index) => ({
  ...parent, ...grant, grant_id: String(index), actor_id: "reviewer",
}));
const mounts = [{ virtual_path: "/workspace", mode: "read_only" as const }];

it("advertises fixed Git requests only when the current grants match", () => {
  const [status,diff] = createGitReviewTools("/workspace");
  for (const tool of [status!,diff!]) {
    expect(codingToolVisible(tool.capability,grants,mounts,null,"/workspace")).toBe(true);
    expect(codingToolVisible(tool.capability,grants.map(grant => grant.resource_pattern === "/process"
      ? { ...grant, policy: "deny" } : grant),mounts,null,"/workspace")).toBe(false);
    expect(codingToolVisible(tool.capability,grants,[],null,"/workspace")).toBe(false);
  }
});

it("rejects raw options and tracks a literal filename through an exact, approvable request", async () => {
  const [,diff] = createGitReviewTools("/workspace");
  const invoke = vi.fn(async () => ({ effect_status: "trap_pending", trap_id: "approval", call_id: "call" }));
  let active = grants;
  const context = { mounts, idempotencyKey: "test-git", kernel: {
    actors: { capabilities: async () => active }, invoke,
  } } as unknown as ToolInvokeContext;

  for (const input of [{ args: ["--output=bad"] }, { path: "../outside" }, { path: "/tmp/outside" },
    { path: ".git/config" }, { cwd: "/tmp" }]) {
    expect(await diff!.execute(input,context)).toMatchObject({ kind: "done", ok: false });
  }
  expect(invoke).not.toHaveBeenCalled();
  active = grants.map(grant => grant.resource_pattern === "/process" ? { ...grant, policy: "ask" } : grant);
  expect(await diff!.execute({ staged:true, path:"docs/[literal].md" },context)).toMatchObject({
    kind:"trap_pending",trapId:"approval",args:{program:"/usr/bin/git",cwd:"/workspace",
      args:["diff","--no-ext-diff","--no-textconv","--no-color","--ignore-submodules=all","--cached","--",":(literal)docs/[literal].md"]},
  });
  expect(invoke).toHaveBeenCalledTimes(1);
});
