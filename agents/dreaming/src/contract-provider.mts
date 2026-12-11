import { fields, identifier, prose } from "./model.mts";
import { openMemoryHierarchy } from "./hierarchy.mts";
import { scopedStoreId, type MemoryScope } from "./governance/scope.mts";
import { searchTrace } from "./trace-search.mts";
import { createMemoryProvider, MemoryProviderError, startMemoryProviderServer } from "./provider.mts";
import { MEMORY_ACTION_SCHEMAS, type MemoryInputs } from "@duya-ai/harness-sdk/memory-contract";
import type { MemoryStore } from "./store.mts";

type Action = "startup" | "wiki" | "page" | "note" | "trace" | "propose";
export type ContractMemoryBinding = {
  bindingId: string;
  scope: MemoryScope;
  /** Public scope identifier supplied by the Host, not a storage path. */
  scopeId: string;
  actions: ReadonlySet<Action>;
  store: MemoryStore;
  startup: { version: number; epoch: number; summary: string; served?: boolean };
  /** Host policy check; a false or failed check permanently revokes this binding. */
  isAuthorized?: () => boolean;
  readEvidence?: () => unknown;
};

function keys(value: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new MemoryProviderError("INVALID_ARGUMENT");
}
function inputId(value: unknown, label: string) {
  try { return identifier(value, label); } catch { throw new MemoryProviderError("INVALID_ARGUMENT"); }
}
function inputProse(value: unknown, label: string, max: number) {
  try { return prose(value, label, max); } catch { throw new MemoryProviderError("INVALID_ARGUMENT"); }
}

function summaryWithinBytes(text: string, budget: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= budget) return text;
  let end = budget;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

/** Bindings are host-owned. No request argument can select another Actor or project. */
export function createContractMemoryProvider(bindings: ReadonlyMap<string, ReadonlyMap<string, ContractMemoryBinding>>) {
  return (actorId: string, action: string, raw: unknown): unknown => {
    const actorBindings = bindings.get(actorId);
    if (!actorBindings) throw new MemoryProviderError("PERMISSION_DENIED");
    let args: Record<string, unknown>;
    try { args = fields(raw, "memory request"); } catch { throw new MemoryProviderError("INVALID_ARGUMENT"); }
    if (action === "bindings") {
      keys(args, []);
      return { bindings: [...actorBindings.values()].filter(binding => !binding.isAuthorized || binding.isAuthorized()).map(binding => ({
        binding_id: binding.bindingId, scope: { kind: binding.scope.kind, id: binding.scopeId },
        actions: [...binding.actions].sort(), revocation_epoch: binding.store.currentRevocationEpoch(),
      })) };
    }
    const bindingId = inputId(args.binding_id, "binding_id");
    const binding = actorBindings.get(bindingId);
    if (!binding || binding.bindingId !== bindingId || !binding.actions.has(action as Action) ||
        (binding.isAuthorized && !binding.isAuthorized())) {
      throw new MemoryProviderError("PERMISSION_DENIED");
    }
    const { store, scope } = binding;
    if (store.projectId !== scopedStoreId(scope)) throw new MemoryProviderError("SCOPE_DENIED");
    if (action === "startup") {
      keys(args, ["binding_id", "max_bytes"]);
      const budget = args.max_bytes ?? 4096;
      if (!Number.isSafeInteger(budget) || (budget as number) < 1 || (budget as number) > 4096) {
        throw new MemoryProviderError("INVALID_ARGUMENT");
      }
      const currentEpoch = store.currentRevocationEpoch();
      if (currentEpoch !== binding.startup.epoch) {
        if (binding.startup.served) throw new MemoryProviderError("VERSION_EXPIRED");
        binding.startup.summary = "";
        binding.startup.epoch = currentEpoch;
      }
      binding.startup.served = true;
      return { version: String(binding.startup.version), revocation_epoch: binding.startup.epoch,
        summary: summaryWithinBytes(binding.startup.summary, budget as number) };
    }
    if (action === "trace") {
      keys(args, ["binding_id", "query"]);
      if (!binding.readEvidence) throw new MemoryProviderError("PERMISSION_DENIED");
      return { matches: searchTrace(store, binding.readEvidence(), inputProse(args.query, "trace query", 512), 12) };
    }
    // Proposals require an explicit evidence binding, independent of read permission.
    if (action === "propose") {
      keys(args, ["binding_id", "key", "category", "value", "session_id", "entry_id", "quote"]);
      if (!binding.readEvidence) throw new MemoryProviderError("PERMISSION_DENIED");
      inputId(args.key, "key");
      inputId(args.session_id, "session_id");
      inputId(args.entry_id, "entry_id");
      inputProse(args.value, "value", 4096);
      inputProse(args.quote, "quote", 4096);
      if (!["convention", "pitfall", "status"].includes(String(args.category))) throw new MemoryProviderError("INVALID_ARGUMENT");
      const { binding_id: _binding, ...proposal } = args;
      return createMemoryProvider(new Map([[actorId, {
        store, scope, readEvidence: binding.readEvidence, allowProposal: true,
      }]]))(actorId, "propose", proposal);
    }
    const reader = openMemoryHierarchy(store, store.projectId);
    let value: ReturnType<typeof reader.wiki> | ReturnType<typeof reader.page> | ReturnType<typeof reader.get>;
    if (action === "wiki") {
      keys(args, ["binding_id", "query"]);
      if (typeof args.query !== "string" || Buffer.byteLength(args.query) > 512) throw new MemoryProviderError("INVALID_ARGUMENT");
      value = reader.wiki(args.query, 50);
    } else if (action === "page") {
      keys(args, ["binding_id", "topic"]);
      value = reader.page(inputId(args.topic, "topic"), 0, 50);
    } else if (action === "note") {
      keys(args, ["binding_id", "entry_id"]);
      value = reader.get(inputId(args.entry_id, "entry ID"));
    } else throw new MemoryProviderError("INVALID_ARGUMENT");
    if (!value) return null;
    const { project_id: _project, version_id, ...rest } = value;
    return { ...rest, version: String(version_id) };
  };
}

/** The Host chooses a unique resource and grants actions after user authorization. */
export function startContractMemoryProvider(socketPath: string, resource: string,
  bindings: ReadonlyMap<string, ReadonlyMap<string, ContractMemoryBinding>>, signal?: AbortSignal) {
  const descriptors = (Object.keys(MEMORY_ACTION_SCHEMAS) as (keyof MemoryInputs)[]).map(action => ({
    resource, action, description: `Scoped semantic memory: ${action}`,
    args_schema: MEMORY_ACTION_SCHEMAS[action].input, result_schema: MEMORY_ACTION_SCHEMAS[action].output,
    fast_path: action !== "propose", side_effect: action === "propose",
  }));
  const invoke = createContractMemoryProvider(bindings);
  return startMemoryProviderServer(socketPath, resource, (actor, action, args) => {
    if (signal?.aborted) throw new MemoryProviderError("PERMISSION_DENIED");
    return invoke(actor, action, args);
  }, descriptors);
}
