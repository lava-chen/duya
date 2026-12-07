import { describe, expect, it } from "vitest";
import type { CapabilityGrant } from "@duya-ai/protocol";
import { codingToolVisible, processDecision } from "../tools/registry.js";
import { buildRoleGrants, defaultRolePolicies, RolePolicies } from "./roles.js";
import { createProcessTool } from "../tools/shell.js";
import type { ToolInvokeContext } from "../shared.js";

const parent: CapabilityGrant = {
  grant_id: "parent", actor_id: "a", resource_pattern: "*", actions: ["*"], policy: "allow",
  constraints: {
    path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
    allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null,
  },
  created_at_ms: 0, expires_at_ms: null, revoked_at_ms: null,
};

describe("role policies", () => {
  it("restricts read-only roles to structured read commands", () => {
    const grants = buildRoleGrants(defaultRolePolicies.reviewer!, [parent])
      .map((grant, i) => ({ ...grant, grant_id: String(i), actor_id: "child", created_at_ms: 0, revoked_at_ms: null }));
    const env = Object.fromEntries(Object.entries(grants.find((grant) => grant.resource_pattern === "/process")!
      .constraints.required_env_vars ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    expect(processDecision(grants, "/usr/bin/git", ["status"], "/workspace", 60_000, Date.now(), env)).toBe("allow");
    expect(processDecision(grants, "/usr/bin/git", ["status"], "/workspace")).toBe("deny");
    for (const args of [
      ["-c", "core.fsmonitor=evil", "status"],
      ["status", "--output=somewhere"],
      ["status", "--ext-diff"],
      ["commit"], ["checkout"], ["reset"],
    ]) expect(processDecision(grants, "/usr/bin/git", args, "/workspace", 60_000, Date.now(), env)).toBe("deny");
    expect(processDecision(grants, "/bin/sh", ["-c", "git status > file"], "/workspace")).toBe("deny");
    const mounts = [{ virtual_path: "/workspace", mode: "read_only" as const }];
    expect(codingToolVisible({ kind: "process", mode: "shell" }, grants, mounts, null, "/workspace")).toBe(false);
    expect(codingToolVisible({ kind: "process", mode: "direct" }, grants, mounts, null, "/workspace")).toBe(true);
    expect(codingToolVisible({ kind: "filesystem", actions: ["write"] }, grants, mounts, null, "/workspace")).toBe(false);
  });

  it("retains only the concrete model the parent can delegate", () => {
    const grants = buildRoleGrants(defaultRolePolicies.explorer!, [{
      ...parent, resource_pattern: "/models/fixture", actions: ["complete"], policy: "ask",
    }]);
    expect(grants).toEqual([expect.objectContaining({
      resource_pattern: "/models/fixture", actions: ["complete"], policy: "ask",
    })]);
  });

  it("permits registering and overriding role configurations", () => {
    const roles = new RolePolicies();
    const policy = { readOnlyWorkspace: true, rules: [] };
    roles.register("reviewer", policy);
    roles.register("custom", policy);
    expect(roles.get("reviewer")).toBe(policy);
    expect(roles.get("custom")).toBe(policy);
  });

  it("rejects unsafe direct calls before invoking the Kernel", async () => {
    const grants = buildRoleGrants(defaultRolePolicies.reviewer!, [parent])
      .map((grant, i) => ({ ...grant, grant_id: String(i), actor_id: "child", created_at_ms: 0, revoked_at_ms: null }));
    let invocations = 0;
    const context = {
      idempotencyKey: "tool:test",
      mounts: [{ virtual_path: "/workspace", mode: "read_only" }],
      kernel: {
        actors: { async capabilities() { return grants; } },
        async invoke() { invocations++; return { output: { exit_code: 0 } }; },
      },
    } as unknown as ToolInvokeContext;
    for (const input of [
      { program: "/usr/bin/git", args: ["-c", "core.fsmonitor=evil", "status"] },
      { program: "/usr/bin/git", args: ["status", "--output=bad"] },
      { program: "/usr/bin/git", args: ["commit"] },
      { program: "/bin/sh", args: ["-c", "git status > file"] },
    ]) {
      const result = await createProcessTool().execute(input, context);
      expect(result).toMatchObject({ kind: "done", ok: false });
    }
    expect(invocations).toBe(0);
  });
});
