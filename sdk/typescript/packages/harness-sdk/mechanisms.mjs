export async function queryUnresolvedEffects(kernel) {
  return (await kernel.bootstrap()).unresolved_effects;
}

const VALID_EFFECT_RESOLUTIONS = new Set([
  "confirmed_settled",
  "confirmed_not_executed",
  "abandoned",
]);

export function recoverEffect(kernel, input) {
  if (!VALID_EFFECT_RESOLUTIONS.has(input.resolution)) {
    throw new TypeError(
      `Invalid effect resolution: ${String(input.resolution)}. Expected one of: confirmed_settled, confirmed_not_executed, abandoned`,
    );
  }
  if (input.evidence == null) {
    throw new TypeError("Resolving an unknown effect requires evidence");
  }
  return kernel.resolveEffect(input);
}

export function createTrapBarrier(trapIds, mode) {
  return { trap_ids: [...trapIds], mode };
}

export async function parkForTraps(kernel, input, barrier) {
  if (barrier.trap_ids.length === 0) {
    return { status: "traps_already_settled", result: { parked: false, cp_seq: input.expectedCheckpointSeq } };
  }
  const result = await kernel.park({ ...input, waitTraps: barrier });
  const status = result.parked
    ? "parked"
    : result.next_messages?.length ? "inbox_non_empty" : "traps_already_settled";
  return { status, result };
}

const policyRank = { allow: 0, ask: 1, deny: 2 };

function specificity(pattern, resource) {
  if (pattern === "*") return 0;
  if (pattern === resource) return pattern.length * 2 + 2;
  if (!pattern.endsWith("/*")) return -1;
  const prefix = pattern.slice(0, -2);
  return resource === prefix || resource.startsWith(prefix + "/") ? prefix.length * 2 + 1 : -1;
}

/** Filters declarations by resource/action and grant precedence.
 * The Kernel evaluates invocation arguments against grant constraints.
 */
export function filterGrantedTools(declared, grants, nowMs = Date.now()) {
  const active = grants.filter(grant => grant.revoked_at_ms == null
    && (grant.expires_at_ms == null || grant.expires_at_ms > nowMs));
  return declared.filter(({ resource, action }) => {
    let rank = -1;
    let policy = "deny";
    for (const grant of active) {
      if (!grant.actions.includes(action) && !grant.actions.includes("*")) continue;
      const score = specificity(grant.resource_pattern, resource);
      if (score < 0) continue;
      if (score > rank || (score === rank && policyRank[grant.policy] > policyRank[policy])) {
        rank = score;
        policy = grant.policy;
      }
    }
    return policy !== "deny";
  });
}
