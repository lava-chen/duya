import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { activateDreamingPlugin } from "./plugin.mts";
import { scopedStoreId, type MemoryScope } from "./governance/scope.mts";
import { MemoryStore } from "./store.mts";
import { isolatedSpec } from "./runtime/dispatch.mts";
import type { ContractMemoryBinding } from "./contract-provider.mts";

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
  const bindings = new Map<string, Map<string, ContractMemoryBinding>>();
  const prefix = "/ext/contract-e2e/";
  const resource = prefix + "memory";
  let pluginClosed = false;
  const host = await ensureLocalHost({ dataDir: join(dir, "kernel"), ephemeral: true, sandbox: "enforce",
    infrastructure: { activePluginIds: [], factories: new Map([["builtin:duya-dreaming", async ({ client }, signal) =>
      activateDreamingPlugin({
        registerProvider: input => client.resources.registerProvider(input),
        unregisterProvider: value => client.resources.unregisterProvider(value),
        startServices: async () => async () => {},
        closeStores: async () => { for (const store of stores) store.close(); pluginClosed = true; },
      }, { prefix, resource, socketPath: join(dir, "provider.sock"), bindings, signal })]]) } });
  try {
    stores[0]!.setRule("build.rule", "alpha-secret");
    stores[1]!.setRule("build.rule", "beta-secret");
    await host.reconcileInfrastructure!(["builtin:duya-dreaming"]);

    const built = await build({ stdin: { resolveDir: process.cwd(), loader: "js", contents: `
      import { connectHarness } from "@duya-ai/harness-sdk";
      import { readFileSync } from "node:fs";
      const conn = await connectHarness();
      const boot = await conn.bootstrap();
      const message = await conn.receive({ timeoutMs: 10000 });
      const invoke = (action, args) => conn.contracts.invoke("memory", action, args, { onTrap: "return_pending" });
      const available = await invoke("bindings", {});
      const alpha = await invoke("page", { binding_id: "alpha", topic: "build" });
      const beta = await invoke("page", { binding_id: "beta", topic: "build" });
      let trace = "allowed";
      try { await invoke("trace", { binding_id: "alpha", query: "build" }); } catch (e) { trace = e.code; }
      let propose = "allowed";
      try { await invoke("propose", { binding_id: "alpha" }); } catch (e) { propose = e.code; }
      let databaseAccess = true;
      try { readFileSync(${JSON.stringify(join(dir, "0.sqlite"))}); } catch { databaseAccess = false; }
      const entryId = "e_" + crypto.randomUUID();
      await conn.commit({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
        headEntryId: entryId, appendEntries: [{ entry_id: entryId, kind: "test.memory.contract",
          data: { available: available.output, alpha: alpha.output, beta: beta.output, trace, propose, databaseAccess } }], terminal: true });
      await conn.close();
    ` }, bundle: true, platform: "node", target: "node22", format: "esm", minify: true, write: false });
    const name = "memory-independent-harness";
    await host.client.harnesses.register(name, isolatedSpec(built.outputFiles[0]!.text), { contractSlots: {
      memory: { slot: "memory", capability: "duya.memory.read/v1", resolved_capability: "duya.memory.read/v1",
        kind: "resource", provider_plugin_id: "builtin:duya-dreaming", resource,
        actions: ["bindings", "startup", "wiki", "page", "note"], optional: true },
    } });
    const { actor_id: actorId } = await host.client.actors.spawn({ harness_spec: { type: "template", name },
      mounts: [], grants: [{ resource_pattern: resource, actions: ["bindings", "startup", "wiki", "page", "note"],
        policy: "allow", constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null,
          allowed_programs: null, allowed_harnesses: null, max_timeout_ms: null, max_bytes: null,
          allowed_secrets: null, extra: null }, expires_at_ms: null }], correlation_id: "memory-contract-e2e",
      idempotency_key: "memory-contract-e2e", metadata: {} });
    bindings.set(actorId, new Map(scopes.map((scope, i) => [i ? "beta" : "alpha", {
      bindingId: i ? "beta" : "alpha", scope, scopeId: i ? "beta" : "alpha", store: stores[i]!,
      actions: new Set(["startup", "wiki", "page", "note"] as const), startup: stores[i]!.readStartupSummary(),
    }])));
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "start", payload: {} });
    let status = "";
    for (let i = 0; i < 200; i++) {
      status = (await host.client.actors.get(actorId)).actor.status;
      if (status === "TERMINATED" || status === "FAILED") break;
      await delay(50);
    }
    expect(status).toBe("TERMINATED");
    const entries = (await host.client.actors.entries({ actor_id: actorId, after_seq: 0, limit: 10 })).entries;
    expect(entries).toHaveLength(1);
    const result = entries[0]!.data as { available: { bindings: unknown[] }; alpha: unknown; beta: unknown;
      trace: string; propose: string; databaseAccess: boolean };
    expect(result.available.bindings).toHaveLength(2);
    expect(JSON.stringify(result.alpha)).toContain("alpha-secret");
    expect(JSON.stringify(result.alpha)).not.toContain("beta-secret");
    expect(JSON.stringify(result.beta)).toContain("beta-secret");
    expect(result.trace).toBe("CAPABILITY_DENIED");
    expect(result.propose).toBe("CAPABILITY_DENIED");
    expect(result.databaseAccess).toBe(false);
    await host.reconcileInfrastructure!([]);
    expect(pluginClosed).toBe(true);
    expect((await host.client.resources.list(prefix)).resources).toEqual([]);
  } finally {
    await host.dispose();
    if (!pluginClosed) for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
