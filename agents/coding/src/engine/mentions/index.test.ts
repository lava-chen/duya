import {expect,it,vi} from "vitest";
import {insertMention} from "@duya/plugin/session";
import type {CapabilityGrant, StateEntryRecord} from "@duya-ai/protocol";
import type {CodingRuntime} from "../loop/actor.js";
import {admitMentions,appendMentionContext,codingMentionResolvers} from "./index.js";

function fixture() {
  let grants = [
    {resource_pattern:"/fs",actions:["read","stat"],policy:"allow",constraints:{},revoked_at_ms:null,expires_at_ms:null},
    {resource_pattern:"/ext/mcp/github/*",actions:["call"],policy:"ask",constraints:{},revoked_at_ms:null,expires_at_ms:null},
  ] as CapabilityGrant[];
  const invoke=vi.fn(),stat=vi.fn(async()=>({kind:"file"})),read=vi.fn(async()=>({data:"Skill instructions",eof:true}));
  const rt={actorId:"actor_A",state:{activeTurnId:"turn"},mounts:[{virtual_path:"/workspace",mode:"read_only"}],
    fs:{stat,read},resources:{list:async()=>[{resource:"/ext/mcp/github/tools/echo",action:"call",args_schema:{type:"object"}}]},
    kernel:{invoke,actors:{capabilities:async()=>grants}}} as unknown as CodingRuntime;
  return {rt,stat,read,invoke,revoke:()=>{grants=[];}};
}
const make=(kind:string,id:string,scope?:string)=>insertMention({text:"@",mentions:[]},0,1,{label:"example",target:{kind,id,...(scope?{scope}:{})}});
const content=(text:string)=>[{type:"text" as const,text}];

it("uses stable IDs and never resolves or invokes ordinary text",async()=>{
  const {rt,stat,invoke}=fixture();
  expect(await admitMentions({},content("@same"),rt,codingMentionResolvers([],true))).toEqual([]);
  expect(stat).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
});

it("rejects another session or path traversal without probing the filesystem",async()=>{
  const {rt,stat}=fixture();
  for (const draft of [make("file","/workspace/readme","actor_B"),make("file","/workspace/../secret","actor_A")]) {
    await expect(admitMentions(draft,content(draft.text),rt,codingMentionResolvers([],true))).rejects.toThrow("not authorized");
  }
  expect(stat).not.toHaveBeenCalled();
});

it("revalidates MCP on every model call without expanding tools or issuing a syscall",async()=>{
  const {rt,invoke,revoke}=fixture();
  const draft=make("mcp_server","github");
  const resolvers=codingMentionResolvers([],true);
  const mentions=await admitMentions(draft,content(draft.text),rt,resolvers);
  const entry={kind:"conversation.user_msg",data:{turnId:"turn",content:content(draft.text),mentions}} as unknown as StateEntryRecord;
  const request={system:"steady",messages:[],tools:[]};
  const allowed=await appendMentionContext(request,rt,resolvers,[entry]);
  expect(allowed.system).toBe(request.system);
  expect(allowed.tools).toBe(request.tools);
  expect(JSON.stringify(allowed.messages)).toContain("tool_search");
  revoke();
  const refused=await appendMentionContext(request,rt,resolvers,[entry]);
  expect(JSON.stringify(refused.messages)).toContain("no longer available");
  expect(JSON.stringify(refused.messages)).not.toContain("tool_search");
  expect(invoke).not.toHaveBeenCalled();
});

it("loads a selected known skill, with current read permission and no new grant",async()=>{
  const {rt,read,revoke}=fixture();
  const path="/workspace/.duya/skills/review/SKILL.md";
  const draft=make("skill",path,"actor_A");
  const resolvers=codingMentionResolvers([{path,name:"review",description:"",content:"stale cached text"}],false);
  const mentions=await admitMentions(draft,content(draft.text),rt,resolvers);
  const entry={kind:"conversation.user_msg",data:{turnId:"turn",content:content(draft.text),mentions}} as unknown as StateEntryRecord;
  const allowed=await appendMentionContext({messages:[]},rt,resolvers,[entry]);
  expect(JSON.stringify(allowed.messages)).toContain("Skill instructions");
  revoke();
  await expect(admitMentions(draft,content(draft.text),rt,resolvers)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
});
