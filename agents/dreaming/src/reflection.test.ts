import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createReflectionSession, reflect, pickMaintenanceTopic } from "./reflection.mts";
import { createMemoryProvider } from "./provider.mts";
import { openMemoryHierarchy } from "./hierarchy.mts";
import { digest, logicalId } from "./model.mts";
import { MemoryStore } from "./store.mts";

const refs=[
  {session_id:"old",entry_id:"checkpoint",quote:"Restart test was reported pending after leaf run."},
  {session_id:"new",entry_id:"checkpoint",quote:"Actual SIGKILL followed checkpoint one; only windows two and three reran."},
];
const scenario={format:"duya.dreaming.synthetic/v1",project_id:"test",sessions:refs.map(r=>({
  session_id:r.session_id,segments:[{segment_id:"s",complete:true,turns:[{turn_id:"t",complete:true,entries:[{entry_id:r.entry_id,text:r.quote}]}]}]}))};
const claim=(evidence=refs,extra={})=>({kind:"wiki",key:"wiki.checkpoints",value:"The restart probe moved from pending to independently confirmed.",category:"convention",evidence,...extra});
const read=(i:number)=>({action:"read",session_id:refs[i]!.session_id,entry_id:refs[i]!.entry_id});
const fin=(...claims:unknown[])=>({action:"finish",claims});
async function setup<T>(f:(s:MemoryStore)=>Promise<T>|T) {
  const dir=mkdtempSync(join(tmpdir(),"reflection-test-"));const s=new MemoryStore(join(dir,"db"),"test");
  try{return await f(s);}finally{s.close();rmSync(dir,{recursive:true,force:true});}
}
const script=(...steps:unknown[])=>async()=>{if(!steps.length)throw new Error("Test script exhausted");return steps.shift();};
describe("evidence-based dreaming",()=>{
  it("autonomously reads unannotated evidence, synthesizes across sessions, and hides drafts and revoked Wiki pages",()=>setup(async s=>{
    const r=await reflect(s,scenario,script({action:"search",query:"checkpoint"},read(0),read(1),fin(claim())));
    expect(s.show().entries).toEqual([]);
    s.publish(r);
    const reader=openMemoryHierarchy(s,"test");
    expect(reader.page("checkpoints")?.synthesis[0]?.value).toMatch(/independently confirmed/);
    expect(reader.page("checkpoints")?.synthesis[0]?.evidence_refs).toHaveLength(2);
    s.revokeSource(refs[0]);
    expect(reader.page("checkpoints")).toBeNull();
  }));
  it("rejects uninspected and invented quotes, single-source synthesis and invalid requests without partial commits",()=>setup(async s=>{
    await expect(reflect(s,scenario,script(read(0),fin(claim())))).rejects.toThrow(/non-verbatim|unavailable/);
    await expect(reflect(s,scenario,script(read(0),fin(claim([refs[0]!]))))).rejects.toThrow(/multiple sessions/);
    await expect(reflect(s,scenario,script(read(0),fin(claim([{...refs[0]!,quote:"This was never in the log."}]))))).rejects.toThrow(/non-verbatim/);
    await expect(reflect(s,scenario,script({action:"shell"}))).rejects.toThrow(/Unknown reflection action/);
    expect(s.show().head_version).toBe(0);
  }));
  it("blocks timestamp overwrite; cross-key conflicts surface, and an exact, inspected correction targets the old ID",()=>setup(async s=>{
    const prior=claim([refs[0]!],{kind:"note",key:"build.restart",value:"Restart validation is pending."});
    s.publish(await reflect(s,scenario,script(read(0),fin(prior))));
    const prev=s.show().entries[0]!;
    const target={target_key:prev.key,target_digest:digest(prev)};
    const c=claim([refs[1]!],{kind:"conflict",key:"testing.complete",value:"Restart validation completed.",checks:target});
    const review=await reflect(s,scenario,script({action:"notes",query:"build"},read(1),fin(c)));
    expect(review.changes[0]?.type).toBe("conflict_needs_review");
    expect(s.publish(review).published).toBe(false);
    const correct={...c,kind:"correct"};
    await expect(reflect(s,scenario,script({action:"notes",query:"build"},read(0),fin({...correct,evidence:[refs[0]!]}))))
      .rejects.toThrow(/independently observed/);
    const accepted=await reflect(s,scenario,script({action:"notes",query:"build"},read(1),fin(correct)));
    s.publish(accepted);
    expect(s.show().entries.map(e=>[e.entry_id,e.value])).toEqual([[logicalId("build.restart"),"Restart validation completed."]]);
  }));
  it("refuses changed policy during model work and preserves user rules despite an explicit correction",()=>setup(async s=>{
    s.setRule("build.restart","Explicit rule.");
    const prev=s.show().entries[0]!;
    const correction=claim([refs[1]!],{kind:"correct",key:"build.restart",checks:{target_key:"build.restart",target_digest:digest(prev)}});
    const r=await reflect(s,scenario,script({action:"notes",query:"build"},read(1),fin(correction)));
    expect(r.changes[0]?.type).toBe("conflict_needs_review");s.publish(r);
    let n=0;
    await expect(reflect(s,scenario,async()=>{if(n++===0)return read(0); s.revokeSource(refs[0]);return fin();})).rejects.toThrow(/base changed/);
    expect(s.show().entries[0]?.value).toBe("Explicit rule.");
  }));
  it.each(["source","entry"])("stops returning cached reflection evidence after %s revocation", (kind)=>setup(s=>{
    s.setRule("build.restart","Explicit rule.");
    const session=createReflectionSession(s,scenario);
    const invoke=createMemoryProvider(new Map([["worker",{store:s,reflectionStep:session.step}]]));
    expect(invoke("worker","reflect_read",{action:"check"})).toEqual({current:true});
    expect(invoke("worker","reflect_read",read(0))).toMatchObject({text:refs[0]!.quote});
    expect(invoke("worker","reflect_read",{action:"notes",query:"build"})).toHaveLength(1);
    if(kind==="source") s.revokeSource(refs[0]);
    else s.revokeEntry(s.show().entries[0]!.entry_id);
    expect(invoke("worker","reflect_read",{action:"check"})).toEqual({current:false});
    for(const action of [{action:"search",query:"restart"},read(0),{action:"notes",query:"build"}])
      expect(()=>invoke("worker","reflect_read",action)).toThrow(/base changed/);
    expect(()=>invoke("worker","reflect_stage",fin())).toThrow(/base changed/);
    expect(() => session.result()).toThrow(/base changed/);
  }));
  it("stages a cited correction to an existing Wiki page without dropping its synthesis",()=>setup(async s=>{
    s.publish(await reflect(s,scenario,script(read(0),read(1),fin(claim()))));
    const prior=s.show().entries[0]!;
    const fresh={session_id:"fresh",entry_id:"report",quote:"A subsequent restart did not restore the deployment state."};
    const extra={...scenario,sessions:[{session_id:fresh.session_id,segments:[{
      segment_id:"s",complete:true,turns:[{turn_id:"t",complete:true,entries:[{entry_id:fresh.entry_id,text:fresh.quote}]}],
    }]}]};
    const correction={...claim([fresh]),kind:"correct",value:"The checkpoint probe passed but deployment recovery remains unverified.",
      checks:{target_key:prior.key,target_digest:digest(prior)}};
    const candidate=await reflect(s,extra,script({action:"notes",query:"wiki.checkpoints"}, {action:"read",...fresh},fin(correction)));
    expect(candidate.changes[0]).toMatchObject({type:"supersede",previous:{entry_id:prior.entry_id}});
    expect(s.show().entries[0]?.value).toBe(prior.value);
    s.publish(candidate);
    expect(openMemoryHierarchy(s,"test").page("checkpoints")?.synthesis[0]?.value).toContain("remains unverified");
  }));
  it("flags a possible duplicate for review but does not erase or update either entry",()=>setup(async s=>{
    const old={kind:"note",key:"restart.one",category:"convention",value:"Restart was reported pending.",evidence:[refs[0]!],related_keys:[]};
    const other={...old,key:"restart.two",value:"Pending was the reported restart status."};
    s.publish(await reflect(s,scenario,script(read(0),fin(old,other))));
    const entries=s.show().entries;
    const target=entries.find(e=>e.key===old.key)!;
    const duplicate={...old,kind:"duplicate",related_keys:[other.key],checks:{target_key:target.key,target_digest:digest(target)}};
    await expect(reflect(s,scenario,script(read(0),{action:"notes",query:old.key},fin(duplicate))))
      .rejects.toThrow(/Related note not inspected/);
    const candidate=await reflect(s,scenario,script(read(0),{action:"notes",query:old.key},{action:"notes",query:other.key},fin(duplicate)));
    expect(candidate.changes).toMatchObject([{type:"conflict_needs_review",reason:"possible_duplicate"}]);
    expect(s.publish(candidate).published).toBe(false);
    expect(s.show().entries).toEqual(entries);
    const repeat=await reflect(s,scenario,script(read(0),{action:"notes",query:old.key},fin({...old,key:"restart.three"})));
    expect(repeat.changes).toEqual([]);
  }));
  it("limits the recurring audit to one existing topic and five notes, never a user rule",()=>setup(async s=>{
    const old={kind:"note",key:"restart.one",category:"convention",value:"Restart was reported pending.",evidence:[refs[0]!],related_keys:[]};
    s.setRule("restart.manual","The operator's explicit rule.");
    s.publish(await reflect(s,scenario,script(read(0),read(1),fin(claim(),
      ...Array.from({length:8},(_,i)=>({...old,key:"checkpoints.note"+i,value:"Reported state "+i}))))));
    const entries=s.show().entries;
    const group=pickMaintenanceTopic(entries,"fixed");
    expect(group).toEqual(pickMaintenanceTopic([...entries].reverse(),"fixed"));
    expect(group?.topic).toBe("checkpoints");
    expect(group?.note_keys).toHaveLength(5);
    expect(group?.note_keys[0]).toBe("wiki.checkpoints");
    expect(group?.note_keys).not.toContain("restart.manual");
  }));
  it("foreground Memory Provider enforces actor scope and stages claims without publishing",()=>setup(s=>{
    const invoke=createMemoryProvider(new Map([["a",{store:s,readEvidence:()=>scenario,allowProposal:true}],["readonly",{store:s}]]));
    const proposal={...refs[0],key:"build.restart",category:"status",value:"Restart was pending."};
    expect(()=>invoke("wrong","wiki",{query:"build"})).toThrow(/authorized/);
    expect(()=>invoke("a","trace",{project_id:"other",query:"restart"})).toThrow(/host-bound/);
    const query="restart "+ "goal scope verification context after state ".repeat(4);
    expect(Buffer.byteLength(query)).toBeGreaterThan(160);
    expect(invoke("a","trace",{query})).toEqual(expect.arrayContaining([
      expect.objectContaining({session_id:"old",entry_id:"checkpoint"}),
    ]));
    expect(()=>invoke("a","trace",{query:"测".repeat(172)})).toThrow(/trace query/);
    expect(()=>invoke("readonly","propose",proposal)).toThrow(/denied/);
    const staged=invoke("a","propose",proposal) as {candidate_id:string};
    expect(s.show().entries).toHaveLength(0);
    s.publish(s.review(staged.candidate_id));
    expect((invoke("readonly","note",{entry_id:logicalId("build.restart")}) as {note:{value:string}}).note.value).toMatch(/pending/);
    s.revokeSource(refs[0]);
    expect(invoke("readonly","note",{entry_id:logicalId("build.restart")})).toBeNull();
  }));
});
