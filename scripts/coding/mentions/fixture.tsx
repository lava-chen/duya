import "@duya/ui/styles.css";
import React,{useLayoutEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {EMPTY_MENTION_DRAFT,type MentionDraft,type MentionSource} from "@duya/plugin/session";
import {CodingComposer} from "../../../agents/coding/src/ui/views/workbench/coding-composer";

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
