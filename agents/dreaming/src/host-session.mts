import { randomUUID } from "node:crypto";
import manifest from "../duya-plugin.json" with { type: "json" };
import type { ActorRecord, CapabilityGrant, ContractSlotBindingRecord, EnvironmentBinding, GrantSpec, HarnessSpec } from "@duya-ai/protocol";
import { filterGrantedTools } from "@duya-ai/harness-sdk";
import { MemoryBindingRegistry, type MemoryBindingRequest } from "./binding-registry.mts";
import { scopedStoreId } from "./governance/scope.mts";

/** The Host persists this receipt in Actor metadata; it is never an authorization. */
export type MemorySessionReceipt = {
  version: 1;
  resource: string;
  contractSlots: Readonly<Record<string, ContractSlotBindingRecord>>;
  bindings: readonly { bindingId: string; scopeKind: string; scopeId: string; scopeKey: string }[];
};

/** Parse a bounded receipt from persisted Actor metadata; it is not authorization. */
export function readMemorySessionReceipt(metadata: unknown): MemorySessionReceipt | undefined {
  const record = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  const id = (value: unknown): value is string => typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
  const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;
  const strings = (value: unknown) => Array.isArray(value) && value.length <= 128 && value.every(text);
  if (!record(metadata) || !record(metadata.duya_memory_session)) return;
  const raw = metadata.duya_memory_session;
  try { if (Buffer.byteLength(JSON.stringify(raw)) > 64 * 1024) return; } catch { return; }
  if (raw.version !== 1 || !text(raw.resource) || !raw.resource.startsWith("/ext/") || raw.resource.endsWith("/") ||
      !record(raw.contractSlots) || Object.keys(raw.contractSlots).length > 32 ||
      !Array.isArray(raw.bindings) || raw.bindings.length === 0 || raw.bindings.length > 100) return;
  const seen = new Set<string>();
  for (const binding of raw.bindings) {
    if (!record(binding) || !id(binding.bindingId) || !id(binding.scopeKind) || !id(binding.scopeId) ||
        typeof binding.scopeKey !== "string" || !/^scope_[0-9a-f]{64}$/.test(binding.scopeKey) || seen.has(binding.bindingId)) return;
    seen.add(binding.bindingId);
  }
  for (const [name, slot] of Object.entries(raw.contractSlots)) {
    if (!id(name) || !record(slot) || slot.slot !== name || !text(slot.capability) || !text(slot.resolved_capability) ||
        !text(slot.kind) || !text(slot.provider_plugin_id) || typeof slot.optional !== "boolean" ||
        (slot.resource !== undefined && !text(slot.resource)) ||
        (slot.harness_template !== undefined && !text(slot.harness_template)) ||
        (slot.actions !== undefined && !strings(slot.actions))) return;
    if (slot.authority !== undefined) {
      const authority = slot.authority;
      if (!record(authority) || typeof authority.read_only_workspace !== "boolean" ||
          (authority.max_spawn_depth !== undefined && (!Number.isSafeInteger(authority.max_spawn_depth) || Number(authority.max_spawn_depth) < 1)) ||
          (authority.allowed_actions !== undefined && !strings(authority.allowed_actions)) ||
          (authority.max_grants !== undefined && (!Array.isArray(authority.max_grants) || authority.max_grants.length > 128 ||
            authority.max_grants.some(grant => !record(grant) || !text(grant.resource_pattern) || !strings(grant.actions))))) return;
    }
  }
  return structuredClone(raw) as unknown as MemorySessionReceipt;
}

export type MemorySlotSelection = {
  providerPluginId: string;
  /** Active Contract offers for this consumer from the trusted Host, not Actor metadata. */
  slots: Readonly<Record<string, ContractSlotBindingRecord>>;
};
const capabilityIds = ["duya.memory.read/v1", "duya.memory.trace/v1", "duya.memory.propose/v1"];
const isMemorySlot = (slot: ContractSlotBindingRecord) => slot.kind === "resource" &&
  capabilityIds.includes(slot.resolved_capability);

/** Derive slots from current Host authorization, never from an Actor's receipt. */
export function memoryContractPlan(resource: string, bindings: readonly MemoryBindingRequest[],
  baseSlots: Readonly<Record<string, ContractSlotBindingRecord>> = {}, selection?: MemorySlotSelection) {
  if (!resource.startsWith("/ext/") || resource.endsWith("/")) throw new Error("Invalid memory resource");
  if (!bindings.length) throw new Error("No authorized memory bindings");
  const read = ["startup", "wiki", "page", "note"].filter(action =>
    bindings.some(binding => binding.actions.has(action as "startup" | "wiki" | "page" | "note")));
  const actions = ["bindings", ...read];
  const slots: Record<string, ContractSlotBindingRecord> = { ...baseSlots };
  const slot = (name: string, capability: string, allowed: string[]) => {
    if (selection) {
      const matches = Object.values(selection.slots).filter(slot => isMemorySlot(slot) &&
        slot.resolved_capability === capability && slot.provider_plugin_id === selection.providerPluginId);
      const selected = matches.length === 1 ? matches[0] : undefined;
      if (!selected || allowed.some(action => !selected.actions?.includes(action) ||
          (selected.authority?.allowed_actions?.length && !selected.authority.allowed_actions.includes(action)))) {
        throw new Error(`Selected provider does not offer the authorized actions for ${capability}`);
      }
      if (slots[selected.slot]) throw new Error(`Memory contract slot already exists: ${selected.slot}`);
      slots[selected.slot] = { ...selected, resource, actions: [...allowed] };
    } else {
      if (slots[name]) throw new Error(`Memory contract slot already exists: ${name}`);
      slots[name] = { slot: name, capability, resolved_capability: capability, kind: "resource",
        provider_plugin_id: manifest.id, resource, actions: [...allowed], optional: true };
    }
  };
  if (read.length) slot("memory", "duya.memory.read/v1", actions);
  for (const action of ["trace", "propose"] as const) {
    if (bindings.some(binding => binding.actions.has(action))) {
      actions.push(action);
      slot(`memory_${action}`, `duya.memory.${action}/v1`, read.length ? [action] : ["bindings", action]);
    }
  }
  if (actions.length === 1) throw new Error("No authorized memory actions");
  return { slots, actions };
}

/** The product Host chooses the isolated executable, scope and grants; the Harness cannot bind itself. */
export async function createMemoryContractSession<T extends { actor_id: string }>(options: {
  registry: MemoryBindingRegistry;
  resource: string;
  spec: HarnessSpec;
  environment?: EnvironmentBinding;
  /** Paths containing the memory store and provider endpoint, chosen by the Host. */
  protectedPaths?: readonly string[];
  grants: readonly GrantSpec[];
  contractSlots?: Readonly<Record<string, ContractSlotBindingRecord>>;
  selection?: MemorySlotSelection;
  bindings: readonly MemoryBindingRequest[];
  register(name: string, spec: HarnessSpec, slots: Record<string, ContractSlotBindingRecord>): Promise<unknown>;
  unregister(name: string): Promise<unknown>;
  spawn(name: string, grants: GrantSpec[], receipt: MemorySessionReceipt): Promise<T>;
  kill(actorId: string): Promise<unknown>;
}): Promise<{ actor: T; template: string; receipt: MemorySessionReceipt; close(): Promise<void> }> {
  assertMemoryExecution(options.spec, options.environment, options.protectedPaths, options.grants);
  const { slots, actions } = memoryContractPlan(options.resource, options.bindings, options.contractSlots, options.selection);
  const grant: GrantSpec = { resource_pattern: options.resource, actions, policy: "allow", expires_at_ms: null,
    constraints: { path_prefixes: null, allowed_hosts: null, allowed_methods: null, allowed_programs: null,
      allowed_harnesses: null, max_timeout_ms: null, max_bytes: null, allowed_secrets: null, extra: null } };
  const template = `duya-memory-${randomUUID()}`;
  const receipt: MemorySessionReceipt = { version: 1, resource: options.resource, contractSlots: structuredClone(slots),
    bindings: options.bindings.map(binding => ({ bindingId: binding.bindingId, scopeKind: binding.scope.kind,
      scopeId: binding.scopeId, scopeKey: scopedStoreId(binding.scope) })) };
  let actor: T | undefined;
  await options.register(template, options.spec, slots);
  try {
    actor = await options.spawn(template, [...options.grants, grant], structuredClone(receipt));
    options.registry.bind(actor.actor_id, options.bindings);
  } catch (error) {
    const failures: unknown[] = [error];
    if (actor) try { await options.kill(actor.actor_id); } catch (failure) { failures.push(failure); }
    try { await options.unregister(template); } catch (failure) { failures.push(failure); }
    if (failures.length > 1) throw new AggregateError(failures, "Memory session setup and cleanup failed");
    throw error;
  }
  const boundActor = actor;
  let closed = false;
  return { actor: boundActor, template, receipt, async close() {
    if (closed) return;
    options.registry.unbind(boundActor.actor_id);
    await options.unregister(template);
    closed = true;
  } };
}

function assertMemoryExecution(spec: HarnessSpec, environment: EnvironmentBinding | undefined,
  protectedPaths: readonly string[] | undefined, grants: readonly GrantSpec[]) {
  if (spec.type !== "isolated_command") throw new Error("Memory Harness must be isolated");
  if (environment?.profile === "host") throw new Error("Memory is unavailable for unsandboxed host sessions");
  if (environment && (!protectedPaths?.length || protectedPaths.some(path =>
      !path.startsWith("/") || !environment.overrides.deny_read.includes(path)))) {
    throw new Error("Memory storage and provider paths must be explicitly denied");
  }
  for (const grant of grants) {
    if (!environment && grant.policy !== "deny" &&
        (["/", "/**"].includes(grant.resource_pattern) ||
         (grant.resource_pattern.includes("*") && !/^\/(?:ext|models|actors)\//.test(grant.resource_pattern)) ||
         /^\/(?:fs|process)(?:\/|$)/.test(grant.resource_pattern))) {
      throw new Error("Memory requires an explicit protected execution environment");
    }
    const extra = grant.constraints.extra;
    const expansion = extra && typeof extra === "object" && !Array.isArray(extra) ? extra.environment : undefined;
    if (grant.policy !== "deny" && expansion && typeof expansion === "object" && !Array.isArray(expansion) &&
        expansion.sandbox === "disabled") throw new Error("Memory cannot be used with a sandbox bypass grant");
  }
}

/** Restore only after this Host has exclusively registered the recorded provider prefix. */
export async function restoreMemoryContractSession(options: {
  actorId: string; receipt: MemorySessionReceipt; spec: HarnessSpec;
  /** Recomputed from current Host policy, not copied from Actor metadata. */
  contractSlots: Readonly<Record<string, ContractSlotBindingRecord>>;
  selection?: MemorySlotSelection;
  registry: MemoryBindingRegistry; protectedPaths?: readonly string[];
  getActor(id: string): Promise<{ actor: ActorRecord }>;
  getGrants(id: string): Promise<{ grants: CapabilityGrant[] }>;
  /** Resolve an Actor against current Host-owned project policy, never Actor metadata alone. */
  authorize(actor: ActorRecord): Promise<readonly MemoryBindingRequest[]>;
  register(name: string, spec: HarnessSpec, slots: Readonly<Record<string, ContractSlotBindingRecord>>): Promise<unknown>;
}): Promise<void> {
  const { actor } = await options.getActor(options.actorId);
  if (actor.actor_id !== options.actorId || actor.harness_spec.type !== "template" ||
      !/^duya-memory-[0-9a-f-]{36}$/.test(actor.harness_spec.name) ||
      actor.status === "TERMINATED" || actor.status === "FAILED") throw new Error("Invalid memory session actor");
  const metadata = actor.metadata && typeof actor.metadata === "object" && !Array.isArray(actor.metadata) ? actor.metadata : undefined;
  if (!metadata || canonical(metadata.duya_memory_session) !== canonical(options.receipt) || options.receipt.version !== 1) {
    throw new Error("Memory session receipt does not match the Actor");
  }
  if (canonical(options.receipt.contractSlots) !== canonical(options.contractSlots)) throw new Error("Memory session contracts changed");
  const resource = options.receipt.resource;
  const contractSlots = options.contractSlots;
  const { grants } = await options.getGrants(options.actorId);
  assertMemoryExecution(options.spec, actor.environment ?? undefined, options.protectedPaths, grants);
  if (!resource.startsWith("/ext/") || resource.endsWith("/")) throw new Error("Invalid memory resource");
  const bindings = await options.authorize(actor);
  if (!bindings.length) throw new Error("Memory session is no longer authorized");
  const baseSlots = Object.fromEntries(Object.entries(contractSlots).filter(([, slot]) => !isMemorySlot(slot)));
  const currentPlan = memoryContractPlan(resource, bindings, baseSlots, options.selection);
  if (canonical(currentPlan.slots) !== canonical(contractSlots)) throw new Error("Memory session contracts changed");
  const scopeKeys = bindings.map(binding => ({ bindingId: binding.bindingId, scopeKind: binding.scope.kind,
    scopeId: binding.scopeId, scopeKey: scopedStoreId(binding.scope) }));
  const orderedScopes = (items: readonly { bindingId: string; scopeKind: string; scopeId: string; scopeKey: string }[]) =>
    items.map(item => canonical(item)).sort();
  if (canonical(orderedScopes(scopeKeys)) !== canonical(orderedScopes(options.receipt.bindings))) throw new Error("Memory session scope changed");
  const required = new Set(["bindings", ...bindings.flatMap(binding => [...binding.actions])]);
  const effective = grants.map(grant => grant.policy === "ask" ? { ...grant, policy: "deny" as const } : grant);
  for (const action of required) {
    const capability = action === "trace" || action === "propose" ? `duya.memory.${action}/v1` : "duya.memory.read/v1";
    const candidates = Object.values(contractSlots).filter(slot => isMemorySlot(slot) &&
      slot.resource === resource && (action === "bindings" || slot.resolved_capability === capability));
    if (!candidates.some(slot => slot?.actions?.includes(action) &&
        (!slot.authority?.allowed_actions?.length || slot.authority.allowed_actions.includes(action))) ||
        !filterGrantedTools([{ resource, action }], effective).length) {
      throw new Error("Memory session grant is no longer authorized");
    }
  }
  options.registry.bind(actor.actor_id, bindings);
  try { await options.register(actor.harness_spec.name, options.spec, contractSlots); }
  catch (error) { options.registry.unbind(actor.actor_id); throw error; }
}

function canonical(value: unknown): string | undefined {
  if (Array.isArray(value)) return JSON.stringify(value.map(canonical));
  if (value && typeof value === "object") {
    return JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .filter(([, item]) => item !== undefined).map(([key, item]) => [key, canonical(item)])));
  }
  return JSON.stringify(value);
}
