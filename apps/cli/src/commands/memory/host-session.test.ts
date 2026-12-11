import { describe, expect, it, vi } from "vitest";
import { MemoryBindingRegistry } from "@duya/agent-dreaming/binding-registry";
import { createMemoryContractSession, memoryContractPlan, readMemorySessionReceipt, restoreMemoryContractSession } from "@duya/agent-dreaming/host-session";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import type { MemoryStore } from "@duya/agent-dreaming/store";
import type { ActorRecord, CapabilityGrant, ContractSlotBindingRecord, GrantSpec, HarnessSpec } from "@duya-ai/protocol";
import { createLocalWorkspaceBinding } from "@duya/client";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverMemoryHostSession } from "@duya/agent-dreaming/host-service";
import { createContractMemoryProvider } from "@duya/agent-dreaming/contract-provider";

const scope: MemoryScope = { kind: "project", owner: "owner", project: "demo" };
const store = { projectId: scopedStoreId(scope), currentRevocationEpoch: () => 0,
  readStartupSummary: () => ({ version: 1, epoch: 0, summary: "" }) } as MemoryStore;
const request = { bindingId: "demo", scope, scopeId: "demo", store,
  actions: new Set(["startup", "wiki", "trace"] as const), readEvidence: () => ({}) };
const isolated: HarnessSpec = { type: "isolated_command", program: "/test", args: [] };

describe("Host memory session", () => {
  it("permanently removes a binding when its Host policy is revoked or cannot be checked", () => {
    const registry = new MemoryBindingRegistry();
    let allowed = true;
    registry.bind("act_test", [{ ...request, isAuthorized: () => allowed }]);
    const call = createContractMemoryProvider(registry.bindings);
    expect(call("act_test", "bindings", {})).toMatchObject({ bindings: [{ binding_id: "demo" }] });
    allowed = false;
    expect(call("act_test", "bindings", {})).toEqual({ bindings: [] });
    expect(() => call("act_test", "startup", { binding_id: "demo" })).toThrow(/denied/);
    allowed = true;
    expect(call("act_test", "bindings", {})).toEqual({ bindings: [] });
    registry.bind("act_error", [{ ...request, isAuthorized: () => { throw new Error("policy unavailable"); } }]);
    expect(call("act_error", "bindings", {})).toEqual({ bindings: [] });
    expect(() => call("act_error", "startup", { binding_id: "demo" })).toThrow(/denied/);
  });
  it("keeps trace separate and releases its template and binding", async () => {
    const registry = new MemoryBindingRegistry();
    let slots: Record<string, ContractSlotBindingRecord> = {};
    let grant: GrantSpec | undefined;
    const unregister = vi.fn(async () => {});
    const session = await createMemoryContractSession({ registry, resource: "/ext/test/memory", spec: isolated,
      bindings: [request], grants: [], register: async (_name, _spec, value) => { slots = value; }, unregister,
      spawn: async (_name, value) => { grant = value.at(-1); return { actor_id: "act_test" }; }, kill: async () => {} });
    expect(slots.memory?.actions).toEqual(["bindings", "startup", "wiki"]);
    expect(slots.memory_trace?.actions).toEqual(["trace"]);
    expect(slots.memory_propose).toBeUndefined();
    expect(grant?.actions).toEqual(["bindings", "startup", "wiki", "trace"]);
    expect(registry.bindings.has("act_test")).toBe(true);
    await session.close();
    expect(registry.bindings.has("act_test")).toBe(false);
    expect(unregister).toHaveBeenCalledOnce();
  });

  it("plans and restores proposal-only authorization without a memory read slot", async () => {
    const registry = new MemoryBindingRegistry();
    const proposeOnly = { ...request, actions: new Set(["propose"] as const) };
    let createdGrant!: GrantSpec;
    const session = await createMemoryContractSession({ registry, resource: "/ext/test/memory", spec: isolated,
      bindings: [proposeOnly], grants: [], register: async () => {}, unregister: async () => {},
      spawn: async (_name, grants) => { createdGrant = grants.at(-1)!; return { actor_id: "act_test" }; },
      kill: async () => {} });
    expect(session.receipt.contractSlots.memory).toBeUndefined();
    expect(session.receipt.contractSlots.memory_propose?.actions).toEqual(["bindings", "propose"]);
    expect(createdGrant.actions).toEqual(["bindings", "propose"]);
    registry.unbind("act_test");
    const actor = { actor_id: "act_test", status: "PARKED", harness_spec: { type: "template", name: session.template },
      environment: null, metadata: { duya_memory_session: session.receipt } } as unknown as ActorRecord;
    const grant = { ...createdGrant, grant_id: "grant", actor_id: "act_test", revoked_at_ms: null, created_at_ms: 0 } as CapabilityGrant;
    await restoreMemoryContractSession({ actorId: actor.actor_id, registry, receipt: session.receipt,
      contractSlots: session.receipt.contractSlots, spec: isolated, getActor: async () => ({ actor }),
      getGrants: async () => ({ grants: [grant] }), authorize: async () => [proposeOnly], register: async () => {} });
    expect(registry.bindings.get("act_test")?.get("demo")?.actions).toEqual(new Set(["propose"]));
    await session.close();
  });

  it("binds the declared slot and rejects the wrong Provider or an insufficient offer", () => {
    const scopeRequest = { ...request, actions: new Set(["propose"] as const) };
    const capability = "duya.memory.propose/v1";
    const offer: ContractSlotBindingRecord = { slot: "suggestions", kind: "resource", capability,
      resolved_capability: capability, provider_plugin_id: "fixture:provider", actions: ["bindings", "propose"], optional: true };
    const selection = { providerPluginId: "fixture:provider", slots: { suggestions: offer } };
    const plan = memoryContractPlan("/ext/example/memory", [scopeRequest], {}, selection);
    expect(plan).toEqual({ slots: { suggestions: { ...offer, resource: "/ext/example/memory" } },
      actions: ["bindings", "propose"] });
    expect(() => memoryContractPlan("/ext/example/memory", [scopeRequest], {},
      { ...selection, providerPluginId: "fixture:other" })).toThrow("Selected provider");
    expect(() => memoryContractPlan("/ext/example/memory", [scopeRequest], {}, {
      ...selection, slots: { suggestions: { ...offer, actions: ["bindings"] } },
    })).toThrow("Selected provider");
  });

  it("kills a newly created actor and unregisters its template if binding fails", async () => {
    const registry = new MemoryBindingRegistry();
    const unregister = vi.fn(async () => {});
    const kill = vi.fn(async () => {});
    await expect(createMemoryContractSession({ registry, resource: "/ext/test/memory", spec: isolated,
      grants: [], bindings: [{ ...request, store: { ...store, projectId: "wrong" } as MemoryStore }],
      register: async () => {}, unregister, spawn: async () => ({ actor_id: "act_test" }), kill })).rejects.toThrow();
    expect(kill).toHaveBeenCalledWith("act_test");
    expect(unregister).toHaveBeenCalledOnce();
    expect(registry.bindings.size).toBe(0);
  });

  it("rejects an unsandboxed Harness before registration", async () => {
    const register = vi.fn(async () => {});
    await expect(createMemoryContractSession({ registry: new MemoryBindingRegistry(), resource: "/ext/test/memory",
      spec: { type: "command", program: "/test", args: [], cwd: null, env: {} }, bindings: [request], grants: [], register,
      unregister: async () => {}, spawn: async () => ({ actor_id: "act_test" }), kill: async () => {} })).rejects.toThrow(/isolated/);
    expect(register).not.toHaveBeenCalled();
  });

  it("rejects memory for an unsandboxed host environment", async () => {
    const register = vi.fn(async () => {});
    await expect(createMemoryContractSession({ registry: new MemoryBindingRegistry(), resource: "/ext/test/memory",
      spec: isolated, environment: createLocalWorkspaceBinding("/workspace", "host"), bindings: [request], grants: [], register,
      unregister: async () => {}, spawn: async () => ({ actor_id: "act_test" }), kill: async () => {} })).rejects.toThrow(/unsandboxed host/);
    expect(register).not.toHaveBeenCalled();
  });

  it("rejects a grant that can bypass the workspace sandbox", async () => {
    const register = vi.fn(async () => {});
    const grants = [{ resource_pattern: "/process", actions: ["run"], policy: "allow" as const,
      expires_at_ms: null, constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null,
        allowed_programs: null, allowed_harnesses: null, max_timeout_ms: null, max_bytes: null,
        allowed_secrets: null, extra: { environment: { sandbox: "disabled" } } } }];
    const environment = createLocalWorkspaceBinding("/workspace");
    environment.overrides.deny_read.push("/memory-private");
    await expect(createMemoryContractSession({ registry: new MemoryBindingRegistry(), resource: "/ext/test/memory",
      spec: isolated, environment, protectedPaths: ["/memory-private"], bindings: [request], grants, register, unregister: async () => {},
      spawn: async () => ({ actor_id: "act_test" }), kill: async () => {} })).rejects.toThrow(/sandbox bypass/);
    expect(register).not.toHaveBeenCalled();
  });

  it("does not restore an actor after project authorization or a memory grant is revoked", async () => {
    const registry = new MemoryBindingRegistry();
    let createdGrant!: GrantSpec;
    const session = await createMemoryContractSession({ registry, resource: "/ext/test/memory", spec: isolated,
      bindings: [request], grants: [], register: async () => {}, unregister: async () => {},
      spawn: async (_name, grants) => { createdGrant = grants.at(-1)!; return { actor_id: "act_test" }; }, kill: async () => {} });
    registry.unbind("act_test");
    const actor = { actor_id: "act_test", status: "PARKED", harness_spec: { type: "template", name: session.template },
      environment: null, metadata: { duya_memory_session: session.receipt } } as unknown as ActorRecord;
    expect(readMemorySessionReceipt(actor.metadata)).toEqual(session.receipt);
    expect(readMemorySessionReceipt({ duya_memory_session: { ...session.receipt, bindings: [null] } })).toBeUndefined();
    const grant = { ...createdGrant, grant_id: "grant", actor_id: "act_test", revoked_at_ms: null,
      created_at_ms: 0 } as CapabilityGrant;
    const register = vi.fn(async () => {});
    const options = { actorId: actor.actor_id, registry, receipt: session.receipt, contractSlots: session.receipt.contractSlots, spec: isolated,
      getActor: async () => ({ actor }), getGrants: async () => ({ grants: [grant] }),
      authorize: async () => [request], register };
    await expect(restoreMemoryContractSession({ ...options, authorize: async () => [] })).rejects.toThrow(/no longer authorized/);
    await expect(restoreMemoryContractSession({ ...options, receipt: { ...session.receipt, resource: "/ext/other/memory" } }))
      .rejects.toThrow(/receipt does not match/);
    await expect(restoreMemoryContractSession({ ...options, contractSlots: {} })).rejects.toThrow(/contracts changed/);
    await expect(restoreMemoryContractSession({ ...options, authorize: async () => [{ ...request,
      actions: new Set(["startup", "wiki"] as const) }] })).rejects.toThrow(/contracts changed/);
    await expect(restoreMemoryContractSession({ ...options, authorize: async () => [{ ...request, scopeId: "other" }] }))
      .rejects.toThrow(/scope changed/);
    const otherScope: MemoryScope = { kind: "project", owner: "other-owner", project: "demo" };
    await expect(restoreMemoryContractSession({ ...options, authorize: async () => [{ ...request, scope: otherScope,
      store: { ...store, projectId: scopedStoreId(otherScope) } as MemoryStore }] })).rejects.toThrow(/scope changed/);
    await expect(restoreMemoryContractSession({ ...options, getGrants: async () => ({ grants: [{ ...grant, revoked_at_ms: 1 }] }) }))
      .rejects.toThrow(/grant is no longer authorized/);
    expect(register).not.toHaveBeenCalled();
    expect(registry.bindings.size).toBe(0);
  });

  it("closes the Host store without registering a Provider when its socket root is unprotected", async () => {
    const root = await mkdtemp(join(tmpdir(), "duya-memory-recovery-"));
    try {
      const socketRoot = join(root, "socket"), protectedRoot = join(root, "protected");
      await mkdir(socketRoot); await mkdir(protectedRoot);
      const session = await createMemoryContractSession({ registry: new MemoryBindingRegistry(),
        resource: "/ext/dreaming-0123456789abcdef0123456789abcdef/memory", spec: isolated, bindings: [request], grants: [],
        register: async () => {}, unregister: async () => {},
        spawn: async () => ({ actor_id: "act_test" }), kill: async () => {} });
      const actor = { actor_id: "act_test", metadata: { duya_memory_session: session.receipt } } as unknown as ActorRecord;
      const closeStores = vi.fn(async () => {}), registerProvider = vi.fn(async () => { throw new Error("unexpected registration"); });
      const options = { actorId: actor.actor_id, spec: isolated, socketRoot,
        getActor: async () => ({ actor }), getGrants: async () => ({ grants: [] }), register: async () => {},
        registerProvider, unregisterProvider: async () => {},
        resolve: async () => ({ contractSlots: session.receipt.contractSlots, protectedPaths: [protectedRoot],
          authorize: async () => [request], closeStores }),
      };
      const forgedActor = { ...actor, metadata: { duya_memory_session: { ...session.receipt,
        resource: "/ext/other/memory" } } } as unknown as ActorRecord;
      await expect(recoverMemoryHostSession({ ...options, getActor: async () => ({ actor: forgedActor }) }))
        .rejects.toThrow(/no recoverable memory receipt/);
      await expect(recoverMemoryHostSession(options)).rejects.toThrow(/socket root is not protected/);
      expect(closeStores).toHaveBeenCalledOnce();
      expect(registerProvider).not.toHaveBeenCalled();
      await session.close();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
