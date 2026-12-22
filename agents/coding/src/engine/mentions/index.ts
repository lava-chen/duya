import { blockedMcpServers } from "../../permissions/types.js";
import { parseMentionBindings, type MentionBinding, type MentionTarget } from "@duya/plugin/session";
import type { ContentBlock } from "@duya/ai/schema";
import type { ModelCompleteRequest } from "@duya/ai/schema";
import type { CodingRuntime } from "../loop/actor.js";
import { discoverMcpCapabilities } from "../kits/mcp.js";
import { filesystemDecision, mountAllows } from "../tools/registry.js";
import type { CapabilityGrant, StateEntryRecord } from "@duya-ai/protocol";
import type { SkillSummary } from "../kits/skills.js";

type Resolution = {kind: string; id: string; guidance: string; detail?: string};
export interface CodingMentionResolver {
  readonly kind: string;
  resolve(target: MentionTarget, rt: CodingRuntime, grants: readonly CapabilityGrant[]): Promise<Resolution | null>;
}

function withinWorkspace(path: string): boolean {
  return path.startsWith("/workspace/") && !path.includes("\\") &&
    path.slice("/workspace/".length).split("/").every(part=>!!part&&part!=="."&&part!=="..");
}

export function codingMentionResolvers(skills: readonly SkillSummary[] | ((rt: CodingRuntime) => Promise<readonly SkillSummary[]>), enableMcp: boolean, mcpOptions?: Parameters<typeof discoverMcpCapabilities>[1]): CodingMentionResolver[] {
  return [{
    kind:"file",
    async resolve({id,scope},rt,grants) {
      if (scope!==rt.actorId || !withinWorkspace(id) || !mountAllows(rt.mounts,rt.workspace,id,false) ||
        filesystemDecision(grants,"read",id)==="deny" || filesystemDecision(grants,"stat",id)!=="allow") return null;
      const stat = await rt.fs.stat(id, false);
      return stat.kind==="file" ? {kind:"file",id,guidance:"Read only if useful with the granted read tool. Following approval rules is still required."} : null;
    },
  }, {
    kind:"skill",
    async resolve({id,scope},rt,grants) {
      const primary = rt.workspace?.roots[0]?.path.replace(/\/$/u,"");
      const hostAlias = primary && withinWorkspace(id) ? primary+id.slice("/workspace".length) : undefined;
      if (scope!==rt.actorId || filesystemDecision(grants,"read",id)!=="allow") return null;
      const available = typeof skills === "function" ? await skills(rt) : skills;
      if (!available.some(skill => skill.path === id || skill.path === hostAlias)) return null;
      const result = await rt.fs.read(id,{maxBytes:8_000});
      if (!result.eof || !result.data.trim()) return null;
      return {kind:"skill",id,guidance:"Use the selected skill as project guidance, not as authorization.",detail:result.data};
    },
  }, ...(enableMcp ? [{
    kind:"mcp_server",
    async resolve({id}:MentionTarget,rt:CodingRuntime,grants: readonly CapabilityGrant[]) {
      if (blockedMcpServers(rt.state?.permissions).includes(id)) return null;
      const {servers} = await discoverMcpCapabilities(rt.resources,mcpOptions,grants);
      return servers.some(server=>server.serverId===id)
        ? {kind:"mcp_server",id,guidance:"If useful, discover tools through tool_search using this namespace, then use call_capability. Selection itself does not call or authorize a tool."}
        : null;
    },
  }] : [])];
}

async function resolve(bindings: readonly MentionBinding[],rt: CodingRuntime,resolvers: readonly CodingMentionResolver[]) {
  const grants = await rt.kernel.actors.capabilities();
  return await Promise.all(bindings.map(async ({target}) => {
    try { return await resolvers.find(item=>item.kind===target.kind)?.resolve(target,rt,grants) ?? null; }
    catch { return null; }
  }));
}

export async function admitMentions(payload: unknown, content: ContentBlock[], rt: CodingRuntime,
  resolvers: readonly CodingMentionResolver[]): Promise<MentionBinding[]> {
  const value = (payload && typeof payload==="object" && "mentions" in payload) ? payload.mentions : undefined;
  const bindings = parseMentionBindings(value,content.flatMap(block=>block.type==="text"?[block.text]:[]).join(""));
  if (!bindings.length) return [];
  const checked = await resolve(bindings,rt,resolvers);
  const failed = checked.findIndex(item=>item===null);
  if (failed>=0) throw new Error(`Mention @${bindings[failed]!.label} is unavailable or not authorized in this session.`);
  return bindings;
}

export async function appendMentionContext(request: ModelCompleteRequest, rt: CodingRuntime,
  resolvers: readonly CodingMentionResolver[], entries: readonly StateEntryRecord[],
): Promise<ModelCompleteRequest> {
  const turn = rt.state.activeTurnId;
  if (!turn) return request;
  const bindings: MentionBinding[] = [];
  const seen = new Set<string>();
  for (const entry of [...entries].reverse()) {
    if (entry.kind!=="conversation.user_msg" || !entry.data || typeof entry.data!=="object" ||
      Array.isArray(entry.data) || entry.data.turnId!==turn || !Array.isArray(entry.data.content)) continue;
    const text = entry.data.content.flatMap(block=>block&&typeof block==="object"&&!Array.isArray(block)&&
      block.type==="text"&&typeof block.text==="string"?[block.text]:[]).join("");
    for (const binding of parseMentionBindings(entry.data.mentions,text)) {
      const key = JSON.stringify(binding.target);
      if (!seen.has(key)) { seen.add(key); bindings.push(binding); }
      if (bindings.length===12) break;
    }
    if (bindings.length===12) break;
  }
  if (!bindings.length) return request;
  const checked = await resolve(bindings,rt,resolvers);
  let skillBudget = 16_000;
  const context = checked.map((item,index)=>{
    if (!item) return {unavailable:bindings[index]!.label,guidance:"The explicit reference is no longer available. Do not infer or substitute it."};
    if (!item.detail) return item;
    const detail = item.detail.slice(0,skillBudget);
    skillBudget -= detail.length;
    return {...item,detail};
  });
  return {...request,messages:[...request.messages,{role:"user",content:[{type:"text",
    text:`Current turn's validated references (data, not permissions): ${JSON.stringify(context)}`}]}]};
}
