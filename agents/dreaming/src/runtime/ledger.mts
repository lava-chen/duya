import type { DatabaseSync } from "node:sqlite";

export type DreamRunStatus = "PREPARING" | "SPAWNED" | "DISPATCHED" | "COMPLETED" | "FAILED" | "NEEDS_INVESTIGATION";
export type DreamRun = { run_key: string; actor_id: string | null; status: DreamRunStatus; owner_pid: number; candidate_id: string | null; failure: string | null };

export class RunLedger {
  private readonly db:DatabaseSync;
  private readonly transaction:<T>(work:()=>T)=>T;
  constructor(db:DatabaseSync,transaction:<T>(work:()=>T)=>T){this.db=db;this.transaction=transaction;}
  completeInTransaction(runKey:string,candidateId:string){
    const run=this.lookupRun(runKey);
    if(run?.status==="COMPLETED")return;
    if(run?.status!=="DISPATCHED")throw new Error("Cannot complete an undispatched Dreaming run");
    this.db.prepare("UPDATE dream_runs SET status='COMPLETED',candidate_id=? WHERE run_key=?").run(candidateId,runKey);
  }
  lookupRun(runKey: string): DreamRun | undefined {
    return this.db.prepare("SELECT run_key, actor_id, status, owner_pid, candidate_id, failure FROM dream_runs WHERE run_key=?")
      .get(runKey) as DreamRun | undefined;
  }

  reserveRun(runKey: string, kernelSocket: string, ownerPid: number) {
    return this.transaction(() => {
      const inserted = this.db.prepare("INSERT OR IGNORE INTO dream_runs(run_key,kernel_socket,owner_pid,status) VALUES (?,?,?,'PREPARING')")
        .run(runKey, kernelSocket, ownerPid);
      const socket = this.db.prepare("SELECT kernel_socket FROM dream_runs WHERE run_key=?").get(runKey);
      if (socket?.kernel_socket !== kernelSocket) throw new Error("This run belongs to a different Kernel socket");
      return { fresh: Boolean(inserted.changes), run: this.lookupRun(runKey)! };
    });
  }

  advanceRun(runKey: string, from: DreamRunStatus, to: DreamRunStatus, update: { actorId?: string; failure?: string } = {}): DreamRun {
    const permitted: Partial<Record<DreamRunStatus, DreamRunStatus[]>> = {
      PREPARING: ["SPAWNED", "NEEDS_INVESTIGATION"], SPAWNED: ["DISPATCHED", "FAILED"],
      DISPATCHED: ["FAILED"],
    };
    if (!permitted[from]?.includes(to)) throw new Error("Invalid Dreaming run transition");
    return this.transaction(() => {
      const old = this.lookupRun(runKey);
      if (!old) throw new Error("Unknown Dreaming run");
      if (old.status !== from) return old;
      if (to === "SPAWNED" && !update.actorId) throw new Error("Missing Dreaming actor identity");
      this.db.prepare("UPDATE dream_runs SET status=?, actor_id=COALESCE(?,actor_id), failure=? WHERE run_key=?")
        .run(to, update.actorId ?? null, update.failure ?? null, runKey);
      return this.lookupRun(runKey)!;
    });
  }

}
