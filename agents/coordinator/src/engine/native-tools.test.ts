import { expect, it, vi } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { actionsByName, modelTools } from "./native-tools.js";
import { activeProjectTranscript, visibleHistoryEntries } from "./conversation-history.js";
import { restoreProject } from "./project-store.js";

function fixture() {
  const project=restoreProject(null,"coordinator-id");
  const invoke=vi.fn();
  const conn={invoke,actors:{spawn:vi.fn(),send:vi.fn(),capabilities:vi.fn(async()=>[])}} as unknown as HarnessConnection;
  return {conn,invoke,project,events:[],key:"c:2:1:0",history:[],checkpoint:vi.fn(async()=>{})};
}

it("tracks tasks without creating, sending or cancelling actors",async()=>{
  const c=fixture();
  c.project.agents.push({id:"worker",label:"Worker",harness:"test",mode:"worker",status:"PARKED"});
  await actionsByName.get("create_tasks")!.run({tasks:[{title:"Design",agentIds:["worker"]}]},c);
  expect(c.project.tasks[0]).toMatchObject({title:"Design",agentIds:["worker"],status:"open"});
  const next=await actionsByName.get("update_tasks")!.run({tasks:[{id:c.project.tasks[0]!.id,status:"done"}]},c);
  expect(next).toEqual([expect.objectContaining({status:"done",agentIds:["worker"]})]);
  expect(c.conn.actors.spawn).not.toHaveBeenCalled();
  expect(c.conn.actors.send).not.toHaveBeenCalled();
});

it("offers only granted filesystem/process capabilities and keeps tracker tools",async()=>{
  const c=fixture();
  const names=(await modelTools(c.conn)).map(tool=>tool.name);
  expect(names).toContain("list_tasks");
  expect(names).toContain("send_message");
  expect(names).not.toContain("write_file");
  expect(names).not.toContain("run_shell");
});

it("keeps an edit's prepared bytes on the same effect key across recovery",async()=>{
  const c=fixture();
  c.project.toolBatch={assistantId:"assistant",results:{}};
  const version="text-v1:"+"1".repeat(64),etag="sha256:"+"2".repeat(64);
  c.invoke.mockResolvedValueOnce({output:{data:"hello\n",etag,eof:true,edit_version:version,encoding:"utf8",bytes_read:6,total_size:6}})
    .mockResolvedValue({output:{bytes_written:2}});
  const args={path:"README",old:"hello\n",replacement:"hi",version};
  const edit=actionsByName.get("edit_file")!;
  await edit.run(args,c);
  await edit.run(args,c);
  expect(c.checkpoint).toHaveBeenCalledTimes(1);
  expect(c.invoke.mock.calls[1]).toEqual(c.invoke.mock.calls[2]);
  expect(c.invoke.mock.calls[1]![2]).toMatchObject({path:"/workspace/README",data:"hi",edit_version:version,precondition:{mode:"if_match",etag}});
  expect(c.invoke.mock.calls[1]![3]).toMatchObject({sideEffect:true,idempotencyKey:c.key});
});

it("uses a Read version to prepare a Write replacement and preserves its exact bytes on recovery",async()=>{
  const c=fixture();
  c.project.toolBatch={assistantId:"assistant",results:{}};
  const version="text-v1:"+"a".repeat(64),etag="sha256:"+"b".repeat(64);
  c.invoke.mockResolvedValueOnce({output:{data:"old",encoding:"utf8",edit_version:version,eof:true,total_size:3,bytes_read:3,etag}})
    .mockResolvedValue({output:{bytes_written:3}});
  const write=actionsByName.get("write_file")!;
  const input={path:"README",data:"new",mode:"replace",version};
  await write.run(input,c);
  await write.run(input,c);
  expect(c.checkpoint).toHaveBeenCalledTimes(1);
  expect(c.invoke.mock.calls[1]).toEqual(c.invoke.mock.calls[2]);
  expect(c.invoke.mock.calls[1]![2]).toMatchObject({
    path:"/workspace/README",data:"new",edit_version:version,create_parents:false,precondition:{mode:"if_match",etag},
  });
});

it("starts a clean project rather than executing a legacy checkpoint",()=>{
  const project=restoreProject({runtime:"native",projectId:"old",tasks:[{id:"old-task"}]},"root");
  expect(project).toMatchObject({runtime:"coding",projectId:"project-root",tasks:[],agents:[],documents:[]});
});

it("does not advertise Agent creation without a trusted provider binding",async()=>{
  const c=fixture();
  vi.mocked(c.conn.actors.capabilities).mockResolvedValue([{
    grant_id:"spawn",actor_id:"root",resource_pattern:"/actors",actions:["spawn"],policy:"allow",
    constraints:{path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,allowed_harnesses:["alternate"],
      max_timeout_ms:null,max_bytes:null,allowed_secrets:null,extra:null},
    revoked_at_ms:null,expires_at_ms:null,created_at_ms:1,
  }]);
  expect((await modelTools(c.conn)).map(t=>t.name)).not.toContain("create_agent");
  await expect(actionsByName.get("create_agent")!.run({name:"Worker",mode:"worker",prompt:"Read"},{
    ...c,conn:{...c.conn,contracts:{get:()=>null}} as unknown as HarnessConnection,
  })).rejects.toThrow("No trusted harness binding");
  expect(c.conn.actors.spawn).not.toHaveBeenCalled();
});

it("reports progress without stopping, and ends only on an explicit reply or question",async()=>{
  const c=fixture();
  await actionsByName.get("send_message")!.run({message:"Working.",end_turn:false},c);
  expect(c.project.endTurn).toBe(false);
  await actionsByName.get("send_message")!.run({message:"Done."},c);
  expect(c.project).toMatchObject({endTurn:true,phase:"idle",needsVisibleReply:false,summary:"Done."});
  c.project.endTurn=false;
  await actionsByName.get("ask_question")!.run({question:"Which scope?",options:["A","B"]},c);
  expect(c.project).toMatchObject({endTurn:true,waitingForAnswer:true,phase:"waiting_human"});
});

it("includes only current scoped user constraints in the actual Worker payload and pins retry bytes", async () => {
  const c=fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date,"now").mockReturnValue(now);
  try {
    c.project.agents.push({id:"worker",label:"Worker",harness:"test",mode:"worker",status:"PARKED",workspaceScope:"/workspace/src"});
    c.project.constraints={schemaVersion:1,entries:[
      {key:"freeze",scope:"project",revision:4,supersedes:2,expiresAt:now+60_000,text:"Read only."},
      {key:"draft",scope:"/workspace/docs",revision:5,expiresAt:now+60_000,text:"Preview unpublished docs."},
    ]};
    c.project.toolBatch={assistantId:"assistant",results:{}};
    const send=actionsByName.get("send_to_agent")!;
    await send.run({agent_id:"worker",message:"Inspect source."},c);
    const first=vi.mocked(c.conn.actors.send).mock.calls[0]![0];
    expect(JSON.stringify(first.payload)).toContain("Read only.");
    expect(JSON.stringify(first.payload)).not.toContain("unpublished docs");
    expect(c.checkpoint).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now+90_000);
    // A resumed attempt with the same effect key cannot change the request bytes.
    const restarted={...c,project:restoreProject(JSON.parse(JSON.stringify(c.project)),"coordinator-id")};
    await send.run({agent_id:"worker",message:"Inspect source."},restarted);
    expect(vi.mocked(c.conn.actors.send).mock.calls[1]![0]).toEqual(first);
    await send.run({agent_id:"worker",message:"Inspect source."},{...restarted,key:"new-call"});
    expect(JSON.stringify(vi.mocked(c.conn.actors.send).mock.calls[2]![0].payload)).not.toContain("Read only.");
  } finally { clock.mockRestore(); }
});

it("injects current constraints into initial delegation without changing grant selection", async () => {
  const c=fixture();
  const delegate=vi.fn(async (_slot: string, _args: unknown)=>({child_actor_id:"worker",harness_template:"coding"}));
  const conn={...c.conn,contracts:{get:()=>({kind:"harness"})},actors:{...c.conn.actors,delegate}} as unknown as HarnessConnection;
  const now=Date.now();
  c.project.constraints={schemaVersion:1,entries:[
    {key:"test",scope:"/workspace/src",revision:1,expiresAt:now+60_000,text:"Write a regression test first."},
    {key:"old",scope:"project",revision:2,expiresAt:now-1,text:"Old instructions."},
  ]};
  c.project.toolBatch={assistantId:"assistant",results:{}};
  await actionsByName.get("create_agent")!.run({name:"Worker",mode:"worker",prompt:"Inspect source."},{...c,conn});
  const [,options]=delegate.mock.calls[0]!;
  expect(options).toMatchObject({readOnlyWorkspace:true,mounts:[{virtual_path:"/workspace",from_parent_path:"/workspace",mode:"read_only"}]});
  expect(JSON.stringify(options)).toContain("Write a regression test first.");
  expect(JSON.stringify(options)).not.toContain("Old instructions.");
  expect(c.project.agents[0]?.workspaceScope).toBe("/workspace");
});

it("verifies only an owned worker and uses a read-only Kernel capability for artifacts",async()=>{
  const c=fixture();
  const entries=vi.fn(async()=>({entries:[{
    entry_id:"receipt",kind:"coding.subagent_result",
    data:{task_id:"job:exact",summary:"Report",status:"completed",artifacts:["report.md"]},
  }]}));
  c.conn.actors.entries=entries as unknown as HarnessConnection["actors"]["entries"];
  const verify=actionsByName.get("verify_worker_result")!;
  await expect(verify.run({agent_id:"unowned",job_id:"job:exact"},c)).rejects.toThrow();
  expect(entries).not.toHaveBeenCalled();
  expect(c.invoke).not.toHaveBeenCalled();
  c.project.agents.push({id:"worker",label:"Worker",harness:"coding",mode:"worker",status:"PARKED",lastJobId:"job:exact",workspaceScope:"/workspace/project"});
  c.invoke.mockResolvedValue({output:{exists:true,kind:"file"}});
  await expect(verify.run({agent_id:"worker",job_id:"job:exact"},c)).resolves.toMatchObject({
    state:"committed_result",artifact_checks:[{state:"present_now"}],
  });
  expect(entries).toHaveBeenCalledWith(expect.objectContaining({actor_id:"worker"}));
  expect(c.invoke).toHaveBeenCalledWith("/fs","stat",{path:"/workspace/project/report.md",compute_etag:false},
    expect.objectContaining({sideEffect:false,onTrap:"return_pending"}));
  expect(c.events).toEqual([]);
});

it("supports structured done_when/user_words briefs, default worker model, concurrency queueing, and non-overlapping supersede", async()=>{
  const c=fixture();
  const delegate=vi.fn(async (_slot:string,_args:unknown)=>({child_actor_id:`worker_${delegate.mock.calls.length}`,harness_template:"coding"}));
  const cancel=vi.fn(async ()=>({}));
  const listResources=vi.fn(async ()=>[{resource:"/models/flash",action:"complete",description:"",side_effect:false}]);
  const capabilities=vi.fn(async ()=>[{
    grant_id:"m",actor_id:"root",resource_pattern:"/models/flash",actions:["complete"],policy:"allow",
    constraints:{path_prefixes:null,allowed_hosts:null,allowed_methods:null,allowed_programs:null,allowed_harnesses:null,max_timeout_ms:null,max_bytes:null,allowed_secrets:null,extra:null},
    revoked_at_ms:null,expires_at_ms:null,created_at_ms:1,
  }]);
  const conn={...c.conn,listResources,contracts:{get:()=>({kind:"harness"})},actors:{...c.conn.actors,delegate,cancel,capabilities}} as unknown as HarnessConnection;
  c.project.defaultWorkerModelProfile="flash";
  c.project.maxConcurrentAgents=1;
  c.project.toolBatch={assistantId:"assistant",results:{}};
  const create=actionsByName.get("create_agent")!;
  const first=await create.run({
    name:"Worker A",mode:"worker",prompt:"Build module",
    goal:"Implement module A",done_when:["passes unit tests","no lint errors"],user_words:"Please keep API minimal",
  },{...c,conn}) as {actor_id:string;modelProfile:string};
  expect(first.modelProfile).toBe("flash");
  expect(JSON.stringify(delegate.mock.calls[0]![1])).toContain("Acceptance criteria (done_when):");
  expect(JSON.stringify(delegate.mock.calls[0]![1])).toContain("Please keep API minimal");

  // Second create hits concurrency cap=1 and enters pendingQueue
  const queued=await create.run({name:"Worker B",mode:"subagent",prompt:"Review"},{...c,conn,key:"k2"}) as {queued:boolean;queue_position:number};
  expect(queued).toMatchObject({queued:true,queue_position:1});
  expect(c.project.pendingQueue).toHaveLength(1);

  // Supersede closes Worker A cleanly before spawning replacement
  c.project.maxConcurrentAgents=5;
  await create.run({name:"Worker A2",mode:"worker",prompt:"Replacement",supersede_agent_id:first.actor_id},{...c,conn,key:"k3"});
  expect(cancel).toHaveBeenCalledWith({child_actor_id:first.actor_id,force:false});
  expect(c.project.agents.find(a=>a.id===first.actor_id)?.archived).toBe(true);
});

it("supports live steer without overwriting lastJobId, zero-paraphrase reviewer dispatch, and closure gating", async()=>{
  const c=fixture();
  const delegate=vi.fn(async ()=>({child_actor_id:"rev_1",harness_template:"coding"}));
  const list=vi.fn(async ()=>[{child_actor_id:"rev_1",status:"ACTIVE"}]);
  const entries=vi.fn(async()=>({entries:[{
    entry_id:"r1",kind:"coding.subagent_result",
    data:{task_id:"job:1",summary:"Implemented fix",status:"completed",changed_files:["src/a.ts"],verification:["vitest passed"],artifacts:[]},
  }]}));
  const conn={...c.conn,contracts:{get:(slot:string)=>slot==="reviewer"?{kind:"harness",authority:{read_only_workspace:true}}:null},
    actors:{...c.conn.actors,delegate,list,entries}} as unknown as HarnessConnection;
  c.project.agents.push({
    id:"w1",label:"Coder",harness:"coding",mode:"worker",status:"ACTIVE",lastJobId:"job:1",activeJobIds:["job:1"],workspaceScope:"/workspace",
    jobs:{"job:1":{jobId:"job:1",goal:"Fix parser",doneWhen:["Handle empty input"],userWords:"Fix empty crash",status:"reported",startedAtMs:1,updatedAtMs:2}},
  });
  c.project.toolBatch={assistantId:"assistant",results:{}};
  const steered=await actionsByName.get("send_to_agent")!.run({agent_id:"w1",message:"Also check EOF",mode:"steer"},{...c,conn,key:"steer1"});
  expect(steered).toMatchObject({mode:"steer",job_id:"job:1"});
  expect(vi.mocked(conn.actors.send)).toHaveBeenCalledWith(expect.objectContaining({priority:"steer",correlation_id:"job:1"}));
  expect(c.project.agents[0]?.lastJobId).toBe("job:1");

  const rev=await actionsByName.get("review_agent_result")!.run({agent_id:"w1",job_id:"job:1"},{...c,conn,key:"rev1"});
  expect(rev).toMatchObject({reviewer_actor_id:"rev_1"});
  expect(JSON.stringify(delegate.mock.calls[0]![1])).toContain("Handle empty input");
  expect(JSON.stringify(delegate.mock.calls[0]![1])).toContain("Fix empty crash");

  // Closure blocks while reviewer is still ACTIVE
  await expect(actionsByName.get("close_job")!.run({agent_id:"w1",job_id:"job:1",status:"accepted"},{...c,conn})).rejects.toThrow(/Wait for active review job/);
  list.mockResolvedValueOnce([{child_actor_id:"rev_1",status:"TERMINATED"}]);
  await expect(actionsByName.get("close_job")!.run({agent_id:"w1",job_id:"job:1",status:"accepted",note:"Verified"},{...c,conn})).resolves.toMatchObject({closed:true,outcome:"accepted"});
  expect(c.project.agents[0]?.jobs?.["job:1"]?.status).toBe("closed");
});

it("applies and cleans up an owned agent worktree and lists active constraints", async()=>{
  const c=fixture();
  const now=Date.now();
  c.project.constraints={schemaVersion:1,entries:[
    {key:"ci",scope:"project",revision:1,expiresAt:now+60_000,text:"Keep tests green"},
    {key:"old",scope:"project",revision:2,expiresAt:now-1,text:"Expired"},
  ]};
  expect(await actionsByName.get("list_constraints")!.run({},c)).toMatchObject({constraints:[{key:"ci",text:"Keep tests green"}]});

  c.project.agents.push({id:"wt1",label:"Editor",harness:"coding",mode:"subagent",status:"PARKED",worktree:"/workspace/.duya/worktrees/wt1"});
  c.invoke.mockImplementation(async (_res:string,_act:string,args:Record<string,unknown>)=>{
    const cmd=Array.isArray(args.args)?args.args:[];
    if(cmd[0]==="status" && args.cwd==="/workspace/.duya/worktrees/wt1") return {output:{exit_code:0,stdout:" M src/app.ts\n",stderr:""}};
    if(cmd[0]==="status" && args.cwd==="/workspace") return {output:{exit_code:0,stdout:"",stderr:""}};
    if(args.path==="/workspace/.duya/worktrees/wt1/src/app.ts" && _act==="stat") return {output:{exists:true,kind:"file"}};
    if(args.path==="/workspace/.duya/worktrees/wt1/src/app.ts" && _act==="read") return {output:{data:"updated\n",eof:true}};
    if(_act==="write") return {output:{bytes_written:8}};
    return {output:{exit_code:0,stdout:"",stderr:""}};
  });
  const applied=await actionsByName.get("apply_agent_worktree")!.run({agent_id:"wt1"},c);
  expect(applied).toEqual({applied_files:["src/app.ts"]});
  expect(c.project.agents[0]?.worktreeApplied).toBe(true);
  await actionsByName.get("cleanup_agent_worktree")!.run({agent_id:"wt1"},c);
  expect(c.project.agents[0]?.worktreeCleaned).toBe(true);
  expect(c.project.agents[0]?.worktree).toBeUndefined();
});


it("searches only successful visible question cards and keeps matches beyond the first 2,000 characters", async () => {
  const c = fixture();
  const input = { question: "Q".repeat(2050), options: ["First", "Workspace"] };
  await actionsByName.get("ask_question")!.run(input, c);
  expect(visibleHistoryEntries(c.events)).toEqual([expect.objectContaining({
    data: expect.objectContaining({ text: input.question + "\n1. First\n2. Workspace" }),
  })]);
  const rows = [
    { kind: "conversation.user_msg", senderKind: "actor", content: [{ type: "text", text: "Workspace worker" }] },
    { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "failed", name: "ask_question", input: { question: "Workspace draft" } },
      { type: "tool_use", id: "ok", name: "ask_question", input },
    ] },
    { kind: "conversation.tool_result", toolCallId: "failed", toolName: "ask_question", ok: false, output: null },
    { kind: "conversation.tool_result", toolCallId: "ok", toolName: "ask_question", ok: true, output: { waiting_for_user: true } },
  ];
  const history = activeProjectTranscript(rows.map(data => ({ actor_id: "a", kind: data.kind, data })) as
    Parameters<typeof activeProjectTranscript>[0], "a");
  const search = actionsByName.get("search_project_transcript")!;
  expect(await search.run({ query: "Workspace" }, { ...c, history })).toEqual([
    expect.objectContaining({ role: "assistant", text: expect.stringContaining("2. Workspace") }),
  ]);
  expect(await search.run({ query: "draft" }, { ...c, history })).toEqual([]);
});
