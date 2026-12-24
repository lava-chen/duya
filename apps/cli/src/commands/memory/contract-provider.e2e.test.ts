import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { activateDreamingPlugin } from "@duya/agent-dreaming/plugin";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { isolatedSpec } from "@duya/agent-dreaming/runtime";
import { MemoryBindingRegistry } from "@duya/agent-dreaming/binding-registry";
import { createMemoryContractSession } from "@duya/agent-dreaming/host-session";

const available = process.platform === "linux" && existsSync("/usr/bin/bwrap") && existsSync(resolveKerneldBinary());
if (!available && process.env.DUYA_REQUIRE_MEMORY_CONTRACT_E2E === "1") {
  throw new Error("Memory contract E2E requires Linux, bubblewrap and a built Kernel");
}

it.skipIf(!available)("uses a real Kernel and an independent Harness to route scoped memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dream-contract-e2e-"));
  const scopes: MemoryScope[] = [
    { kind: "project", owner: "owner", project: "alpha" },
    { kind: "project", owner: "owner", project: "beta" },
  ];
  const stores = scopes.map((scope, i) => new MemoryStore(join(dir, `${i}.sqlite`), scopedStoreId(scope)));
  const bindings = new MemoryBindingRegistry();
  const prefix = "/ext/contract-e2e/";
  const resource = prefix + "memory";
  let pluginClosed = false;
  const host = await ensureLocalHost({ dataDir: join(dir, "kernel"), ephemeral: true, sandbox: "enforce",
    infrastructure: { activePluginIds: [], factories: new Map([["builtin:duya-dreaming", async ({ client }, signal) =>
      activateDreamingPlugin({
        registerProvider: input => client.resources.registerProvider(input),
        unregisterProvider: value => client.resources.unregisterProvider(value),
        startServices: async () => async () => {},
        closeStores: async () => { bindings.close(); for (const store of stores) store.close(); pluginClosed = true; },
      }, { prefix, resource, socketPath: join(dir, "provider.sock"), bindings: bindings.bindings, signal })]]) } });
  try {
    stores[0]!.setRule("build.rule", "alpha-secret");
    stores[1]!.setRule("build.rule", "beta-secret");
    await host.reconcileInfrastructure!(["builtin:duya-dreaming"]);

    const built = await build({ entryPoints: ["docs/examples/memory-harness/harness.mjs"],
      bundle: true, platform: "node", target: "node22", format: "esm", minify: true, write: false });
    const requested = scopes.map((scope, i) => ({
      bindingId: i ? "beta" : "alpha", scope, scopeId: i ? "beta" : "alpha", store: stores[i]!,
      actions: new Set(["startup", "wiki", "page", "note"] as const),
    }));
    expect(() => bindings.bind("invalid_actor", [{ ...requested[0]!, store: stores[1]! }])).toThrow();
    const session = await createMemoryContractSession({
      registry: bindings, resource, bindings: requested, grants: [], spec: isolatedSpec(built.outputFiles[0]!.text),
      register: (name, spec, contractSlots) => host.client.harnesses.register(name, spec, { contractSlots }),
      unregister: name => host.client.harnesses.unregister(name),
      spawn: (name, grants) => host.client.actors.spawn({ harness_spec: { type: "template", name },
        mounts: [], grants, correlation_id: "memory-contract-e2e",
        idempotency_key: "memory-contract-e2e", metadata: {} }),
      kill: actorId => host.client.actors.kill(actorId),
    });
    const actorId = session.actor.actor_id;
    expect(() => bindings.bind(actorId, requested)).toThrow();
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "start", payload: { databasePath: join(dir, "0.sqlite") } });
    let status = "";
    for (let i = 0; i < 200; i++) {
      status = (await host.client.actors.get(actorId)).actor.status;
      if (status === "TERMINATED" || status === "FAILED") break;
      await delay(50);
    }
    expect(status).toBe("TERMINATED");
    const entries = (await host.client.actors.entries({ actor_id: actorId, after_seq: 0, limit: 10 })).entries;
    expect(entries).toHaveLength(1);
    const result = entries[0]!.data as { available: unknown[]; tools: string[]; alpha: unknown; beta: unknown;
      trace: string; propose: string; databaseAccess: boolean };
    expect(result.available).toHaveLength(2);
    expect(result.tools).toEqual(["memory_wiki", "memory_page", "memory_note"]);
    expect(JSON.stringify(result.alpha)).toContain("alpha-secret");
    expect(JSON.stringify(result.alpha)).not.toContain("beta-secret");
    expect(JSON.stringify(result.beta)).toContain("beta-secret");
    expect(result.trace).toBe("CAPABILITY_DENIED");
    expect(result.propose).toBe("CAPABILITY_DENIED");
    expect(result.databaseAccess).toBe(false);
    await session.close();
    const proposalSession = await createMemoryContractSession({
      registry: bindings, resource, grants: [], spec: isolatedSpec(built.outputFiles[0]!.text),
      bindings: [{ ...requested[0]!, actions: new Set(["propose"] as const), readEvidence: () => ({
        format: "duya.dreaming.synthetic/v1", project_id: stores[0]!.projectId, sessions: [{ session_id: "session",
          segments: [{ segment_id: "segment", complete: true, turns: [{ turn_id: "turn", complete: true,
            entries: [{ entry_id: "entry", text: "Run the isolated test suite before release." }] }] }] }],
      }) }],
      register: (name, spec, contractSlots) => host.client.harnesses.register(name, spec, { contractSlots }),
      unregister: name => host.client.harnesses.unregister(name),
      spawn: (name, grants) => host.client.actors.spawn({ harness_spec: { type: "template", name },
        mounts: [], grants, correlation_id: "memory-proposal-e2e", idempotency_key: "memory-proposal-e2e", metadata: {} }),
      kill: id => host.client.actors.kill(id),
    });
    const proposalActor = proposalSession.actor.actor_id;
    try {
      await host.client.channels.send({ actor_id: proposalActor, priority: "normal", idempotency_key: "start",
        payload: { mode: "proposal" } });
      await expect.poll(async () => (await host.client.actors.get(proposalActor)).actor.status,
        { timeout: 10_000 }).toBe("TERMINATED");
      const outcome = (await host.client.actors.entries({ actor_id: proposalActor, after_seq: 0, limit: 10 })).entries[0]!.data;
      expect(outcome).not.toHaveProperty("error");
      expect(outcome).toMatchObject({ tools: ["memory_propose"], read: "PERMISSION_DENIED",
        proposal: { candidate_id: expect.any(String) } });
      expect(stores[0]!.show().entries.map(entry => entry.key)).not.toContain("release.tests");
    } finally { await proposalSession.close(); }
    await host.reconcileInfrastructure!([]);
    expect(pluginClosed).toBe(true);
    expect(() => bindings.bind(actorId, requested)).toThrow();
    expect((await host.client.resources.list(prefix)).resources).toEqual([]);
  } finally {
    await host.dispose();
    if (!pluginClosed) for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
