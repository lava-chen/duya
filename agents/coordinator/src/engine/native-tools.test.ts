import { expect, it, vi } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import type { ModelMessage } from "@duya/ai/schema";
import { actionsByName, modelTools } from "./native-tools.js";
import { contextWindow, restoreProject, textMessage } from "./project-store.js";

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
  c.project.active={seq:2,step:1,calls:[],index:0,outputs:[]};
  c.invoke.mockResolvedValueOnce({output:{data:"hello\n",etag:"e",eof:true}})
    .mockResolvedValue({output:{bytes_written:2}});
  const args={path:"README",old:"hello\n",replacement:"hi",etag:"e"};
  const edit=actionsByName.get("edit_file")!;
  await edit.run(args,c);
  await edit.run(args,c);
  expect(c.checkpoint).toHaveBeenCalledTimes(1);
  expect(c.invoke.mock.calls[1]).toEqual(c.invoke.mock.calls[2]);
  expect(c.invoke.mock.calls[1]![2]).toMatchObject({path:"/workspace/README",data:"hi",precondition:{mode:"if_match",etag:"e"}});
  expect(c.invoke.mock.calls[1]![3]).toMatchObject({sideEffect:true,idempotencyKey:c.key});
});

it("does not truncate the tool result independently of its call",()=>{
  const batch: ModelMessage[] = [
    textMessage("latest"),
    {role:"assistant",content:[{type:"tool_use",id:"use",name:"read_file",input:{path:"/workspace/file"}}]},
    {role:"user",content:[{type:"tool_result",toolUseId:"use",ok:true,content:"hello"}]},
  ];
  expect(contextWindow([textMessage("obsolete".repeat(300)),...batch],100)).toEqual(batch);
});

it("migrates legacy state into tracking records without resuming its scheduler",()=>{
  const legacy={protocol:"duya.coordinator/v1",project_id:"old",goal:"Legacy",phase:"active",wave:4,
    projection_version:4,active_wait:{correlation_id:"wait:old:w4"},memory_notes:["note"],decision_notes:["decision"],
    tasks:{spec:{id:"spec",title:"Spec",status:"running",worker_template:"duya-coding",child_actor_id:"worker",
      worktree_path:"/workspace/.duya/worktrees/spec",depends_on:[]}}};
  const state=restoreProject(legacy,"root");
  expect(state.legacy).toBe(legacy);
  expect(state.active).toBeNull();
  expect(state.tasks[0]).toMatchObject({id:"spec",status:"blocked",agentIds:["worker"]});
  expect(state.agents[0]).toMatchObject({id:"worker",worktree:"/workspace/.duya/worktrees/spec"});
  expect(state.documents).toEqual([{path:"legacy/notes.md",content:"note"},{path:"legacy/decisions.md",content:"decision"}]);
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
