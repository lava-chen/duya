import { runExtractor } from "./extract.mts";
import { digest, fields, identifier, observation, prose, type Draft, type Window } from "./model.mts";
import type { MemoryStore, WindowResult } from "./store.mts";

export interface GroundedSelector {
  readonly revision: string;
  choose(data: ReadonlyArray<{entry_id:string; text:string; key:string}>): Promise<unknown>;
}

/**
 * An optional offline model chooses salient, pre-typed historical facts.
 * IDs only: source timestamps, facts, keys and lineage are never invented by it.
 * No external call runs inside a transaction; any invalid response aborts before staging.
 */
export async function consolidate(store: MemoryStore, input: unknown, selector: GroundedSelector) {
  const version = "grounded-selection/v1:"+digest(prose(selector.revision,"selector revision",256));
  const plan=store.plan(input,version);
  const results: WindowResult[]=[];
  for (const {window,window_digest,hit} of plan.windows) {
    if (hit) continue;
    const leaves=window.turns.flatMap(t=>t.entries).filter(e=>e.observation);
    const byId=new Map(leaves.map(e=>[e.entry_id,e]));
    const opts=leaves.map(e=>({entry_id:e.entry_id,text:e.text,key:e.observation!.key}));
    const selected = opts.length ? fields(await selector.choose(opts),"selection").entry_ids : [];
    if (!Array.isArray(selected)||selected.length>opts.length) throw new Error("Invalid selection");
    const ids = [...new Set(selected.map(v=>identifier(v,"selection entry")))];
    if (ids.length!==selected.length) throw new Error("Duplicate selection entry");
    const drafts:Draft[]=ids.map(id=>{
      const e=byId.get(id);
      if (!e?.observation) throw new Error("Selection cites a record outside the window");
      return {...observation(e.observation), evidence_refs:[{session_id:window.session_id,entry_id:id}]};
    });
    results.push({window_digest,drafts:runExtractor({version,extract:(_w:Readonly<Window>)=>drafts},window)});
  }
  return store.finish(plan,results);
}
