// All higher layers are read-time projections of one effective version.
// Persisting Wiki text would create an independent, potentially stale copy.
import { compare, digest, identifier, type Memory } from "./model.mts";
import type { MemoryStore } from "./store.mts";

const topicOf = (key: string) => key.startsWith("wiki.") ? key.slice(5) : key.split(/[.:]/, 1)[0]!;
const tokens = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
type View = ReturnType<MemoryStore["show"]>;
type Limits = { bytes?: number; items?: number };
type WikiLink = { topic: string; shared_sessions: number };
type Note = Pick<Memory,"entry_id"|"key"|"value"|"category"|"observed_at"|"author_kind"|"evidence_refs">;

function note(entry: Memory): Note {
  const { entry_id,key,value,category,observed_at,author_kind,evidence_refs } = entry;
  return { entry_id,key,value,category,observed_at,author_kind,evidence_refs };
}

function bounded(value: number | undefined, fallback: number, max: number): number {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error("Invalid read budget");
  return n;
}

function topicsOf(entries: readonly Memory[]) {
  const map = new Map<string, Memory[]>();
  for (const e of entries) {
    const key = topicOf(e.key);
    const bucket = map.get(key) ?? [];
    bucket.push(e);
    map.set(key,bucket);
  }
  return map;
}

function linksFor(topic: string, pages: Map<string,Memory[]>): WikiLink[] {
  const sessions = new Set(pages.get(topic)?.flatMap(e=>e.evidence_refs.map(r=>r.session_id)));
  return [...pages].flatMap(([other,entries])=>{
    if (topic===other) return [];
    const shared = new Set(entries.flatMap(e=>e.evidence_refs.map(r=>r.session_id)).filter(id=>sessions.has(id)));
    return shared.size ? [{topic:other,shared_sessions:shared.size}] : [];
  }).sort((a,b)=>b.shared_sessions-a.shared_sessions||compare(a.topic,b.topic));
}

/** An operator-reviewed promotion binds exact content, not just a reusable note ID. */
export function promotionFingerprint(entry: Memory): string {
  return digest(["duya.memory-promotion/v1",note(entry),entry.input_refs]);
}

export type Promotion = { entry_id: string; fingerprint: string };

export interface ApprovedHierarchySource {
  readonly projectId: string;
  show(version?: number): View;
  pinVersion?(version?:number):number;
  showEntry?(version:number,id:string): ReturnType<MemoryStore["showEntry"]>;
}

/** An independent reader can use an existing approved-view provider without importing a planner. */
export function openMemoryHierarchy(source: ApprovedHierarchySource, expectedProject: string, version?: number) {
  identifier(expectedProject,"project ID");
  if (source.projectId!==expectedProject) throw new Error("Memory project mismatch");
  const chosen = source.pinVersion?.(version) ?? source.show(version).version_id;
  // Pin version, not revocation epoch: every read must honor newer tombstones.
  const read = () => {
    if (source.projectId!==expectedProject) throw new Error("Memory project mismatch");
    const view=source.show(chosen);
    if (view.version_id!==chosen) throw new Error("Memory version mismatch");
    return view;
  };
  const stamp = (view:View) => ({
    project_id:expectedProject, version_id:chosen, revocation_epoch:view.revocation_epoch,
  });
  return {
    project_id:expectedProject, version_id:chosen,
    get(id:string) {
      if(source.showEntry){
        if(source.projectId!==expectedProject) throw new Error("Memory project mismatch");
        const row=source.showEntry(chosen,id);
        if(row.version_id!==chosen)throw new Error("Memory version mismatch");
        return row.entry?{project_id:expectedProject,version_id:chosen,revocation_epoch:row.revocation_epoch,note:note(row.entry)}:null;
      }
      const view=read();
      const e = view.entries.find(e=>e.entry_id===id);
      return e ? {...stamp(view),note:note(e)} : null;
    },
    wiki(query: string, limit=12) {
      if (typeof query!=="string" || Buffer.byteLength(query)>512) throw new Error("Invalid memory query");
      const q = tokens(query);
      const view=read();
      return {...stamp(view), pages:[...topicsOf(view.entries)].map(([topic, entries])=>{
        const terms = new Set(entries.flatMap(e=>[...tokens(e.key),...tokens(e.category),...tokens(e.value)]));
        const hits = [...q].filter(t=>terms.has(t)).length;
        return {topic, note_count:entries.length, hits};
      }).filter(p=>!q.size||p.hits).sort((a,b)=>b.hits-a.hits||compare(a.topic,b.topic))
        .slice(0,bounded(limit,12,50))};
    },
    page(topic:string, offset=0, limit=12) {
      identifier(topic,"Wiki topic");
      if (!Number.isSafeInteger(offset)||offset<0) throw new Error("Invalid page offset");
      const view=read(), pages=topicsOf(view.entries), entries=pages.get(topic);
      if (!entries) return null;
      const rows = entries.sort((a,b)=>compare(a.key,b.key)).slice(offset,offset+bounded(limit,12,50));
      const live=new Set(view.entries.map(e=>e.key));
      const semantic_links=[...new Set(entries.flatMap(e=>e.reflection?.related_keys??[]).filter(k=>live.has(k)).map(topicOf))]
        .filter(k=>k!==topic).sort(compare).slice(0,12);
      return {...stamp(view),topic,notes:rows.map(note), synthesis:rows.filter(e=>e.reflection?.kind==="wiki").map(note),
        semantic_links, links:linksFor(topic,pages).slice(0,12),
        next_offset:offset+rows.length<entries.length ? offset+rows.length : null};
    },
    /** Text is data for a new session's memory context, never a system-policy override. */
    start(promotions:readonly Promotion[], limits: Limits={}) {
      const max = bounded(limits.bytes,768,4096), cap = bounded(limits.items,3,10);
      const view=read(), byId=new Map(view.entries.map(e=>[e.entry_id,e]));
      const seen=new Set<string>(), included:string[]=[], lines:string[]=[];
      for (const p of promotions) {
        if (included.length>=cap) break;
        const e=byId.get(p.entry_id);
        if (!e||seen.has(e.entry_id)||promotionFingerprint(e)!==p.fingerprint) continue;
        seen.add(e.entry_id);
        // Volatile status values remain discoverable below the injection layer.
        if (e.category==="status") continue;
        const line=JSON.stringify({key:e.key, value:e.value, topic:topicOf(e.key)});
        if (Buffer.byteLength([...lines,line].join("\n"))>max) continue;
        lines.push(line);
        included.push(e.entry_id);
      }
      return {...stamp(view),context:lines.join("\n"),entry_ids:included,bytes:Buffer.byteLength(lines.join("\n"))};
    },
  };
}
