import { describe, expect, it, vi } from "vitest";
import { parsePluginManifest, resolveContractBindings, type SlotContractBinding } from "@duya/plugin";
import { createSubagentExtension } from "./engine/tools/agents.js";
import { buildCodingGrants, codingAllowedHarnesses } from "./permissions.js";

describe("coding spawn harness allow list and slot delegation", () => {
  it("keeps the built-in template and never emits an unconstrained /actors spawn grant", () => {
    expect(codingAllowedHarnesses(["alt-worker"])).toEqual(["duya-coding", "alt-worker"]);
    expect(codingAllowedHarnesses([" duya-coding ", "alt-worker", "alt-worker"])).toEqual([
      "duya-coding",
      "alt-worker",
    ]);
    const grants = buildCodingGrants("ask", { extraHarnesses: ["alt-worker"] });
    const spawnGrants = grants.filter(
      (rule) => rule.resource_pattern === "/actors" && rule.actions.includes("spawn"),
    );
    expect(spawnGrants).toHaveLength(1);
    expect(spawnGrants[0]?.constraints.allowed_harnesses).toEqual(["duya-coding", "alt-worker"]);
    const listGrant = grants.find(
      (rule) => rule.resource_pattern === "/actors" && rule.actions.includes("list"),
    );
    expect(listGrant?.actions).toEqual(["list"]);
  });

  it("derives harness allowlist and attenuated resource service grants from ContractBindingPlan", () => {
    const resolved = resolveContractBindings({
      pinnedPluginIds: ["builtin:duya-coding"],
      plugins: [
        {
          pluginDir: "/coding",
          source: "builtin",
          manifest: parsePluginManifest({
            schemaVersion: 1,
            id: "builtin:duya-coding",
            version: "0.1.0",
            agent: {
              name: "coding",
              harnessName: "duya-coding",
              version: "0.1.0",
              entrypoint: { program: "node", args: ["./cli.js"] },
              protocol: { id: "duya.coding/v1" },
            },
            contracts: {
              provides: [{ kind: "harness", id: "duya.harness.worker/v1", harnessName: "duya-coding", trustTier: "in-process-trusted" }],
              consumes: [
                { slot: "worker", capability: "duya.harness.worker/v1", optional: true },
                {
                  slot: "memory",
                  capability: "duya.memory.read/v1",
                  optional: true,
                  authority: { allowedActions: ["query"] },
                },
              ],
            },
          }),
        },
        {
          pluginDir: "/alt",
          source: "user",
          manifest: parsePluginManifest({
            schemaVersion: 1,
            id: "fixture:alt-worker",
            version: "0.1.0",
            agent: {
              name: "alt-worker",
              harnessName: "alt-worker",
              version: "0.1.0",
              entrypoint: { program: "node", args: ["./worker.js"] },
              protocol: { id: "fixture.alt/v1" },
            },
            contracts: {
              provides: [{ kind: "harness", id: "duya.harness.worker/v1", harnessName: "alt-worker", priority: 200, trustTier: "in-process-trusted" }],
            },
          }),
        },
        {
          pluginDir: "/dreaming",
          source: "user",
          manifest: parsePluginManifest({
            schemaVersion: 1,
            id: "fixture:dreaming",
            version: "0.1.0",
            contracts: {
              provides: [{
                kind: "resource",
                id: "duya.memory.read/v1",
                resource: "/ext/memory/dreaming",
                actions: ["query", "write"],
              }],
            },
          }),
        },
      ],
    });

    const grants = buildCodingGrants("ask", { contractPlan: resolved.plan });
    const spawnGrant = grants.find(
      (rule) => rule.resource_pattern === "/actors" && rule.actions.includes("spawn"),
    );
    expect(spawnGrant?.constraints.allowed_harnesses).toEqual(["alt-worker", "duya-coding"]);
    expect(grants.find((rule) => rule.resource_pattern === "/ext/memory/dreaming")).toMatchObject({
      actions: ["query"],
      policy: "allow",
    });
  });

  it("advertises bound slots and spawns by slot while enforcing slot readOnlyWorkspace ceiling", async () => {
    const workerSlot: SlotContractBinding = {
      slot: "worker",
      capability: "duya.harness.worker/v1",
      resolvedCapability: "duya.harness.worker/v1",
      kind: "harness",
      providerPluginId: "fixture:alt-worker",
      providerVersion: "0.1.0",
      harnessName: "alt-worker",
      optional: true,
      authority: { readOnlyWorkspace: true },
      source: "slot_binding",
    };
    const extension = createSubagentExtension({ slotBindings: { worker: workerSlot } });
    const spawnTool = extension.tools?.[0]!;
    const properties = spawnTool.definition.inputSchema.properties as {
      slot?: { description?: string };
      harnessTemplate?: { description?: string };
    };
    expect(properties.slot?.description).toContain('"worker" -> alt-worker');
    expect(properties.harnessTemplate?.description).toContain('default "duya-coding"');
    expect(properties.harnessTemplate?.description).toContain("alt-worker");

    const spawnAttenuated = vi.fn(async () => ({ actorId: "act_child" }));
    const ctx = {
      actorId: "act_parent",
      idempotencyKey: "idem_1",
      workspace: { cwd: "/workspace", roots: [{ path: "/workspace", mode: "read_write" as const }] },
      kernel: {
        actors: {
          capabilities: async () => [
            {
              grant_id: "g1",
              actor_id: "act_parent",
              resource_pattern: "/actors/*",
              actions: ["send"],
              policy: "allow" as const,
              constraints: {
                path_prefixes: null,
                allowed_hosts: null,
                allowed_methods: null,
                allowed_programs: null,
                allowed_harnesses: null,
                max_timeout_ms: null,
                max_bytes: null,
                allowed_secrets: null,
                extra: null,
              },
              expires_at_ms: null,
              revoked_at_ms: null,
              created_at_ms: 0,
            },
          ],
        },
      },
      spawnAttenuated,
    } as unknown as Parameters<typeof spawnTool.execute>[1];

    const ok = await spawnTool.execute({ prompt: "Run checks", slot: "worker", role: "worker" }, ctx);
    expect(ok).toMatchObject({
      kind: "done",
      ok: true,
      output: { child_actor_id: "act_child", harnessTemplate: "alt-worker", slot: "worker" },
    });
    expect(spawnAttenuated).toHaveBeenCalledWith(
      expect.objectContaining({
        harnessTemplate: "alt-worker",
        mounts: [{ fromParentPath: "/workspace", asChildPath: "/workspace", mode: "read_only" }],
        metadata: expect.objectContaining({ slot: "worker" }),
      }),
    );

    const unknownSlot = await spawnTool.execute({ prompt: "Run checks", slot: "missing" }, ctx);
    expect(unknownSlot).toMatchObject({ kind: "done", ok: false });
  });
});
