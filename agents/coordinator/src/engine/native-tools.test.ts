import { expect, it, vi } from "vitest";
import type { HarnessConnection } from "@duya-ai/harness-sdk";
import { actionsByName, modelTools } from "./native-tools.js";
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
