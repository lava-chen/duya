import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import Ajv from "ajv";
import { describe, expect, it, vi } from "vitest";
import { MEMORY_ACTION_SCHEMAS, SESSION_EVIDENCE_SCHEMA } from "@duya-ai/harness-sdk/memory-contract";
import { parsePluginManifest, resolveContractBindings, buildContractSlotGrants } from "@duya/plugin";
import { createContractMemoryProvider, startContractMemoryProvider, type ContractMemoryBinding } from "./contract-provider.mts";
import { scopedStoreId, type MemoryScope } from "./governance/scope.mts";
import { activateDreamingPlugin } from "./plugin.mts";
import { MemoryStore } from "./store.mts";

const actionSchema = new Ajv({ strict: false });
const validate = (action: keyof typeof MEMORY_ACTION_SCHEMAS, output: unknown) => {
  const check = actionSchema.compile(MEMORY_ACTION_SCHEMAS[action].output as object);
  expect(check(output), JSON.stringify(check.errors)).toBe(true);
};

describe("semantic memory contract provider", () => {
  it("defines closed request and completed-turn evidence schemas", () => {
    const request = actionSchema.compile(MEMORY_ACTION_SCHEMAS.wiki.input as object);
    expect(request({ binding_id: "scope-1", query: "build" })).toBe(true);
    expect(request({ binding_id: "scope-1", query: "build", project_id: "other" })).toBe(false);
    const evidence = actionSchema.compile(SESSION_EVIDENCE_SCHEMA as object);
    const valid = { format: "duya.session-evidence/v1", harness_id: "coding", actor_id: "actor-1",
      session_id: "actor-1", project_scope: "project-1", watermark: 3,
      redaction: { policy: "credential-v1", redactions: 0 }, turns: [{ turn_id: "turn-1", complete: true,
        entries: [{ entry_id: "entry-1", entry_seq: 3, text: "The test passed." }] }] };
    expect(evidence(valid)).toBe(true);
    expect(evidence({ ...valid, turns: [{ ...valid.turns[0], complete: false }] })).toBe(false);
  });

  it("discovers the plugin contract without deriving a memory grant", () => {
    const manifest = parsePluginManifest(JSON.parse(readFileSync(new URL("../duya-plugin.json", import.meta.url), "utf8")));
    const consumer = parsePluginManifest({ schemaVersion: 1, id: "test:consumer", version: "1.0.0",
      contracts: { consumes: [{ slot: "memory", kind: "resource", capability: "duya.memory.read/v1", optional: true }] } });
    const resolution = resolveContractBindings({ plugins: [
      { pluginDir: "/dreaming", source: "bundled", manifest },
      { pluginDir: "/consumer", source: "user", manifest: consumer },
    ] });
    expect(resolution.plan.consumers[consumer.id]?.slots.memory?.providerPluginId).toBe(manifest.id);
    expect(buildContractSlotGrants(resolution.plan, consumer.id)).toEqual([]);
    const disabled = resolveContractBindings({ plugins: [
      { pluginDir: "/dreaming", source: "bundled", manifest },
      { pluginDir: "/consumer", source: "user", manifest: consumer },
    ], config: { disabled: [manifest.id] } });
    expect(disabled.plan.consumers[consumer.id]?.slots.memory).toBeUndefined();
  });

  it("routes authorized bindings, pins startup, reads the latest approved view, and honors revocation", () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-contract-"));
    const scopes: MemoryScope[] = [
      { kind: "project", owner: "owner", project: "alpha" },
      { kind: "project", owner: "owner", project: "beta" },
    ];
    const stores = scopes.map((scope, i) => new MemoryStore(join(dir, `${i}.db`), scopedStoreId(scope)));
    try {
      stores[0]!.setRule("build.rule", "alpha-only");
      stores[1]!.setRule("build.rule", "beta-only");
      const make = (i: number): ContractMemoryBinding => ({
        bindingId: `binding-${i}`, scope: scopes[i]!, scopeId: `scope-${i}`,
        actions: new Set(["startup", "wiki", "page", "note"]), store: stores[i]!,
        startup: stores[i]!.readStartupSummary(),
      });
      const bindings = new Map([["actor", new Map([["binding-0", make(0)], ["binding-1", make(1)]])]]);
      const call = createContractMemoryProvider(bindings);
      validate("bindings", call("actor", "bindings", {}));
      const first = call("actor", "startup", { binding_id: "binding-0", max_bytes: 4096 });
      validate("startup", first);
      stores[0]!.setRule("build.new", "fresh-alpha");
      expect(call("actor", "startup", { binding_id: "binding-0" })).toEqual(first);
      const page = call("actor", "page", { binding_id: "binding-0", topic: "build" });
      validate("page", page);
      expect(JSON.stringify(page)).toContain("fresh-alpha");
      expect(JSON.stringify(page)).not.toContain("beta-only");
      const wiki = call("actor", "wiki", { binding_id: "binding-1", query: "beta" });
      validate("wiki", wiki);
      expect(JSON.stringify(wiki)).toContain("build");
      const entry = stores[0]!.show().entries.find(row => row.key === "build.rule")!;
      validate("note", call("actor", "note", { binding_id: "binding-0", entry_id: entry.entry_id }));
      stores[0]!.revokeEntry(entry.entry_id);
      expect(call("actor", "note", { binding_id: "binding-0", entry_id: entry.entry_id })).toBeNull();
      expect(JSON.stringify(call("actor", "page", { binding_id: "binding-0", topic: "build" }))).not.toContain("alpha-only");
      expect(() => call("other", "wiki", { binding_id: "binding-0", query: "" })).toThrow(/denied/);
      expect(() => call("actor", "trace", { binding_id: "binding-0", query: "build" })).toThrow(/denied/);
      expect(() => call("actor", "propose", { binding_id: "binding-0" })).toThrow(/denied/);
      expect(() => call("actor", "wiki", { binding_id: "binding-2", query: "" })).toThrow(/denied/);
      expect(() => call("actor", "wiki", { binding_id: "binding-0", query: "", project_id: "beta" })).toThrow(/denied/);
      expect(() => call("actor", "startup", { binding_id: "binding-0" })).toThrow(/denied/);
    } finally {
      for (const store of stores) store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stages a separately authorized proposal against host-bound evidence", () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-proposal-"));
    const scope: MemoryScope = { kind: "project", owner: "owner", project: "alpha" };
    const store = new MemoryStore(join(dir, "memory.db"), scopedStoreId(scope));
    const text = "Run the isolated test suite before release.";
    const evidence = { format: "duya.dreaming.synthetic/v1", project_id: store.projectId, sessions: [
      { session_id: "session", segments: [{ segment_id: "segment", complete: true, turns: [
        { turn_id: "turn", complete: true, entries: [{ entry_id: "entry", text }] },
      ] }] },
    ] };
    const binding: ContractMemoryBinding = { bindingId: "alpha", scope, scopeId: "alpha", store,
      actions: new Set(["propose", "trace"]), startup: store.readStartupSummary(), readEvidence: () => evidence };
    const call = createContractMemoryProvider(new Map([["actor", new Map([["alpha", binding]])]]));
    try {
      const result = call("actor", "propose", { binding_id: "alpha", key: "release.tests", category: "convention",
        value: "Run the isolated test suite.", session_id: "session", entry_id: "entry", quote: text });
      validate("propose", result);
      const trace = call("actor", "trace", { binding_id: "alpha", query: "release" });
      validate("trace", trace);
      expect(JSON.stringify(trace)).toContain("isolated test suite");
      expect(store.show().entries).toHaveLength(0);
      expect(() => call("actor", "wiki", { binding_id: "alpha", query: "release" })).toThrow(/denied/);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("unregisters and closes services once without deleting the store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-plugin-"));
    const scope: MemoryScope = { kind: "project", owner: "owner", project: "alpha" };
    const database = join(dir, "memory.db");
    const store = new MemoryStore(database, scopedStoreId(scope));
    const events: string[] = [];
    const host = {
      registerProvider: vi.fn(async () => { events.push("register"); }),
      unregisterProvider: vi.fn(async () => { events.push("unregister"); }),
      startServices: vi.fn(async (signal: AbortSignal) => {
        events.push("start");
        return async () => { expect(signal.aborted).toBe(true); events.push("stop"); };
      }),
      closeStores: vi.fn(async () => { store.close(); events.push("store"); }),
    };
    try {
      const plugin = await activateDreamingPlugin(host, { prefix: "/ext/test/", resource: "/ext/test/memory",
        socketPath: join(dir, "provider.sock"), bindings: new Map() });
      await Promise.all([plugin.close(), plugin.close()]);
      expect(events).toEqual(["register", "start", "stop", "unregister", "store"]);
      expect(existsSync(database)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("cleans up a registered provider when starting services fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-plugin-failure-"));
    const unregister = vi.fn(async () => {});
    const closeStores = vi.fn(async () => {});
    try {
      await expect(activateDreamingPlugin({ registerProvider: async () => {}, unregisterProvider: unregister,
        startServices: async () => { throw new Error("start failed"); }, closeStores },
      { prefix: "/ext/test/", resource: "/ext/test/memory", socketPath: join(dir, "provider.sock"), bindings: new Map() }))
        .rejects.toThrow("start failed");
      expect(unregister).toHaveBeenCalledOnce();
      expect(closeStores).toHaveBeenCalledOnce();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("releases Host resources when the activation signal is aborted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-plugin-abort-"));
    const controller = new AbortController();
    const socketPath = join(dir, "provider.sock");
    const stop = vi.fn(async () => {});
    const unregisterProvider = vi.fn(async () => {});
    const closeStores = vi.fn(async () => {});
    try {
      const plugin = await activateDreamingPlugin({ registerProvider: async () => {}, unregisterProvider,
        startServices: async () => stop, closeStores },
      { prefix: "/ext/test/", resource: "/ext/test/memory", socketPath, bindings: new Map(), signal: controller.signal });
      controller.abort();
      await vi.waitFor(() => expect(closeStores).toHaveBeenCalledOnce());
      expect(existsSync(socketPath)).toBe(false);
      await plugin.close();
      expect(stop).toHaveBeenCalledOnce();
      expect(unregisterProvider).toHaveBeenCalledOnce();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("retries shutdown without closing stores under a still-registered provider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-close-failure-"));
    let fail = true;
    const closeStores = vi.fn(async () => {});
    const plugin = await activateDreamingPlugin({ registerProvider: async () => {},
      unregisterProvider: async () => { if (fail) throw new Error("unregister failed"); },
      startServices: async () => async () => {}, closeStores },
    { prefix: "/ext/test/", resource: "/ext/test/memory", socketPath: join(dir, "provider.sock"), bindings: new Map() });
    try {
      await expect(plugin.close()).rejects.toThrow("unregister failed");
      expect(closeStores).not.toHaveBeenCalled();
      fail = false;
      await plugin.close();
      expect(closeStores).toHaveBeenCalledOnce();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("returns contract errors over the Provider transport", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dream-transport-"));
    const socketPath = join(dir, "provider.sock");
    const resource = "/ext/contract/memory";
    const provider = await startContractMemoryProvider(socketPath, resource, new Map());
    try {
      const reply = await new Promise<unknown>((resolve, reject) => {
        const socket = createConnection(socketPath);
        let text = "";
        socket.on("error", reject);
        socket.on("connect", () => socket.write(JSON.stringify({ frame: "call", id: "test", op: "provider.invoke",
          payload: { actor_id: "unknown", resource, action: "bindings", args: {} } }) + "\n"));
        socket.on("data", chunk => { text += chunk; });
        socket.on("end", () => resolve(JSON.parse(text)));
      });
      expect(reply).toMatchObject({ id: "test", ok: false,
        error: { code: "CAPABILITY_DENIED", details: { memory_code: "PERMISSION_DENIED" } } });
    } finally {
      await provider.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
