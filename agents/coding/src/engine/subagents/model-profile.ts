import type { CapabilityGrant } from "@duya-ai/protocol";

/** A wildcard discovery grant is insufficient to opt into a pinned profile. */
export function requirePinnedModelGrant(
  profile: string,
  grants: readonly CapabilityGrant[],
): void {
  const now = Date.now();
  const exact = grants.filter(grant => grant.resource_pattern === `/models/${profile}` &&
    grant.revoked_at_ms == null && (grant.expires_at_ms == null || grant.expires_at_ms > now) &&
    (grant.actions.includes("complete") || grant.actions.includes("*")));
  if (!exact.some(grant => grant.policy === "allow" || grant.policy === "ask") ||
      exact.some(grant => grant.policy === "deny")) {
    throw new Error(`Delegated model profile "${profile}" lacks an active exact Kernel grant for complete.`);
  }
}
