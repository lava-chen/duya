import type { ComposerWorkspacePort, MentionSource } from "@duya/plugin/session";

const validName = (name:string) => /^[^/\\\x00-\x1f\x7f]+$/u.test(name) && name!=="." && name!=="..";
const ignored = new Set([".git","node_modules","target","dist",".venv",".duya"]);
export function codingWorkspaceSources(client: ComposerWorkspacePort,actorId:string): MentionSource[] {
  return [{
    id:"coding.files",
    async search(query,signal) {
      const needle=query.toLowerCase();
      const queue=[""];
      const discovered=[];
      let requests=0;
      while(queue.length && !signal.aborted && requests<30 && discovered.length<16) {
        const dir=queue.shift()!;
        let cursor: string | undefined;
        do {
          requests++;
          const page = await client.listWorkspaceFiles(actorId,dir,cursor);
          for(const {name,kind} of page.entries) {
            if(!validName(name)) continue;
            const path=dir?`${dir}/${name}`:name;
            if(kind==="dir"&&!ignored.has(name)&&queue.length<80) queue.push(path);
            else if(kind==="file"&&path.toLowerCase().includes(needle)) {
              discovered.push({label:name,detail:path,source:"File",target:{kind:"file",id:`/workspace/${path}`,scope:actorId}});
              if(discovered.length>=16) break;
            }
          }
          const next=page.next_cursor??undefined;
          cursor=next!==cursor?next:undefined;
        } while(cursor && !signal.aborted && requests<30 && discovered.length<16);
      }
      return discovered;
    }
  },{
    id:"coding.skills",
    async search(query,signal) {
      const dir=".duya/skills";
      const first=await client.listWorkspaceFiles(actorId,dir);
      const items=[];
      for(const {name,kind} of first.entries.slice(0,50)) {
        if(signal.aborted||items.length>=10) break;
        if(kind!=="dir"||!validName(name)) continue;
        const path=`${dir}/${name}/SKILL.md`;
        const raw=await client.readWorkspaceFile(actorId,path).catch(()=>"");
        if(!raw.trim()) continue;
        const meta=/^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw.slice(0,8192))?.[1];
        const label=meta?.match(/^name:\s*(.+)$/mu)?.[1]?.trim().replace(/^["']|["']$/gu,"")||name;
        if(!`${label} ${name}`.toLowerCase().includes(query.toLowerCase())) continue;
        items.push({label,detail:path,source:"Skill",target:{kind:"skill",id:`/workspace/${path}`,scope:actorId}});
      }
      return items;
    }
  }];
}

export function codingMcpSource(listResources: (prefix:string)=>Promise<readonly {resource:string;description?:unknown}[]>): MentionSource {
  return {id:"coding.mcp", async search(query,signal) {
    const rows=await listResources("/ext/mcp/");
    if(signal.aborted)return [];
    const labels=new Map<string,string>();
    const counts=new Map<string,Set<string>>();
    for(const row of rows){
      const match=/^\/ext\/mcp\/([a-z0-9][a-z0-9_-]{0,63})\/tools\/([^/]+)(?:\/[a-f0-9]{64})?$/u.exec(row.resource);
      if(!match)continue;
      const id=match[1]!,tool=match[2]!;
      const app=typeof row.description==="string" && /^\[App: ([\p{L}\p{N} ._-]{1,64})\] /u.exec(row.description);
      const label=app && /^duya-connection-[a-f0-9]{24}$/.test(id) ? app[1]+" · "+id.slice(-6) : id;
      if(!(label+" "+id).toLowerCase().includes(query.toLowerCase()))continue;
      labels.set(id,label);
      const names=counts.get(id)??new Set<string>();
      names.add(tool);counts.set(id,names);
    }
    return [...counts].map(([id,names])=>({label:labels.get(id)??id,detail:`${names.size} registered tools`,source:"MCP",
      target:{kind:"mcp_server",id}}));
  }};
}
