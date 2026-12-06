import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { logicalId } from "./model.mts";
import { MemoryStore } from "./store.mts";
import { openMemoryHierarchy, promotionFingerprint } from "./hierarchy.mts";
import { searchTrace } from "./trace-search.mts";
import { consolidate } from "./consolidate.mts";

function fixtures(session_id:string, rows:[string,string,string,string][]) {
  return {format:"duya.dreaming.synthetic/v1",project_id:"duya",sessions:[{session_id,segments:[{segment_id:"done",
    complete:true,turns:[{turn_id:"turn",complete:true,entries:rows.map(([entry_id,key,category,value])=>{
      return {entry_id,text:value,observation:{key,category,value,observed_at:session_id==="older"?"2026-12-01T00:00:00Z":"2026-12-05T00:00:00Z"}};
    })}]}]}]};
}
const old=fixtures("older",[["state","tests.checkpoint","status","Still pending"],["rule","isolation.launch","convention","Fail closed on launch"],["noted","tests.ready","pitfall","Wait for readiness"]]);
const later=fixtures("newer",[["state","tests.checkpoint","status","Verified: resumed windows 2 and 3"],["proof","tests.proof","pitfall","Record observed journal sequence"]]);

async function withStore<T>(fn:(s:MemoryStore)=>Promise<T>|T) {
  const path=mkdtempSync(join(tmpdir(),"dream-hierarchy-"));
  const db=new MemoryStore(join(path,"memory.sqlite"),"duya");
  try {return await fn(db);} finally {db.close();rmSync(path,{force:true,recursive:true});}
}
describe("dream hierarchy",()=>{
  it("does not expose drafts; pins historical versions but prunes revocations in notes, links and injection",()=>withStore(db=>{
    const first=db.prepare(old);
    expect(openMemoryHierarchy(db,"duya").wiki("").pages).toEqual([]);
    db.publish(first);
    const fixed=logicalId("isolation.launch");
    const stable=db.show().entries.find(e=>e.entry_id===fixed)!;
    const promotion={entry_id:fixed,fingerprint:promotionFingerprint(stable)};
    const pinned=openMemoryHierarchy(db,"duya");
    expect(pinned.page("isolation")?.links).toEqual([{topic:"tests",shared_sessions:1}]);
    expect(pinned.start([promotion,{...promotion}]).entry_ids).toEqual([fixed]);
    expect(pinned.start([promotion],{bytes:1}).entry_ids).toEqual([]);
    db.publish(db.prepare(later));
    const live=openMemoryHierarchy(db,"duya");
    expect(live.wiki("resumed").pages[0]?.topic).toBe("tests");
    expect(live.get(logicalId("tests.checkpoint"))?.note.value).toContain("Verified");
    expect(pinned.get(logicalId("tests.checkpoint"))?.note.value).toBe("Still pending");
    // Entire originating task window contributes lineage, not just the directly cited entry.
    expect(searchTrace(db,old,"launch").map(x=>x.entry_id)).toEqual(["rule"]);
    db.revokeSource({session_id:"older",entry_id:"rule"});
    expect(searchTrace(db,old,"launch")).toEqual([]);
    expect(searchTrace(db,old,"pending").map(x=>x.entry_id)).toEqual(["state"]);
    expect(pinned.get(fixed)).toBeNull();
    expect(pinned.wiki("").pages).toEqual([]);
    expect(live.page("tests")?.links).toEqual([]);
    expect(live.start([promotion]).context).toBe("");
    expect(()=>openMemoryHierarchy(db,"other")).toThrow(/project mismatch/);
  }));
  it("keeps explicit rules, rejects stale promotions and never promotes volatile status",()=>withStore(db=>{
    db.publish(db.prepare(old));
    const first=db.show().entries;
    const promotions=first.map(r=>({entry_id:r.entry_id,fingerprint:promotionFingerprint(r)}));
    expect(openMemoryHierarchy(db,"duya").start(promotions).context).not.toContain("Still pending");
    db.setRule("isolation.launch","Current host rule");
    expect(openMemoryHierarchy(db,"duya").start(promotions).context).not.toContain("Fail closed on launch");
    db.publish(db.prepare(fixtures("newer",[["rule","isolation.launch","convention","Different historical conclusion"]])));
    expect(openMemoryHierarchy(db,"duya").get(logicalId("isolation.launch"))?.note.value).toBe("Current host rule");
  }));
  it("stages grounded model selection incrementally and never publishes implicitly",()=>withStore(async db=>{
    let calls=0;
    const model={revision:"test",choose:async (entries:ReadonlyArray<{entry_id:string}>)=>{
      calls++; return {entry_ids:entries.map(e=>e.entry_id)};
    }};
    const a=await consolidate(db,old,model);
    const b=await consolidate(db,old,model);
    expect(calls).toBe(1);
    expect(a.candidate_digest).toBe(b.candidate_digest);
    expect(db.show().entries).toEqual([]);
    db.publish(a);
    const c=await consolidate(db,later,model);
    expect(c.changes.some(x=>x.type==="supersede")).toBe(true);
    db.publish(c);
    expect(openMemoryHierarchy(db,"duya").get(logicalId("tests.checkpoint"))?.note.value).toContain("Verified");
  }));
  it("rejects invented evidence and a revocation racing model computation",()=>withStore(async db=>{
    await expect(consolidate(db,old,{revision:"fake",choose:async()=>({entry_ids:["unknown"]})})).rejects.toThrow(/outside/);
    await expect(consolidate(db,old,{revision:"race",choose:async()=>{
      db.revokeSource({session_id:"older",entry_id:"rule"}); return {entry_ids:["rule"]};
    }})).rejects.toThrow(/Sources changed/);
    expect(db.show().entries).toEqual([]);
  }));
});
