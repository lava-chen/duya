import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {it,expect} from "vitest";
import {MemoryStore} from "./store.mts";
import {logicalId} from "./model.mts";
import {scopedStoreId} from "./governance/scope.mts";

it("old materialized heads migrate, delta replace/reset preserves old reads and stays bounded",()=>{
  const dir=mkdtempSync(join(tmpdir(),"memory-delta-"));
  const file=join(dir,"db");
  try{
    new MemoryStore(file,"demo").close();
    const seed=new DatabaseSync(file);
    seed.exec("INSERT INTO versions VALUES (1,0,'user_rule'); UPDATE project SET head_version=1;");
    const first={entry_id:logicalId("test.old"),key:"test.old",category:"convention",value:"legacy",author_kind:"user",observed_at:null,input_refs:[],evidence_refs:[]};
    seed.prepare("INSERT INTO entries VALUES (1,?,?)").run(first.entry_id,JSON.stringify(first));
    seed.close();
    const s=new MemoryStore(file,"demo");
    try{
      s.setRule("test.stable","immutable");
      for(let i=0;i<66;i++)s.setRule("test.old","delta "+i);
      expect(s.showEntry(1,first.entry_id).entry?.value).toBe("legacy");
      expect(s.show().entries.map(e=>e.value).sort()).toEqual(["delta 65","immutable"]);
      expect(s.showEntry(s.show().version_id,logicalId("none")).entry).toBeNull();
      s.revokeEntry(first.entry_id);
      s.setRule("test.new","new");
      expect(s.show().entries.some(e=>e.entry_id===first.entry_id)).toBe(false);
      expect(s.showEntry(1,first.entry_id).entry).toBeNull();
      const inspect=new DatabaseSync(file,{readOnly:true});
      try{
        expect(inspect.prepare("SELECT count(*) n FROM entries WHERE version_id=3").get()?.n).toBe(1);
        expect(inspect.prepare("SELECT count(*) n FROM entries WHERE version_id=64").get()?.n).toBe(2);
      }finally{inspect.close();}
    }finally{s.close();}
  }finally{rmSync(dir,{recursive:true,force:true});}
});
it("scope IDs bind an explicit owner and type without leaking selectors into paths",()=>{
  const a=scopedStoreId({kind:"agent",owner:"alice",agent:"duya"});
  const b=scopedStoreId({kind:"project",owner:"alice",project:"duya"});
  const c=scopedStoreId({kind:"project",owner:"bob",project:"duya"});
  expect(new Set([a,b,c]).size).toBe(3);
  expect(()=>scopedStoreId({kind:"workspace",owner:"bob",workspace:"../alice"})).toThrow();
});
