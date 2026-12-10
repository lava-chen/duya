import { createHash } from "node:crypto";
import { WRITE_DESCRIPTION, WRITE_INPUT_SCHEMA, prepareWrite, writeConflict, EDIT_DESCRIPTION, EDIT_INPUT_SCHEMA, prepareVersionedEdit, GREP_DESCRIPTION, GREP_PROPERTIES, READ_PAGE_BYTES, READ_TEXT_DESCRIPTION, readTextPage, searchWorkspace } from "@duya/agent-coding";
import { z } from "zod";
import { createVirtualFsClient, filterGrantedTools, type HarnessConnection, type InvokeResult } from "@duya-ai/harness-sdk";
import type { ModelMessage, ModelToolDef } from "@duya/ai/schema";
import type { GrantSpec, JsonValue, ResourceDescriptor, UserJournalEventDraft } from "@duya-ai/protocol";
import { assertInheritedEnvironment, listWorkerModels, resolveWorkerModel } from "./worker-launch.js";
import { isSessionOnlyModelGrant } from "@duya/plugin/session";
import { isWorkerModelProfile } from "../worker-model-profile.js";
import { ensureTaskWorktree, inspectWorktreeDiff } from "../worktree.js";
import { projectConstraintPrefix } from "./project-constraints.js";
import { readWorkerEvidence } from "./worker-evidence.js";
import { j, object, spec, taskFields, type Project, type Task } from "./project-store.js";

export class PendingApproval extends Error {
  constructor(readonly trapId: string, readonly callId: string, readonly resource: string, readonly action: string,
    readonly args: Record<string, unknown>, readonly key: string) { super("Waiting for approval"); }
}
export const event = (event_type: string, payload: unknown): UserJournalEventDraft => ({event_type,payload:j(payload)});
export const messagePayload = (message: string, job: string, mode: "worker"|"subagent", modelProfile?:string) => ({
  kind:"user_msg", content:[{type:"text",text:message}], delegation:{task_id:job,mode: mode === "worker" ? "reusable" : "one_shot", ...(modelProfile && {model_profile:modelProfile})},
});
const size = (max: number) => z.number().int().min(1).max(max).optional();
const workspace = z.string().min(1).max(1024).transform(value => {
  const p = value === "." ? "/workspace" : value.startsWith("/") ? value : `/workspace/${value}`;
  if ((p !== "/workspace" && !p.startsWith("/workspace/")) || p.split("/").includes("..")) throw new Error("Path must stay in /workspace");
  return p;
});
const docPath = z.string().max(200).regex(/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md$/);
type Context = { conn: HarnessConnection; project: Project; key: string; events: UserJournalEventDraft[]; history: readonly ModelMessage[]; environmentId?:string; checkpoint: () => Promise<void> };
type Action = { def: ModelToolDef; run(input: unknown, ctx: Context): Promise<unknown> };
const tool = <S extends z.ZodType>(name: string, description: string, shape: S, run: (args: z.output<S>, ctx: Context) => unknown | Promise<unknown>): Action => ({
  def:{name,description,inputSchema: z.toJSONSchema(shape, {io:"input"})},
  async run(input,ctx) {return run(shape.parse(input),ctx);},
});
function unwrap(reply: InvokeResult): JsonValue {
  return reply.output ?? null;
}
function agent(project:Project,id:string) {
  const found = project.agents.find(row => row.id === id);
  if (!found) throw new Error("No such project agent");
  return found;
}
export async function sendAgent(conn:HarnessConnection, project:Project, id:string, message:string, key:string, events:UserJournalEventDraft[], asOf = Date.now(), pinnedPrefix?: string) {
  const target = agent(project,id);
  if (target.mode !== "worker") throw new Error("Only reusable workers accept follow-up messages");
  if (["FAILED","TERMINATED"].includes(target.status)) throw new Error("Agent has terminated");
  const job = `job:${key}`;
  await conn.actors.send({target_actor_id:id,payload:j(messagePayload((pinnedPrefix ?? projectConstraintPrefix(project.constraints,target.workspaceScope,asOf)) + message,job,target.mode)),
    idempotency_key:key, correlation_id:job});
  target.lastJobId = job; target.status = "ACTIVE";
  events.push(event("coordinator.agent.updated",{agent:target}));
  return {actor_id:id, job_id:job, sent:true};
}
async function constraintPrefix(project: Project, key: string, scope: string | undefined, checkpoint: () => Promise<void>) {
  const batch = project.toolBatch;
  if (batch?.constraintPrefixes && Object.hasOwn(batch.constraintPrefixes,key)) return batch.constraintPrefixes[key]!;
  const prefix = projectConstraintPrefix(project.constraints,scope,Date.now());
  if (!batch || !project.constraints) return prefix;
  // Persist exact assignment bytes before issuing the idempotent delegation/send.
  (batch.constraintPrefixes ??= {})[key] = prefix;
  await checkpoint();
  return prefix;
}
const list = async ({conn,project}:Context) => {
  const live = await conn.actors.list({limit:200});
  return project.agents.map(a => {
    const row = live.find(child => child.child_actor_id === a.id);
    return {...a,status:row?.status ?? a.status};
  });
};
function dynamicPrefix(value: string) {
  if (!/^\/ext\/(?:mcp|memory)(?:\/|$)/.test(value)) throw new Error("Only the MCP and Memory extensions are available here");
  return value;
}
function matches(d:ResourceDescriptor,resource:string,action:string) {
  return d.resource === resource && d.action === action;
}
function validateTasks(next:Task[],project:Project) {
  const ids = new Set(next.map(t=>t.id));
  for (const t of next) {
    if (t.dependsOn.some(id=>!ids.has(id))) throw new Error("Task dependency does not exist");
    for (const id of t.agentIds) agent(project,id);
  }
}
function capabilityCall(conn: HarnessConnection, resource: string, action: string, args:JsonValue, key:string, sideEffect:boolean) {
  const effectKey = sideEffect ? key : `read:${conn.epoch}:${key}`;
  return conn.invoke(resource,action,args,{idempotencyKey:effectKey,sideEffect,onTrap:"return_pending",signal:conn.abortSignal}).then(reply=>{
    if (reply.effect_status === "trap_pending" && reply.trap_id) {
      throw new PendingApproval(reply.trap_id,reply.call_id,resource,action,object(args),effectKey);
    }
    return unwrap(reply);
  });
}
const actions = [
  tool("send_message","Send a user-visible message. end_turn defaults to true. Use false to report progress and continue working.",z.object({message:spec.text,end_turn:z.boolean().optional()}),({message,end_turn},c)=>{
    c.events.push(event("coordinator.reply",{message,project_id:c.project.projectId,source:"send_message"}));
    c.project.summary=message;
    c.project.needsVisibleReply=false;
    if(end_turn !== false) {
      c.project.endTurn=true;
      c.project.phase="idle";
      c.events.push(event("coordinator.phase",{phase:"idle",project_id:c.project.projectId}));
    }
    return {sent:true,end_turn:end_turn!==false};
  }),
  tool("ask_question","Ask the user a question with optional choices, and wait for their answer.",z.object({question:spec.text,options:z.array(spec.title).max(8).optional()}),({question,options},c)=>{
    c.events.push(event("coordinator.question",{question,options:options??[]}));
    c.project.needsVisibleReply=false;
    c.project.endTurn=true;
    c.project.waitingForAnswer=true;
    c.project.summary=`The project needs an answer: ${question}`;
    c.project.phase="waiting_human";
    c.events.push(event("coordinator.phase",{phase:"waiting_human",project_id:c.project.projectId}));
    return {waiting_for_user:true};
  }),
  tool("list_files","List one authorized workspace directory.",z.object({path:workspace}),({path},{conn})=>
    conn.invoke("/fs","readdir",{path,limit:120}).then(unwrap)),
  tool("read_file",READ_TEXT_DESCRIPTION,z.object({
    path:workspace,startLine:z.number().int().min(1).optional(),endLine:z.number().int().min(1).optional(),
    offset:z.number().int().min(0).optional(),cursor:z.string().min(1).max(512).optional(),
    version:z.string().min(1).max(512).optional(),maxBytes:z.number().int().min(4).max(READ_PAGE_BYTES).optional(),
  }),async (input,{conn})=>
    (await readTextPage(conn,input,{signal:conn.abortSignal})).output),
  {
    def: { name: "search_files", description: GREP_DESCRIPTION, inputSchema: {
      type: "object", properties: GREP_PROPERTIES, required: ["query"], additionalProperties: false,
    } },
    async run(input: unknown, {conn, key}: Context) {
      const args = z.object({
        path: workspace.optional(), query: z.string(), glob:z.string().optional(), isRegex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(), maxMatches: z.number().optional(), mode:z.enum(["lines", "files"]).optional(),
      }).strict().parse(input);
      return searchWorkspace(conn, args, { signal: conn.abortSignal, idempotencyKey: key ? `read:${conn.epoch}:${key}` : undefined });
    },
  },
  {
    def:{name:"write_file",description:WRITE_DESCRIPTION,inputSchema:WRITE_INPUT_SCHEMA},
    async run(input:unknown,{conn,key,project,checkpoint}:Context){
      const turn=project.toolBatch;
      const prior=turn?.preparedWrite;
      // Replay the exact approved replacement without reading a new version.
      if(prior?.key===key){
        return capabilityCall(conn,"/fs","write",prior.args,key,true).catch(err=>{throw writeConflict("replace",err);});
      }
      const args=z.record(z.string(),z.unknown()).parse(input);
      const {content,...rest}=args;
      if(content!==undefined&&rest.data!==undefined) throw new Error("Use data, not both data and content");
      if(rest.mode==="replace"&&!turn) throw new Error("No active replacement turn");
      const plan=await prepareWrite(conn,{
        ...rest,path:workspace.parse(args.path),...(content===undefined?{}:{data:content}),
      },{idempotencyKey:`read:${conn.epoch}:${key}`,abortSignal:conn.abortSignal});
      if(plan.kind==="unchanged") return {changed:false};
      if(plan.kind==="replace"&&turn){
        turn.preparedWrite={key,kind:"replace",args:plan.args};
        await checkpoint();
      }
      return capabilityCall(conn,"/fs","write",plan.args,key,true).catch(err=>{throw writeConflict(plan.kind,err);});
    },
  },
  {
    def:{name:"edit_file",description:EDIT_DESCRIPTION,inputSchema:EDIT_INPUT_SCHEMA},
    async run(input:unknown,{conn,key,project,checkpoint}:Context){
      const turn=project.toolBatch;
      if(!turn) throw new Error("No active edit turn");
      if(turn.preparedEdit?.key!==key){
        const args=z.record(z.string(),z.unknown()).parse(input);
        // Accept the historical field names, but require the version exposed by Read.
        const {old,replacement,...remaining}=args;
        if((old!==undefined||replacement!==undefined)&&(remaining.oldText!==undefined||remaining.newText!==undefined||remaining.edits!==undefined)){
          throw new Error("Do not mix edit input shapes");
        }
        const plan=await prepareVersionedEdit(conn,{
          ...remaining,path:workspace.parse(args.path),
          ...(old!==undefined||replacement!==undefined?{oldText:old,newText:replacement}:{}),
        },{idempotencyKey:`read:${conn.epoch}:${key}`,abortSignal:conn.abortSignal});
        if(plan.kind==="unchanged") return {changed:false,replacements:0};
        turn.preparedEdit={key,args:plan.args,replacements:plan.replacements};
        await checkpoint();
      }
      const output=await capabilityCall(conn,"/fs","write",turn.preparedEdit.args,key,true);
      return {...object(output),changed:true,replacements:turn.preparedEdit.replacements??1};
    },
  },
  tool("run_shell","Run /bin/sh in the authorized workspace. Long commands yield a job ID; use bash_status to read it, bash_stop to stop it, or bash_wait to continue when it exits.",
    z.object({command:spec.text,cwd:workspace.optional(),timeoutMs:size(3_600_000),waitMs:z.number().int().min(0).max(10_000).optional(),background:z.boolean().optional()}),
    ({command,cwd,timeoutMs,background},{conn,key})=>capabilityCall(conn,"/process","run",{
      program:"/bin/sh",args:["-c",command],cwd:cwd??"/workspace",timeout_ms:timeoutMs??60_000,
      ...(background ? {background:true} : {detachable:true}),
    },key,true)),
  tool("list_tasks","Return independent project tracking records. This never schedules work.",z.object({}),(_,{project})=>project.tasks),
  tool("create_tasks","Create planning records; this does not start any agents.",z.object({tasks:z.array(z.object(taskFields)).min(1).max(16)}),({tasks},{project,key,events})=>{
    if(project.tasks.length+tasks.length>100) throw new Error("Project task limit reached");
    const added:Task[] = tasks.map((t,i)=>({id:`task:${key}:${i}`,title:t.title,description:t.description??"",status:t.status??"open",
      priority:t.priority??"normal",agentIds:t.agentIds??[],notes:t.notes??[],references:t.references??[],dependsOn:t.dependsOn??[]}));
    const next=[...project.tasks,...added]; validateTasks(next,project); project.tasks=next;
    for(const t of added) events.push(event("coordinator.task.updated",{task:t}));
    return added;
  }),
  tool("update_tasks","Patch independent tracking records without sending work or controlling an agent.",z.object({
    tasks:z.array(z.object({...taskFields,title:spec.title.optional(),id:spec.id})).min(1).max(16),
  }),({tasks},{project,events})=>{
    if(tasks.some(t=>!project.tasks.some(row=>row.id===t.id)) || new Set(tasks.map(t=>t.id)).size!==tasks.length) throw new Error("Unknown or repeated task ID");
    const next=project.tasks.map(row=>{const patch=tasks.find(t=>t.id===row.id); return patch?{...row,...patch}:row;});
    validateTasks(next,project);project.tasks=next;
    const changed=next.filter(row=>tasks.some(t=>t.id===row.id));
    for(const row of changed) events.push(event("coordinator.task.updated",{task:row}));
    return changed;
  }),
  tool("delete_tasks","Delete tracking records without stopping any agents. Referenced dependencies must first be updated.",z.object({
    ids:z.array(spec.id).min(1).max(16),
  }),({ids},{project,events})=>{
    const next=project.tasks.filter(t=>!ids.includes(t.id)); validateTasks(next,project);
    for(const t of project.tasks) if(ids.includes(t.id)) events.push(event("coordinator.task.deleted",{id:t.id}));
    project.tasks=next;return {deleted:ids};
  }),
  tool("list_agents","List project agents and current Kernel status, independent of tracked tasks.",z.object({}),(_,c)=>list(c)),
  tool("get_agent_status","Get a particular project agent's Kernel status.",z.object({agent_id:spec.agent}),async ({agent_id},c)=>{
    agent(c.project,agent_id);return (await list(c)).find(a=>a.id===agent_id);
  }),
  tool("list_agent_harnesses","List the project’s actually bound Worker and Reviewer slots and their permissions.",z.object({}),(_,{conn})=>{
    return ["coding_worker","reviewer"].flatMap(slot=>{
      const binding=conn.contracts.get(slot);
      return binding?.kind==="harness" ? [{slot,capability:binding.resolved_capability,harness:binding.harness_template,
        read_only_workspace:binding.authority?.read_only_workspace===true}] : [];
    });
  }),
  tool("list_worker_models","List configured model profiles this project can delegate. These are profile IDs, not raw model names.",z.object({}),
    async (_,{conn,environmentId})=>({model_profiles:await listWorkerModels(conn,await conn.actors.capabilities()),environment_id:environmentId??null})),
  tool("create_agent","Start a bound Coding-compatible harness asynchronously. Use worker for repeated communication; subagent for one shot. Default workspace scope is read-only; request worktree for independent code edits. Use list_worker_models before requesting a different model_profile. Workers always inherit the project environment.",z.object({
    name:spec.title,mode:z.enum(["worker","subagent"]),prompt:spec.text,scope:z.enum(["read_only","worktree"]).optional(),slot:z.enum(["coding_worker","reviewer"]).optional(),
    model_profile:z.string().refine(isWorkerModelProfile).optional(),
    environment_id:z.string().trim().min(1).max(160).optional(), workspace_scope:workspace.optional(),
  }),async ({name,mode,prompt,scope,slot,model_profile,environment_id,workspace_scope},{conn,project,key,events,environmentId,checkpoint})=>{
    assertInheritedEnvironment(environment_id,environmentId);
    if(project.agents.length>=64) throw new Error("Project agent limit reached");
    const boundSlot = slot??"coding_worker"; const binding=conn.contracts.get(boundSlot);
    if(!binding || binding.kind!=="harness") throw new Error("No trusted harness binding for " + boundSlot);
    if(scope==="worktree" && binding.authority?.read_only_workspace) throw new Error("The selected slot only allows read-only work");
    if(scope==="worktree" && workspace_scope && workspace_scope!=="/workspace") throw new Error("A worktree is created from the project root. Use read_only for a narrower folder.");
    const fs=createVirtualFsClient(conn);
    const parentGrants=await conn.actors.capabilities();
    const selectedModel=model_profile ? await resolveWorkerModel(conn,parentGrants,model_profile) : undefined;
    if(workspace_scope && workspace_scope!=="/workspace" && (await fs.stat(workspace_scope)).kind!=="dir") {
      throw new Error("The requested workspace scope is not an authorized directory");
    }
    const worktree=scope==="worktree"?await ensureTaskWorktree({
      async invoke(resource,action,args,options){
        const reply=await conn.invoke(resource,action,args,{...options,onTrap:"return_pending",signal:conn.abortSignal});
        if (reply.effect_status === "trap_pending" && reply.trap_id) {
          if (!options?.idempotencyKey) throw new Error("Worktree approval requires an effect key");
          throw new PendingApproval(reply.trap_id,reply.call_id,resource,action,object(args),options.idempotencyKey);
        }
        return reply;
      },
    },fs,project.projectId,`${conn.actorId}:${key}`,1,{updateGitExclude:false}):undefined;
    const job=`job:${key}`;
    const grants:GrantSpec[] = parentGrants.flatMap(g=>{
      if (isSessionOnlyModelGrant(g)) return [];
      if(g.policy==="deny" || g.revoked_at_ms!==null || (g.expires_at_ms!==null && g.expires_at_ms<=Date.now())) return [];
      const resource=g.resource_pattern;
      if(selectedModel && resource.startsWith("/models/"))return [];
      if(resource!=="/fs" && !(worktree && resource==="/process") && !resource.startsWith("/models/"))return [];
      const ceiling=resource==="/fs" && !worktree ? ["read","stat","readdir"] : null;
      const actions=ceiling ? g.actions.includes("*")?ceiling:g.actions.filter(a=>ceiling.includes(a)) : g.actions;
      if(!actions.length)return [];
      return [{resource_pattern:resource,actions,policy:g.policy,constraints:g.constraints,expires_at_ms:g.expires_at_ms}];
    });
    if(selectedModel)grants.push(selectedModel);
    grants.push({resource_pattern:`/actors/${conn.actorId}`,actions:["send"],policy:"allow",constraints:{
      path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,allowed_harnesses:null,max_timeout_ms:null,
      max_bytes:null,allowed_secrets:null,extra:null,
    },expires_at_ms:null});
    const workspaceScope = workspace_scope ?? "/workspace";
    const assignment = await constraintPrefix(project,key,workspaceScope,checkpoint) + prompt;
    const spawned=await conn.actors.delegate(boundSlot,{
      idempotencyKey:key,initialMessage:j(messagePayload(assignment,job,mode,model_profile)),readOnlyWorkspace:!worktree,grants,
      mounts:[{virtual_path:"/workspace",from_parent_path:worktree??workspace_scope??"/workspace",mode:worktree?"read_write":"read_only"}],
      metadata:{title:name,coordinator_project:project.projectId,coordinator_mode:mode,...(model_profile&&{coordinator_model_profile:model_profile})},
    });
    const row={id:spawned.child_actor_id,label:name,harness:spawned.harness_template,mode,status:"ACTIVE",...(worktree&&{worktree}),...(model_profile&&{modelProfile:model_profile}),lastJobId:job,workspaceScope};
    if(!project.agents.some(a=>a.id===row.id)) project.agents.push(row);
    events.push(event("coordinator.agent.updated",{agent:row}));
    return {...row,actor_id:row.id};
  }),
  tool("send_to_agent","Send follow-up work or a message to a reusable project worker without waiting for it.",z.object({agent_id:spec.agent,message:spec.text}),
    async ({agent_id,message},{conn,project,key,events,checkpoint})=>sendAgent(conn,project,agent_id,message,key,events,
      undefined,await constraintPrefix(project,key,agent(project,agent_id).workspaceScope,checkpoint))),
  tool("stop_agent","Request a soft stop of the current turn of a project agent. The reusable worker is not deleted.",z.object({agent_id:spec.agent}),async ({agent_id},{conn,project,key,checkpoint})=>{
    agent(project,agent_id);
    if(!project.toolBatch || project.toolBatch.stopIntents?.includes(key)) throw new Error("Stop request could not be safely replayed; check the agent status");
    // Cancellation has no effect key. Commit intent before calling it; never repeat after a crash.
    (project.toolBatch.stopIntents ??= []).push(key);await checkpoint();
    return conn.actors.cancel({child_actor_id:agent_id,force:false});
  }),
  tool("inspect_agent_worktree","Review the changed files in an isolated project agent's worktree. Never merge automatically.",z.object({agent_id:spec.agent}),({agent_id},{conn,project})=>{
    const worker=agent(project,agent_id);
    if(!worker.worktree) throw new Error("This agent has no isolated worktree");
    return inspectWorktreeDiff(conn,worker.worktree,project.projectId,worker.id,1);
  }),
  tool("verify_worker_result","Read the committed receipt for the worker's exact current job_id, not the latest unrelated result. Checks declared artifact existence via the Kernel when the workspace mapping is known; reported tests and task quality still need verification.",z.object({
    agent_id:spec.agent,job_id:spec.id,
  }),({agent_id,job_id},{conn,project,key})=>readWorkerEvidence(conn.actors,agent(project,agent_id),job_id,async path=>{
    try {
      const statKey = createHash("sha256").update(path).digest("hex").slice(0, 24);
      return await capabilityCall(conn,"/fs","stat",j({path,compute_etag:false}),`${key}:artifact:${statKey}`,false);
    } catch (err) {
      if (err instanceof PendingApproval || conn.abortSignal?.aborted || object(err).code === "CANCELLED") throw err;
      return null;
    }
  })),
  tool("read_agent_transcript","Read bounded entries for a project agent only, optionally continuing after an entry sequence.",z.object({
    agent_id:spec.agent,after_seq:z.number().int().min(0).optional(),limit:size(50),
  }),({agent_id,after_seq,limit},{conn,project})=>{
    agent(project,agent_id);return conn.actors.entries({actor_id:agent_id,head_entry_id:null,after_seq:after_seq??null,limit:limit??20});
  }),
  tool("search_project_transcript","Find past user messages and actual visible replies in this project by literal keyword. Does not search other users or projects.",z.object({
    query:z.string().trim().min(1).max(200),limit:size(20),
  }),({query,limit},{history})=>{
    const needle=query.toLocaleLowerCase();
    const results:Array<{index:number;role:string;text:string}>=[];
    for(let i=history.length-1;i>=0 && results.length<(limit??8);i--){
      const turn=history[i]!;
      const sent=new Set(history[i+1]?.content.flatMap(b=>b.type==="tool_result" && b.ok ? [b.toolUseId] : [])??[]);
      const text=turn.content.flatMap(block=>{
        if(turn.role==="user" && block.type==="text")return [block.text];
        if(turn.role==="assistant" && block.type==="tool_use" && block.name==="send_message" && sent.has(block.id) && typeof block.input.message==="string")return [block.input.message];
        return [];
      }).join("\n");
      if(text.toLocaleLowerCase().includes(needle))results.push({index:i,role:turn.role,text:text.slice(0,2000)});
    }
    return results;
  }),
  tool("list_project_documents","List project document paths. Project docs are not user memory.",z.object({}),(_,{project})=>project.documents.map(d=>d.path)),
  tool("read_project_document","Read a canonical project Markdown document.",z.object({path:docPath}),({path},{project})=>project.documents.find(d=>d.path===path)??null),
  tool("write_project_document","Save project knowledge, decisions, plans or preferences as a canonical Markdown document.",z.object({path:docPath,content:z.string().max(16_000)}),
    ({path,content},{project,events})=>{
      if(!project.documents.some(d=>d.path===path) && project.documents.length>=32) throw new Error("Project document limit reached");
      project.documents=[...project.documents.filter(d=>d.path!==path),{path,content}];
      events.push(event("coordinator.document.updated",{path,content}));return {path};
    }),
  tool("discover_tools","Discover authorized MCP or Memory tool definitions on demand. Use an /ext/mcp or /ext/memory prefix.",z.object({prefix:z.string().min(1).max(200),query:z.string().max(100).optional()}),
    async ({prefix,query},{conn})=>{
      const rows=await conn.listResources(dynamicPrefix(prefix));
      const needle=query?.toLowerCase()??"";
      return rows.filter(d=>`${d.resource} ${d.action} ${d.description??""}`.toLowerCase().includes(needle)).slice(0,30);
    }),
  tool("call_tool","Invoke an exact MCP or Memory resource/action returned by discover_tools. Kernel permissions and approvals apply.",z.object({
    resource:z.string().min(1).max(250),action:z.string().min(1).max(120),args:z.record(z.string(),z.unknown()),
  }),async ({resource,action,args},{conn,key})=>{
    const descriptor=(await conn.listResources(dynamicPrefix(resource))).find(d=>matches(d,resource,action));
    if(!descriptor) throw new Error("The requested extension tool is not registered for this actor");
    return capabilityCall(conn,resource,action,j(args),key,descriptor.side_effect);
  }),
];
const capabilities: Readonly<Record<string, readonly [string,string]>> = {
  list_files:["/fs","readdir"], read_file:["/fs","read"], search_files:["/fs","read"],
  write_file:["/fs","write"], edit_file:["/fs","write"], run_shell:["/process","run"],
  inspect_agent_worktree:["/process","run"], create_agent:["/actors","spawn"], list_agents:["/actors","list"],
};
export async function modelTools(conn:HarnessConnection) {
  const grants=await conn.actors.capabilities();
  const requirements=Object.entries(capabilities).map(([name,[resource,action]])=>({name,resource,action}));
  const allowed=new Set(filterGrantedTools(requirements,grants).map(r=>r.name));
  if (!allowed.has("read_file")) allowed.delete("edit_file");
  if (!["coding_worker","reviewer"].some(slot=>conn.contracts?.get(slot)?.kind==="harness")) allowed.delete("create_agent");
  return actions.flatMap(item=>!(item.def.name in capabilities)||allowed.has(item.def.name)?[item.def]:[]);
}
export const actionsByName = new Map(actions.map(item=>[item.def.name,item]));
export function jobEvent(payload:unknown) {
  const data=object(payload);const result=object(data.result);
  if(data.kind==="coding.subagent_result") return {status:String(result.status??"completed"),message:String(result.summary??result.text??result.reason??"Worker reported a result"),jobId: result.task_id};
  if(data.kind==="child_exited") return {status:String(data.status??"TERMINATED"),message:`Agent exited: ${String(data.status??"unknown")}`,jobId:undefined};
  return {status:String(data.status??"message"),message:String(data.message??"Worker sent a message"),jobId:undefined};
}
