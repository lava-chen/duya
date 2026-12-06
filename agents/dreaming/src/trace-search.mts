import { compare, sourceRef } from "./model.mts";
import type { MemoryStore } from "./store.mts";

export const TRACE_QUERY_MAX_BYTES = 512;

// Operator-supplied, already sanitized fixture only. Never attached by default.
export function searchTrace(store:MemoryStore, sanitized:unknown, query:string, limit=6) {
  if (typeof query!=="string"||Buffer.byteLength(query)>TRACE_QUERY_MAX_BYTES||!Number.isSafeInteger(limit)||limit<1||limit>12) {
    throw new Error("Invalid trace query");
  }
  const tokenize=(s:string)=>new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]);
  const keywords=tokenize(query);
  if (!keywords.size) return [];
  const plan=store.plan(sanitized,"trace-view/v1");
  const found=plan.windows.flatMap(({window})=>window.turns.flatMap(t=>t.entries.flatMap(e=>{
    const words=tokenize(e.text);
    const score=[...keywords].filter(t=>words.has(t)).length;
    if (!score) return [];
    // Bounded display, not an authorization to load any underlying file.
    const chars=Array.from(e.text);
    return [{...sourceRef({session_id:window.session_id,entry_id:e.entry_id}),
      observed_at:e.observation?.observed_at??null, text:chars.slice(0,320).join("")+(chars.length>320?"…":""),score}];
  })));
  return found.sort((a,b)=>b.score-a.score||compare(a.session_id,b.session_id)||compare(a.entry_id,b.entry_id)).slice(0,limit);
}
