import React,{useEffect,useState,useRef} from "react";
import type {JournalEvent} from "@duya-ai/protocol";
import type {WindowsScopedHarnessPort,WindowsScopedSnapshot} from "../shared/ipc-contract";
import "./windows-scoped-workbench.css";

const empty:WindowsScopedSnapshot={harnesses:[],models:[],actors:[]};
function errorText(error:unknown){return error instanceof Error?error.message:String(error);}
export function WindowsScopedWorkbench({port}:{port:WindowsScopedHarnessPort}){
  const [snapshot,setSnapshot]=useState(empty),[selected,setSelected]=useState(""),[actorId,setActorId]=useState(""),[model,setModel]=useState("");
  const [events,setEvents]=useState<JournalEvent[]>([]),[text,setText]=useState(""),[busy,setBusy]=useState(true),[error,setError]=useState("");
  const [configure,setConfigure]=useState(false),[protocol,setProtocol]=useState<"openai"|"anthropic">("openai"),[baseUrl,setBaseUrl]=useState(""),[upstream,setUpstream]=useState(""),[key,setKey]=useState("");
  const currentActor=useRef("");
  const pendingRefresh=useRef<Promise<void>|null>(null);
  const refreshAgain=useRef(false);
  const [ready,setReady]=useState<Set<string>>(()=>new Set());
  const actor=snapshot.actors.find(item=>item.actor_id===actorId);
  const artifact=snapshot.harnesses.find(item=>item.preview.id===selected);
  async function refresh(){
    if(pendingRefresh.current){refreshAgain.current=true;return pendingRefresh.current;}
    const pending=(async()=>{do{refreshAgain.current=false;const data=await port.snapshot();setSnapshot(data);setSelected(old=>data.harnesses.some(item=>item.preview.id===old)?old:data.harnesses.find(item=>item.enabled)?.preview.id??"");}while(refreshAgain.current);})();
    pendingRefresh.current=pending;try{await pending;}finally{if(pendingRefresh.current===pending)pendingRefresh.current=null;}
  }
  async function run(task:()=>Promise<unknown>){setBusy(true);setError("");try{await task();await refresh();}catch(err){setError(errorText(err));}finally{setBusy(false);}}
  async function openActor(id:string){currentActor.current=id;setActorId(id);setEvents([]);await port.watch(id);}
  useEffect(()=>{
    let live=true;
    const detach=port.onJournal((id,event)=>{if(live&&id===currentActor.current){setEvents(prior=>prior.some(item=>item.seq===event.seq)?prior.slice(-500):[...prior,event].slice(-500));if(event.event_type.startsWith("ACTOR_")||event.event_type.includes("CHECKPOINT"))void refresh().catch(()=>{});}});
    void run(async()=>{});
    return()=>{live=false;detach();};
  },[port]);
  return <div className="win-scope" data-duya-shell data-active-plugin="windows-scoped-harness">
    <header className="win-scope-top"><div><p className="win-scope-kicker">DUYA / WINDOWS</p><h1>Harness Workbench</h1></div><span className="win-scope-badge">LPAC · registryRead</span></header>
    <p className="win-scope-note">This Windows profile supports approved single-bundle Harnesses and explicitly approved direct models. Coding tools, workspace files, shell, MCP, workers, direct network and App plug-ins are not available.</p>
    {error&&<div role="alert" className="win-scope-error">{error}</div>}
    <div className="win-scope-columns">
      <aside className="win-scope-panel"><h2>Installed Harnesses</h2>
        <button disabled={busy} data-testid="win-install" onClick={()=>void run(async()=>{const receipt=await port.install();if(receipt)setSelected(receipt.id);})}>Install local Harness</button>
        {snapshot.harnesses.length===0&&<p className="win-scope-muted">Choose a built artifact containing a manifest and one bundled .mjs file.</p>}
        {snapshot.harnesses.map(item=><div key={item.preview.id} className={`win-scope-card ${selected===item.preview.id?"selected":""}`}><button className="win-scope-item" data-testid={`win-artifact-${item.preview.id}`} onClick={()=>{setSelected(item.preview.id);setModel("");}}><b>{item.preview.name}</b><span>{item.preview.version} · {item.enabled?"Enabled":"Disabled"}</span></button><small>{item.preview.protocol}</small>{item.enabled&&<button disabled={busy} onClick={()=>void run(async()=>{await port.disable(item.preview.id);})}>Disable</button>}</div>)}
        <h2>Direct model</h2>
        {snapshot.models.map(item=><p key={item.resource}><b>{item.model}</b><br/><small>{item.protocol} · {item.resource}</small></p>)}
        {snapshot.models.length===0&&<><p className="win-scope-muted">Optional. Configure one explicit API endpoint; no API key is put in a Harness.</p><button disabled={busy} onClick={()=>setConfigure(v=>!v)}>Configure model</button></>}
        {configure&&<form onSubmit={event=>{event.preventDefault();void run(async()=>{try{if(await port.configureModel({protocol,baseUrl,model:upstream,apiKey:key})){setConfigure(false);setKey("");}}finally{setKey("");}});}}>
          <label>Protocol<select value={protocol} onChange={e=>setProtocol(e.target.value as "openai"|"anthropic")}><option value="openai">OpenAI-compatible</option><option value="anthropic">Anthropic</option></select></label>
          <label>Base URL<input required value={baseUrl} onChange={e=>setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1"/></label>
          <label>Model ID<input required value={upstream} onChange={e=>setUpstream(e.target.value)}/></label>
          <label>API key<input type="password" value={key} onChange={e=>setKey(e.target.value)} autoComplete="off"/></label><button disabled={busy} type="submit">Save model</button>
        </form>}
      </aside>
      <aside className="win-scope-panel"><h2>Sessions</h2>
        {artifact?.preview.requestsDefaultModel&&<label>Session model<select value={model} onChange={e=>setModel(e.target.value)}><option value="">No model grant</option>{snapshot.models.map(item=><option key={item.resource} value={item.resource}>{item.model}</option>)}</select></label>}
        <button disabled={busy||!artifact?.enabled} data-testid="win-create" onClick={()=>void run(async()=>{const result=await port.create(selected,model||null);if(result){setReady(old=>new Set(old).add(result.actor_id));await openActor(result.actor_id);}})}>New session</button>
        {snapshot.actors.map(item=><button key={item.actor_id} className={`win-scope-session ${item.actor_id===actorId?"selected":""}`} data-testid="win-session" onClick={()=>void run(()=>openActor(item.actor_id))}><b>{item.harness_spec.type==="template"?item.harness_spec.name:"Harness"}</b><span>{item.status} · checkpoint {item.latest_cp_seq}</span></button>)}
        <button disabled={busy} onClick={()=>void run(refresh)}>Refresh</button>
      </aside>
      <main className="win-scope-panel win-scope-journal"><h2>Session journal</h2>
        {actor&&<p data-testid="win-actor-status">{actor.status} · checkpoint {actor.latest_cp_seq}</p>}
        {actor&&!ready.has(actor.actor_id)&&(actor.status==="PARKED"||actor.status==="CREATED")&&<button data-testid="win-resume" disabled={busy} onClick={()=>void run(async()=>{if(await port.resume(actor.actor_id))setReady(old=>new Set(old).add(actor.actor_id));})}>Resume after reconnect</button>}
        <div className="win-scope-entries" data-testid="win-journal">{events.map(event=><article key={event.seq}><span>{event.seq} · {event.event_type}</span><pre>{JSON.stringify(event.payload,null,2)}</pre></article>)}</div>
        <form className="win-scope-composer" onSubmit={event=>{event.preventDefault();if(!actorId||!text.trim())return;void run(async()=>{await port.send(actorId,text);setText("");});}}><textarea data-testid="win-message" value={text} onChange={e=>setText(e.target.value)} placeholder="Send a message to the selected Harness" disabled={!actorId||busy||!ready.has(actorId)} required/><button disabled={busy||!actorId||!ready.has(actorId)||!text.trim()||actor?.status==="TERMINATED"||actor?.status==="FAILED"} data-testid="win-send" type="submit">Send</button></form>
      </main>
    </div>
  </div>;
}
