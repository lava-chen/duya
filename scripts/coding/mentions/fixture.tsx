import "@duya/ui/styles.css";
import React,{useLayoutEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {EMPTY_MENTION_DRAFT,type MentionDraft,type MentionSource} from "@duya/plugin/session";
import {CodingComposer} from "../../../agents/coding/src/ui/views/workbench/coding-composer";

import { createInitialProjection } from "../../../agents/coding/src/presentation/projection";
import { activateUi, UiShellHost } from "../../../agents/coding/src/ui/workbench/runtime/activation";

const activeUi=activateUi({});

declare global {
  interface Window {fixture:{actorId:string}; deliver(draft:MentionDraft):Promise<void>; runCommand(name:string):Promise<void>}
}
const sources: MentionSource[]=[{id:"workspace",async search(query){
  return [{label:"rain.md",detail:"docs/rain.md",source:"File",target:{kind:"file",id:"/workspace/docs/rain.md",scope:window.fixture.actorId}},
    {label:"review",detail:".duya/skills/review/SKILL.md",source:"Skill",target:{kind:"skill",id:"/workspace/.duya/skills/review/SKILL.md",scope:window.fixture.actorId}},
    {label:"github",source:"MCP",target:{kind:"mcp_server",id:"github"}}].filter(x=>x.label.startsWith(query));
}}];
function Fixture(){
  const [draft,set]=useState<MentionDraft>(EMPTY_MENTION_DRAFT);
  const params=new URLSearchParams(location.search);
  const expanded=params.has("expanded"),theme=params.get("theme")==="dark"?"dark":"light";
  useLayoutEffect(()=>{document.documentElement.dataset.theme=theme;},[theme]);
  if (params.has("subagent")) {
    const parent=createInitialProjection("parent-fixture","duya.coding/v1","PARKED");
    const child=createInitialProjection("child-fixture","duya.coding/v1","PARKED");
    const report={task_id:"review",child_actor_id:"child-fixture",role:"reviewer",mode:"reusable",
      name:"Composer reviewer",taskBrief:"Check the MCP picker",status:"completed",summary:"The picker reuses shared menu styles.",
      changed_files:[],verification:["Checked picker events"],artifacts:[],open_questions:["Review keyboard navigation too?"]};
    const entry = (actorId:string, kind:string, data:object, seq:number) => ({
      actor_id:actorId,entry_id:`${actorId}-${seq}`,entry_seq:seq,parent_id:null,created_at_ms:seq,kind,data,
    });
    parent.entries = [entry(parent.actorId,"coding.subagent_report",report,1)];
    parent.actorTree = {nodes:{
      "parent-fixture":{children:["child-fixture"]},
      "child-fixture":{children:[],actor:{status:"PARKED",metadata:{role:"reviewer",mode:"reusable",
        task_id:"review",title:report.name,task_brief:report.taskBrief}}},
    }};
    child.entries = [
      entry(child.actorId,"conversation.assistant_turn",{content:[{type:"text",text:JSON.stringify(report)}]},1),
      entry(child.actorId,"coding.subagent_result",report,2),
    ];
    return <div style={{display:"flex",height:"100dvh"}}><UiShellHost activated={activeUi} projection={parent}
      theme={theme} onSend={async()=>{}} readSession={async()=>({actorId:child.actorId,store:{
        getSnapshot:()=>child,subscribe:()=>()=>{},
      },close:async()=>{}})}/></div>;
  }
  if (params.has("scroll")) {
    const projection=createInitialProjection("scroll-fixture","duya.coding/v1","PARKED");
    projection.entries=Array.from({length:40},(_,i)=>({
      actor_id:"scroll-fixture",entry_id:`scroll-${i}`,entry_seq:i+1,
      parent_id:i===0?null:`scroll-${i-1}`,created_at_ms:i,
      kind:"conversation.user_msg",
      data:{kind:"conversation.user_msg",content:[{type:"text",text:`Message ${i+1}: Scroll the conversation without moving the composer.`}]},
    }));
    return <div style={{display:"flex",height:"100dvh"}}><UiShellHost activated={activeUi}
      projection={projection} theme={theme} onSend={async()=>{}}/></div>;
  }
  if (params.has("newChat")) return <div style={{display:"flex",height:"100dvh"}}><UiShellHost activated={activeUi} projection={null} theme={theme}
    sessions={[
      {actorId:"actor_read",title:"Read session",protocol:"duya.coding/v1",status:"PARKED",traits:[],workspace:null,
        environmentKind:"local",cpSeq:1,parentActorId:null,forkedFromActorId:null,createdAtMs:0,updatedAtMs:0},
      {actorId:"actor_unread",title:"Unread session",protocol:"duya.coding/v1",status:"PARKED",traits:[],workspace:null,
        environmentKind:"local",cpSeq:1,parentActorId:null,forkedFromActorId:null,createdAtMs:1,updatedAtMs:1},
    ]}
    newChat={{pending:false,selectors:null,submit:async()=>true}}/></div>;
  return <main data-duya-workbench="" data-theme={theme} style={{paddingTop:expanded?36:360,width:"min(760px, 100% - 16px)",marginInline:"auto",fontFamily:"var(--duya-font-sans)"}}><CodingComposer
    expanded={expanded} placeholder="Describe what to build. / for commands, @ for context."
    contextMenu={{theme,attach:()=>void window.runCommand("attach"),mcp:{services:[
      {id:"github",mounted:true,enabled:true,toolNames:["echo"]},
      {id:"notion",mounted:false,enabled:true,toolNames:[]},
      {id:"retired",mounted:false,enabled:false,toolNames:[]},
    ],manage:()=>void window.runCommand("manage")}}}
    label="Composer" submitLabel="Send" value={draft.text} onChange={text=>set({text,mentions:[]})} onSubmit={()=>{}}
    structured={{draft,onChange:set,onSubmit:next=>{void window.deliver(next);set(EMPTY_MENTION_DRAFT);},sources,
      commands:[{name:"plugin:review",description:"Review",source:"Fixture plugin"}],
      selectCommand:name=>{void window.runCommand(name);},zh:false}}/></main>;
}
createRoot(document.getElementById("root")!).render(<Fixture/>);
