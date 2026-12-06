import type { DatabaseSync } from "node:sqlite";
import { digest,type Memory } from "../model.mts";

// Existing databases have no delta markers, so their original versions remain
// materialized bases. New chains periodically checkpoint to bound replay depth.
export interface VersionReader {
  read(version:number, entryId?:string): Memory[];
  write(parent:number, before:Memory[], after:Memory[], kind:"dream"|"user_rule"|"rollback"):number;
}
export function versionStorage(db:DatabaseSync):VersionReader {
  const chain=`WITH RECURSIVE chain(id,d) AS (
    SELECT ?,0
    UNION ALL
    SELECT v.parent_version, c.d+1 FROM chain c JOIN versions v ON v.version_id=c.id
      JOIN version_deltas m ON m.version_id=c.id WHERE v.parent_version IS NOT NULL
  )`;
  return {
    read(version,entryId){
      const narrow=entryId===undefined?"":" WHERE entry_id=?";
      const sql=`${chain}, edits AS (
        SELECT entry_id,body,d FROM entries JOIN chain ON chain.id=entries.version_id${narrow}
        UNION ALL
        SELECT entry_id,NULL,d FROM version_removed JOIN chain ON chain.id=version_removed.version_id${narrow}
      ), ranked AS (
        SELECT entry_id,body,ROW_NUMBER() OVER (PARTITION BY entry_id ORDER BY d) AS rn FROM edits
      ) SELECT body FROM ranked WHERE rn=1 AND body IS NOT NULL ORDER BY entry_id`;
      const binding=entryId===undefined?[version]:[version,entryId,entryId];
      return db.prepare(sql).all(...binding).map(r=>JSON.parse(String(r.body)) as Memory);
    },
    write(parent,before,after,kind){
      const version=Number(db.prepare("INSERT INTO versions(parent_version,kind) VALUES (?,?)").run(parent,kind).lastInsertRowid);
      const full=version%64===0;
      if(!full) db.prepare("INSERT INTO version_deltas VALUES (?)").run(version);
      const prior=new Map(before.map(e=>[e.entry_id,e]));
      const insert=db.prepare("INSERT INTO entries VALUES (?,?,?)");
      for(const e of after){
        const previous=prior.get(e.entry_id);prior.delete(e.entry_id);
        if(full||!previous||digest(previous)!==digest(e)) insert.run(version,e.entry_id,JSON.stringify(e));
      }
      if(!full){
        const remove=db.prepare("INSERT INTO version_removed VALUES (?,?)");
        for(const id of prior.keys()) remove.run(version,id);
      }
      db.prepare("UPDATE project SET head_version=? WHERE singleton=1").run(version);
      return version;
    },
  };
}
