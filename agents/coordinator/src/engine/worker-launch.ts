import { filterGrantedTools, type HarnessConnection } from "@duya-ai/harness-sdk";
import { isSessionOnlyModelGrant } from "@duya/plugin/session";
import type { CapabilityGrant, GrantSpec } from "@duya-ai/protocol";
import { isWorkerModelProfile } from "../worker-model-profile.js";

const modelResource = (id: string) => `/models/${id}`;
const completion = (id: string) => ({resource:modelResource(id),action:"complete"});
export async function listWorkerModels(conn: Pick<HarnessConnection,"listResources">, grants: readonly CapabilityGrant[]) {
  const descriptors = await conn.listResources("/models/");
  return [...new Set(filterGrantedTools(descriptors.filter(item => item.action === "complete" &&
    item.resource.startsWith("/models/") && isWorkerModelProfile(item.resource.slice("/models/".length))), grants.filter(grant => !isSessionOnlyModelGrant(grant)))
    .map(item => item.resource.slice("/models/".length)))].sort();
}

export async function resolveWorkerModel(
  conn: Pick<HarnessConnection,"listResources">, grants: readonly CapabilityGrant[], id: string,
): Promise<GrantSpec> {
  const denied = () => new Error(`Worker model profile is not available to this project: ${id}`);
  if (!isWorkerModelProfile(id) || !(await listWorkerModels(conn, grants)).includes(id)) throw denied();
  const { resource, action } = completion(id);
  const active = grants.filter(g => !isSessionOnlyModelGrant(g) && g.revoked_at_ms == null && (g.expires_at_ms == null || g.expires_at_ms > Date.now())
    && (g.actions.includes(action) || g.actions.includes("*")));
  // Match the same precedence as filterGrantedTools. Narrow the winning rule,
  // rather than replacing an exact approval rule with a wildcard allow.
  const source = [resource,"/models/*","*"].map(pattern=>active
    .filter(row=>row.resource_pattern===pattern)
    .sort((a,b)=>["deny","ask","allow"].indexOf(a.policy)-["deny","ask","allow"].indexOf(b.policy))[0])
    .find(row=>row!==undefined);
  if (!source || source.policy==="deny") throw denied();
  return {resource_pattern:resource,actions:[action],policy:source.policy,
    constraints:source.constraints,expires_at_ms:source.expires_at_ms};
}

export function assertInheritedEnvironment(requested: string | undefined, current: string | undefined) {
  if (requested !== undefined && requested !== current) {
    throw new Error("Workers inherit the project environment. Open a project in the requested environment; cross-environment supervised spawn is not supported.");
  }
}
