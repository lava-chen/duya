import { filterGrantedTools } from "./mechanisms.mjs";
import { MEMORY_ACTION_SCHEMAS, MEMORY_PROPOSE_CONTRACT, MEMORY_READ_CONTRACT, MEMORY_TRACE_CONTRACT } from "./memory-contract.mjs";

const readActions = ["startup", "wiki", "page", "note"];
const allActions = [...readActions, "trace", "propose"];
const toolDescriptions = {
  wiki: "Search approved memory with ordinary query text. Results contain exact topic IDs for memory_page.",
  page: "Read a topic by its exact topic ID from memory_wiki or the startup map. Do not pass free-text search terms.",
  note: "Read a published note by its exact entry ID from memory_page or the startup map.",
  trace: "Search evidence the Host has explicitly authorized. Use a short focused query.",
  propose: "Stage a memory update for review using an exact authorized source quote. Does not publish.",
};
const capabilityFor = action => action === "trace" ? MEMORY_TRACE_CONTRACT :
  action === "propose" ? MEMORY_PROPOSE_CONTRACT : MEMORY_READ_CONTRACT;

function permits(grants, resource, action) {
  // An ask policy is not an existing authorization, even if a broader allow exists.
  const effective = grants.map(grant => grant.policy === "ask" ? { ...grant, policy: "deny" } : grant);
  return filterGrantedTools([{ resource, action }], effective).length !== 0;
}
function slotPermits(slot, action) {
  const ceiling = slot.authority?.allowed_actions;
  return (!Array.isArray(slot.actions) || slot.actions.includes(action)) &&
    (!Array.isArray(ceiling) || ceiling.length === 0 || ceiling.includes(action));
}
function contract(slot, capability) {
  return slot?.kind === "resource" && typeof slot.resource === "string" && slot.resource.length > 0 &&
    (slot.resolved_capability ?? slot.capability) === capability;
}
function validBinding(row) {
  const id = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
  return row && typeof row === "object" && id(row.binding_id) && row.scope && id(row.scope.kind) && id(row.scope.id) &&
    Array.isArray(row.actions) && row.actions.length <= allActions.length && row.actions.every(action => allActions.includes(action)) &&
    (row.revocation_epoch === undefined || (Number.isSafeInteger(row.revocation_epoch) && row.revocation_epoch >= 0));
}

export class MemoryAdapterError extends Error {
  constructor(code, message = "Memory service unavailable", options) {
    super(message, options);
    this.name = "MemoryAdapterError";
    this.code = code;
  }
}
function translate(error) {
  if (error?.code === "CANCELLED" || error?.name === "AbortError") throw error;
  const detail = error?.details?.memory_code;
  if (["PERMISSION_DENIED", "SCOPE_DENIED", "VERSION_EXPIRED", "INVALID_ARGUMENT", "PLUGIN_DISABLED", "PROVIDER_UNAVAILABLE"].includes(detail)) {
    return new MemoryAdapterError(detail, "Memory request was rejected", { cause: error });
  }
  const code = error?.code;
  if (["CAPABILITY_DENIED", "TRAP_DENIED", "UNAUTHORIZED"].includes(code)) return new MemoryAdapterError("PERMISSION_DENIED", undefined, { cause: error });
  if (code === "VERSION_CONFLICT") return new MemoryAdapterError("VERSION_EXPIRED", undefined, { cause: error });
  if (code === "INVALID_ARGUMENT") return new MemoryAdapterError("INVALID_ARGUMENT", undefined, { cause: error });
  return new MemoryAdapterError("PROVIDER_UNAVAILABLE", undefined, { cause: error });
}

/** Protocol adapter only: callers own injection, tool policy and context decisions. */
export function createMemoryAdapter(connection, { timeoutMs = 3000 } = {}) {
  let bindings = [];
  let discoveryRevision = 0;
  const invokeSlot = async (slot, action, args, options) => {
    try { return await connection.contracts.invoke(slot, action, args, { timeoutMs, onTrap: "return_pending", ...options }); }
    catch (error) { throw translate(error); }
  };
  async function discover(preFetchedGrants) {
    const revision = ++discoveryRevision;
    bindings = [];
    let grants, slots;
    try {
      grants = preFetchedGrants ?? (await connection.actors.capabilities());
      slots = Object.entries(connection.contracts.list());
    } catch (error) {
      if (error?.code === "CANCELLED" || error?.name === "AbortError") throw error;
      return publicBindings();
    }
    if (revision !== discoveryRevision) return publicBindings();
    const next = [];
    // Prefer the read slot when present to preserve existing public binding IDs.
    // Proposal-only and trace-only providers can list routing metadata themselves.
    const discovery = [...slots].sort(([, a], [, b]) =>
      Number(contract(b, MEMORY_READ_CONTRACT)) - Number(contract(a, MEMORY_READ_CONTRACT)));
    const providerGroups = [];
    const byProvider = new Map();
    for (const [slotName, slot] of discovery) {
      if (![MEMORY_READ_CONTRACT, MEMORY_PROPOSE_CONTRACT, MEMORY_TRACE_CONTRACT].some(cap => contract(slot, cap)) ||
          !slotPermits(slot, "bindings") || !permits(grants, slot.resource, "bindings")) continue;
      const provider = JSON.stringify([slot.provider_plugin_id, slot.resource]);
      let group = byProvider.get(provider);
      if (!group) {
        group = [];
        byProvider.set(provider, group);
        providerGroups.push(group);
      }
      group.push([slotName, slot]);
    }
    const resolvedGroups = await Promise.all(providerGroups.map(async (group) => {
      for (const [slotName, slot] of group) {
        let reply;
        try { reply = await invokeSlot(slotName, "bindings", {}); }
        catch (error) { if (error?.code === "CANCELLED" || error?.name === "AbortError") throw error; continue; }
        if (revision !== discoveryRevision) return null;
        if (reply.effect_status === "trap_pending" || !Array.isArray(reply.output?.bindings) || reply.output.bindings.length > 100) continue;
        return { slotName, slot, rows: reply.output.bindings };
      }
      return null;
    }));
    if (revision !== discoveryRevision) return publicBindings();
    for (const resolved of resolvedGroups) {
      if (!resolved) continue;
      const { slotName, slot, rows } = resolved;
      for (const row of rows) {
        if (!validBinding(row)) continue;
        const routes = {};
        for (const action of row.actions) {
          const candidate = slots.find(([, target]) => contract(target, capabilityFor(action)) &&
            target.resource === slot.resource && target.provider_plugin_id === slot.provider_plugin_id && slotPermits(target, action) && permits(grants, target.resource, action));
          if (candidate) routes[action] = candidate[0];
        }
        if (!Object.keys(routes).length) continue;
        next.push({ binding_id: `${slotName}:${row.binding_id}`, scope: { ...row.scope }, resource: slot.resource,
          actions: Object.keys(routes), provider_binding_id: row.binding_id, routes,
          ...(row.revocation_epoch === undefined ? {} : { revocation_epoch: row.revocation_epoch }) });
      }
    }
    // A duplicate route ID is ambiguous and must never select an arbitrary scope.
    const counts = new Map();
    for (const row of next) counts.set(row.binding_id, (counts.get(row.binding_id) ?? 0) + 1);
    if (revision === discoveryRevision) bindings = next.filter(row => counts.get(row.binding_id) === 1);
    return publicBindings();
  }
  const publicBindings = () => bindings.map(({ binding_id, scope, actions, resource, revocation_epoch }) =>
    ({ binding_id, scope: { ...scope }, actions: [...actions], resource,
      ...(revocation_epoch === undefined ? {} : { revocation_epoch }) }));
  function route(action, input) {
    const choices = bindings.filter(binding => binding.actions.includes(action));
    const requested = input?.binding_id;
    const selected = requested === undefined && choices.length === 1 ? choices[0] :
      choices.find(binding => binding.binding_id === requested);
    if (!selected) throw new MemoryAdapterError("PERMISSION_DENIED", "Memory binding is unavailable or ambiguous");
    const { binding_id: _id, ...args } = input ?? {};
    return { slot: selected.routes[action], resource: selected.resource, action,
      args: { ...args, binding_id: selected.provider_binding_id } };
  }
  async function invoke(action, input, options) {
    const selected = route(action, input);
    return invokeSlot(selected.slot, action, selected.args, options);
  }
  function tools() {
    return ["wiki", "page", "note", "trace", "propose"].flatMap(action => {
      const choices = bindings.filter(binding => binding.actions.includes(action));
      if (!choices.length) return [];
      const schema = structuredClone(MEMORY_ACTION_SCHEMAS[action].input);
      if (choices.length === 1) {
        delete schema.properties.binding_id;
        schema.required = schema.required.filter(key => key !== "binding_id");
      } else schema.properties.binding_id = { type: "string", enum: choices.map(binding => binding.binding_id) };
      return [{ name: `memory_${action}`, description: toolDescriptions[action], inputSchema: schema }];
    });
  }
  return { discover, bindings: publicBindings,
    route, invoke, startup: (input = {}, options) => invoke("startup", input, options), tools };
}
