import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { compilePublished, publishedMemoryPath, replacePublished } from "./published.mts";
import { reflectionChanges } from "./reflection.mts";
import { buildDiff } from "./diff.mts";
import { DEFAULT_WINDOW_BYTES, DeterministicExtractor, inputRefs, runExtractor, splitWindows, stripRevoked, windowDigest, type Extractor } from "./extract.mts";
import {
  compare, digest, identifier, logicalId, parseCodingInput, parseInput, prose, refKey, sourceRef, type Candidate, type Change,
  type Extracted, type Memory, type Review, type Stamp, type Window,
} from "./model.mts";
import { AutoDreamLedger, type AutoLease } from "./auto/ledger.mts";
import { SCHEMA } from "./storage/schema.mts";
import { RunLedger,type DreamRunStatus } from "./runtime/ledger.mts";
import { versionStorage,type VersionReader } from "./storage/versions.mts";

export class MemoryError extends Error {
  readonly code: "STALE_REVIEW" | "REVIEW_MISMATCH" | "NOT_FOUND" | "REVOKED" | "PROJECT_MISMATCH";
  constructor(code: MemoryError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

type CandidateRow = Omit<Candidate, "changes"> & { changes: string };
type Receipt = { version_id: number; published: boolean };
export type { DreamRun, DreamRunStatus } from "./runtime/ledger.mts";
export type ExtractionPlan = { project_id: string; revocation_epoch: number; extractor_version: string;
  windows: { window: Window; window_digest: string; cache_key: string; hit: boolean }[]; skipped_revoked_windows: number };
export type WindowResult = { window_digest: string; drafts: Extracted[] };
const byId = (a: Memory, b: Memory) => compare(a.entry_id, b.entry_id);

export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly versions:VersionReader;
  private readonly runs:RunLedger;
  readonly projectId: string;
  readonly autoDream: AutoDreamLedger;
  private readonly view: { directory: string; projectId: string };

  constructor(path: string, projectId: string, view?: { directory: string; projectId: string }) {
    this.projectId = identifier(projectId, "project_id");
    this.view = { directory: resolve(view?.directory ?? path + ".view"), projectId: identifier(view?.projectId ?? projectId, "view project_id") };
    // A durable on-disk DB is required for WAL and cross-process review.
    this.db = new DatabaseSync(resolve(path));
    this.versions=versionStorage(this.db);
    this.runs=new RunLedger(this.db,work=>this.transaction(work));
    this.autoDream = new AutoDreamLedger(this.db, (work, write) => this.transaction(work, write), () => this.stamp());
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
      this.transaction(() => {
        this.db.exec(SCHEMA);
        this.db.prepare("INSERT OR IGNORE INTO versions VALUES (0,NULL,'initial')").run();
        this.db.prepare("INSERT OR IGNORE INTO project VALUES (1,?,0,0)").run(this.projectId);
        const project = this.db.prepare("SELECT project_id FROM project WHERE singleton=1").get();
        if (project?.project_id !== this.projectId) throw new MemoryError("PROJECT_MISMATCH", "Database belongs to another project");
      });
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void { this.db.close(); }

  private transaction<T>(work: () => T, write = true): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private stamp(): Stamp {
    return this.db.prepare("SELECT head_version, revocation_epoch FROM project WHERE singleton=1").get() as Stamp;
  }

  reflectionBaseline(): Stamp { return this.stamp(); }

  currentRevocationEpoch(): number { return this.stamp().revocation_epoch; }

  private masks() {
    return {
      sources: new Set(this.db.prepare("SELECT ref FROM source_revocations").all().map(row => String(row.ref))),
      entries: new Set(this.db.prepare("SELECT entry_id FROM entry_revocations").all().map(row => String(row.entry_id))),
    };
  }

  private active(version: number, masks = this.masks(), entryId?:string): Memory[] {
    if (!Number.isSafeInteger(version) || version < 0 || !this.db.prepare("SELECT 1 FROM versions WHERE version_id=?").get(version)) {
      throw new MemoryError("NOT_FOUND", "Unknown version");
    }
    return this.versions.read(version,entryId)
      .filter(entry => !masks.entries.has(entry.entry_id) && !entry.input_refs.some(ref => masks.sources.has(refKey(ref))) &&
        !entry.reflection?.depends_on.some(id=>masks.entries.has(id)));
  }

  show(version?: number) {
    return this.transaction(() => {
      const stamp = this.stamp();
      const version_id = version ?? stamp.head_version;
      return { ...stamp, version_id, entries: this.active(version_id) };
    }, false);
  }

  /** Render the current approved file view without reading arbitrary paths or writing a second copy. */
  previewPublished() {
    return compilePublished(this.view.projectId, this.show());
  }

  /** Recent changes to still-readable entries, newest publication first.
   * A revocation is shown as an event count, never as old text or source identifiers. */
  publishedOverview() {
    return this.transaction(() => {
      const { head_version: version, revocation_epoch: revocations } = this.stamp();
      const masks = this.masks();
      const current = this.active(version, masks);
      const live = new Map(current.map(entry => [entry.entry_id, entry]));
      const seen = new Set<string>();
      type ChangePreview = { kind: "added" | "updated"; version: number; key: string; path: string;
        value: string; previous?: string; sources: { session: string; entry: string }[] };
      const changes: ChangePreview[] = [];
      const clip = (value: string, limit: number) => value.length > limit ? value.slice(0, limit) + "…" : value;
      let id = version;
      let after = current;
      for (let depth = 0; id > 0 && depth < 8 && changes.length < 10; depth++) {
        const row = this.db.prepare("SELECT parent_version FROM versions WHERE version_id=?").get(id);
        if (typeof row?.parent_version !== "number") break;
        const before = this.active(row.parent_version, masks);
        const previous = new Map(before.map(entry => [entry.entry_id, entry]));
        for (const entry of after) {
          if (changes.length >= 10) break;
          const liveEntry = live.get(entry.entry_id);
          if (!liveEntry || seen.has(entry.entry_id) || digest(liveEntry) !== digest(entry)) continue;
          const old = previous.get(entry.entry_id);
          if (old && digest(old) === digest(entry)) continue;
          seen.add(entry.entry_id);
          changes.push({ kind: old ? "updated" : "added", version: id, key: entry.key, path: publishedMemoryPath(entry),
            value: clip(entry.value, 1200), previous: old ? clip(old.value, 1200) : undefined,
            sources: entry.evidence_refs.slice(0, 6).map(ref => ({
              session: ref.session_id, entry: ref.entry_id,
            })),
          });
        }
        id = row.parent_version;
        after = before;
      }
      return { version, revocations, changes };
    }, false);
  }

  private materialize() {
    const stamp = this.stamp();
    const version_id = stamp.head_version;
    const { files, manifest } = compilePublished(this.view.projectId, {
      ...stamp, version_id, entries: this.active(version_id),
    });
    replacePublished(this.view.directory, files);
    return { ...manifest, directory: join(this.view.directory, "published") };
  }

  renderPublished() {
    return this.transaction(() => this.materialize());
  }

  readStartupSummary() {
    return this.transaction(() => {
      const view = this.materialize();
      const summary = view.entry_count ? readFileSync(join(view.directory, "summary.md"), "utf8") : "";
      if (view.entry_count && createHash("sha256").update(summary).digest("hex") !==
          view.files.find(file => file.path === "summary.md")?.sha256) throw new Error("Published summary changed during startup");
      return { version: view.version_id, epoch: view.revocation_epoch, summary };
    });
  }

  private updatePublished<T>(work: () => T): T {
    const receipt = this.transaction(work);
    // Replay and manual render can repair an interrupted post-commit publication.
    try {
      this.renderPublished();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`SQLite committed, but published view refresh failed: ${reason}. Retry with duya memory render.`, { cause: error });
    }
    return receipt;
  }

  private writeVersion(parent: number, versionEntries: Memory[], kind: "dream" | "user_rule" | "rollback"): number {
    // Diff against the stored view, not its revocation-filtered public view.
    // Otherwise a removed record could silently reappear when replaying deltas.
    return this.versions.write(parent,this.versions.read(parent),versionEntries,kind);
  }

  pinVersion(version?:number) {
    return this.transaction(()=>{
      const chosen=version??this.stamp().head_version;
      if(!Number.isSafeInteger(chosen)||chosen<0||!this.db.prepare("SELECT 1 FROM versions WHERE version_id=?").get(chosen))
        throw new MemoryError("NOT_FOUND","Unknown version");
      return chosen;
    },false);
  }

  showEntry(version:number,entryId:string){
    return this.transaction(()=>({...this.stamp(),version_id:version,entry:this.active(version,this.masks(),entryId)[0]??null}),false);
  }

  plan(raw: unknown, extractorVersion: string, maxBytes = DEFAULT_WINDOW_BYTES): ExtractionPlan {
    return this.planInput(parseInput(raw), extractorVersion, maxBytes);
  }

  planCodingEvidence(raw: unknown): ExtractionPlan {
    return this.planInput(parseCodingInput(raw), "reflection/v1", DEFAULT_WINDOW_BYTES);
  }

  private planInput(input: ReturnType<typeof parseCodingInput>, extractorVersion: string, maxBytes: number): ExtractionPlan {
    if (input.project_id !== this.projectId) throw new MemoryError("PROJECT_MISMATCH", "Input belongs to another project");
    const version = prose(extractorVersion, "extractor version", 128);
    const windows = splitWindows(input, maxBytes);
    return this.transaction(() => {
      const { revocation_epoch } = this.stamp();
      const masks = this.masks();
      const read = this.db.prepare("SELECT 1 FROM extracts WHERE cache_key=?");
      const effective = windows.map(window => stripRevoked(window, masks.sources)).filter(window => window.turns.length);
      return { project_id: this.projectId, revocation_epoch, extractor_version: version,
        skipped_revoked_windows: windows.length - effective.length,
        windows: effective.map(window => {
          const window_digest = windowDigest(window);
          const cache_key = digest([window_digest, version]);
          return { window, window_digest, cache_key, hit: Boolean(read.get(cache_key)) };
        }) };
    }, false);
  }

  /** Keep the positive-selection evidence index, without persisting transcript text. */
  cacheCodingEvidence(plan: ExtractionPlan, lease: AutoLease) {
    if (plan.project_id !== this.projectId || plan.extractor_version !== "reflection/v1") {
      throw new Error("Invalid Coding evidence cache scope");
    }
    this.transaction(() => {
      if (!this.autoDream.current(lease, Date.now()) || this.stamp().revocation_epoch !== plan.revocation_epoch) {
        throw new Error("Coding evidence lease is no longer current");
      }
      const cache = this.db.prepare("INSERT OR IGNORE INTO extracts VALUES (?,?,?,'[]')");
      const addSource = this.db.prepare("INSERT OR IGNORE INTO source_records VALUES (?,?)");
      const getSource = this.db.prepare("SELECT content_digest FROM source_records WHERE ref=?");
      const addInput = this.db.prepare("INSERT OR IGNORE INTO extract_inputs VALUES (?,?)");
      const masks = this.masks();
      for (const { window, window_digest, cache_key } of plan.windows) {
        if (windowDigest(window) !== window_digest || digest([window_digest, plan.extractor_version]) !== cache_key) {
          throw new Error("Coding evidence changed after planning");
        }
        cache.run(cache_key, window_digest, plan.extractor_version);
        for (const turn of window.turns) for (const entry of turn.entries) {
          const ref = refKey({ session_id: window.session_id, entry_id: entry.entry_id });
          if (masks.sources.has(ref)) throw new MemoryError("REVOKED", "Coding evidence was revoked");
          const content = digest(entry);
          addSource.run(ref, content);
          if (getSource.get(ref)?.content_digest !== content) throw new Error("Source reference reused with different content");
          addInput.run(cache_key, ref);
        }
      }
    });
  }

  prepare(raw: unknown, extractor: Extractor = new DeterministicExtractor(), maxBytes = DEFAULT_WINDOW_BYTES) {
    const plan = this.plan(raw, extractor.version, maxBytes);
    return this.finish(plan, plan.windows.filter(item => !item.hit).map(({ window, window_digest }) => ({
      window_digest, drafts: runExtractor(extractor, window),
    })));
  }

  finish(plan: ExtractionPlan, results: WindowResult[], completedRunKey?: string) {
    if (plan.project_id !== this.projectId) throw new MemoryError("PROJECT_MISMATCH", "Plan belongs to another project");
    const fresh = new Map(results.map(result => [result.window_digest, result.drafts]));
    const misses = plan.windows.filter(item => !item.hit);
    if (fresh.size !== results.length || fresh.size !== misses.length || misses.some(item => !fresh.has(item.window_digest))) {
      throw new Error("Extraction result does not match the plan");
    }
    return this.transaction(() => {
      const { head_version: base_version, revocation_epoch } = this.stamp();
      if (revocation_epoch !== plan.revocation_epoch) {
        throw new MemoryError("STALE_REVIEW", "Sources changed during extraction; run against a fresh plan");
      }
      const masks = this.masks();
      const useSource = this.db.prepare("INSERT OR IGNORE INTO source_records VALUES (?,?)");
      const getSource = this.db.prepare("SELECT content_digest FROM source_records WHERE ref=?");
      const get = this.db.prepare("SELECT body FROM extracts WHERE cache_key=?");
      const add = this.db.prepare("INSERT INTO extracts VALUES (?,?,?,?)");
      const addInput = this.db.prepare("INSERT INTO extract_inputs VALUES (?,?)");
      const drafts: Extracted[] = [];
      const windowKeys: string[] = [];
      for (const { window, window_digest, cache_key } of plan.windows) {
        if (windowDigest(window) !== window_digest || cache_key !== digest([window_digest, plan.extractor_version])) {
          throw new Error("Window changed after planning");
        }
        for (const turn of window.turns) for (const entry of turn.entries) {
          const key = refKey({ session_id: window.session_id, entry_id: entry.entry_id });
          if (masks.sources.has(key)) throw new MemoryError("STALE_REVIEW", "Window references a revoked source");
          const content = digest(entry);
          useSource.run(key, content);
          if (getSource.get(key)?.content_digest !== content) throw new Error("Source reference reused with different content");
        }
        windowKeys.push(cache_key);
        const cached = get.get(cache_key);
        if (cached) {
          drafts.push(...JSON.parse(String(cached.body)) as Extracted[]);
          continue;
        }
        const extracted = fresh.get(window_digest);
        if (!extracted) throw new Error("Missing planned cache entry");
        add.run(cache_key, window_digest, plan.extractor_version, JSON.stringify(extracted));
        for (const ref of inputRefs(window)) addInput.run(cache_key, refKey(ref));
        drafts.push(...extracted);
      }
      const cacheKey = digest(["diff/v1", base_version, revocation_epoch, windowKeys.sort(compare)]);
      const diff = this.db.prepare("SELECT candidate_id FROM diff_cache WHERE cache_key=?").get(cacheKey);
      const stats = { extraction_hits: plan.windows.length - results.length, extraction_runs: results.length,
        skipped_revoked_windows: plan.skipped_revoked_windows, diff_hit: Boolean(diff) };
      const complete = (candidateId: string) => {
        if (!completedRunKey) return;
        this.runs.completeInTransaction(completedRunKey,candidateId);
      };
      if (diff) {
        const result = this.candidate(String(diff.candidate_id));
        complete(result.candidate_id);
        return { ...result, stats };
      }
      const changes = buildDiff(this.active(base_version, masks), drafts, masks.entries);
      const candidate_digest = digest({ project_id: this.projectId, base_version, revocation_epoch, changes });
      const candidate_id = `candidate_${candidate_digest}`;
      this.db.prepare("INSERT OR IGNORE INTO candidates VALUES (?,?,?,?,?)")
        .run(candidate_id, candidate_digest, base_version, revocation_epoch, JSON.stringify(changes));
      this.db.prepare("INSERT INTO diff_cache VALUES (?,?)").run(cacheKey, candidate_id);
      complete(candidate_id);
      return { candidate_id, candidate_digest, base_version, revocation_epoch, changes, stats };
    });
  }

  claimReflectionController(key:string,nonce:string){
    this.transaction(()=>{
      const existing=this.db.prepare("SELECT owner_pid FROM reflection_controllers WHERE job_key=?").get(key);
      if(existing){
        try{process.kill(Number(existing.owner_pid),0);}
        catch(error){if((error as NodeJS.ErrnoException).code==="ESRCH"){
          this.db.prepare("DELETE FROM reflection_controllers WHERE job_key=?").run(key);
        }else throw error;}
        if(this.db.prepare("SELECT 1 FROM reflection_controllers WHERE job_key=?").get(key))
          throw new Error("Another active controller owns this reflection Actor");
      }
      this.db.prepare("INSERT INTO reflection_controllers VALUES (?,?,?)").run(key,process.pid,nonce);
    });
  }

  releaseReflectionController(key:string,nonce:string){
    this.db.prepare("DELETE FROM reflection_controllers WHERE job_key=? AND nonce=?").run(key,nonce);
  }

  private stagedReflection(job:{key:string;binding:string}) {
    const row=this.db.prepare("SELECT binding_digest,candidate_id FROM reflection_staged WHERE job_key=?").get(job.key);
    if(!row)return undefined;
    if(row.binding_digest!==job.binding)throw new MemoryError("PROJECT_MISMATCH","Reflection job binding changed");
    const candidate=this.candidate(String(row.candidate_id));
    this.checkCurrent(candidate);
    return candidate;
  }

  recoverReflectionStage(job:{key:string;binding:string}){
    return this.transaction(()=>this.stagedReflection(job),false);
  }

  stageReflection(plan: ExtractionPlan, expectedHead:number, claims:unknown, visible:ReadonlySet<string>, seenNotes:ReadonlySet<string>,
    job?:{key:string;binding:string}, auto?:{lease:AutoLease; commit:boolean; authorized:()=>boolean}) {
    if (plan.project_id !== this.projectId || plan.extractor_version!=="reflection/v1") throw new Error("Invalid reflection scope");
    return this.transaction(()=>{
      const {head_version:base_version,revocation_epoch}=this.stamp();
      if(base_version!==expectedHead||revocation_epoch!==plan.revocation_epoch) throw new MemoryError("STALE_REVIEW","Reflection base changed");
      if (auto && (!auto.authorized() || !this.autoDream.current(auto.lease, Date.now()))) {
        throw new Error("Auto-Dreaming authorization or lease changed");
      }
      if(job && !auto){
        const replay=this.stagedReflection(job);
        if(replay)return replay;
      }
      const masks=this.masks();
      const insert=this.db.prepare("INSERT OR IGNORE INTO source_records VALUES (?,?)");
      const get=this.db.prepare("SELECT content_digest FROM source_records WHERE ref=?");
      for(const {window,window_digest} of plan.windows){
        if(windowDigest(window)!==window_digest) throw new Error("Reflection source changed");
        for(const turn of window.turns) for(const e of turn.entries){
          const k=refKey({session_id:window.session_id,entry_id:e.entry_id});
          if(!auto && !visible.has(k)) continue;
          if(masks.sources.has(k)) throw new MemoryError("REVOKED","Reflection source revoked");
          const fingerprint=digest(e);
          if (!auto || auto.commit) insert.run(k,fingerprint);
          const previous = get.get(k);
          if(previous && previous.content_digest!==fingerprint) throw new Error("Source reference reused with different content");
        }
      }
      const changes=reflectionChanges(this.active(base_version,masks),plan.windows.map(x=>x.window),claims,visible,seenNotes,masks.entries);
      const candidate_digest=digest({project_id:this.projectId,base_version,revocation_epoch,changes});
      const candidate_id = `candidate_${auto ? digest([candidate_digest, auto.lease.key]) : candidate_digest}`;
      if (!auto || auto.commit) {
        if (!auto || changes.length) this.db.prepare("INSERT OR IGNORE INTO candidates VALUES (?,?,?,?,?)")
          .run(candidate_id,candidate_digest,base_version,revocation_epoch,JSON.stringify(changes));
        if (auto) this.autoDream.completeInTransaction(auto.lease, plan, candidate_id, !changes.length, Date.now());
        else if(job)this.db.prepare("INSERT INTO reflection_staged VALUES (?,?,?)").run(job.key,job.binding,candidate_id);
      }
      return {candidate_id,candidate_digest,base_version,revocation_epoch,changes};
    });
  }

  lookupRun(runKey:string){return this.runs.lookupRun(runKey);}
  reserveRun(runKey:string,kernelSocket:string,ownerPid:number){return this.runs.reserveRun(runKey,kernelSocket,ownerPid);}
  advanceRun(runKey:string,from:DreamRunStatus,to:DreamRunStatus,update?:{actorId?:string;failure?:string}){
    return this.runs.advanceRun(runKey,from,to,update);
  }

  private candidate(id: string): Candidate {
    const row = this.db.prepare("SELECT * FROM candidates WHERE candidate_id=?").get(id) as CandidateRow | undefined;
    if (!row) throw new MemoryError("NOT_FOUND", "Unknown candidate");
    return { ...row, changes: JSON.parse(row.changes) as Change[] };
  }

  private checkCurrent(candidate: Candidate): void {
    const stamp = this.stamp();
    if (stamp.head_version !== candidate.base_version || stamp.revocation_epoch !== candidate.revocation_epoch) {
      throw new MemoryError("STALE_REVIEW", "Memory changed after this review; generate and review a fresh candidate");
    }
  }

  review(id: string): Candidate {
    return this.transaction(() => {
      const candidate = this.candidate(id);
      // Prevent the review route from exposing a candidate derived from a revoked source.
      this.checkCurrent(candidate);
      if (this.autoDream.reviewClosed(id)) throw new MemoryError("STALE_REVIEW", "Automatic candidate was rejected or expired");
      return candidate;
    }, false);
  }

  publish(approved: Review): Receipt {
    return this.updatePublished(() => {
      const receipt = this.db.prepare("SELECT version_id,published FROM publish_commits WHERE candidate_id=?").get(approved.candidate_id);
      const candidate = this.candidate(approved.candidate_id);
      const { base_version, revocation_epoch, changes } = candidate;
      const content = digest({ project_id: this.projectId, base_version, revocation_epoch, changes });
      if (content !== candidate.candidate_digest || approved.candidate_digest !== content ||
          approved.base_version !== base_version || approved.revocation_epoch !== revocation_epoch) {
        throw new MemoryError("REVIEW_MISMATCH", "Approval does not match the stored candidate");
      }
      if (receipt) return { version_id: Number(receipt.version_id), published: Boolean(receipt.published) };
      if (this.autoDream.reviewClosed(approved.candidate_id)) throw new MemoryError("STALE_REVIEW", "Automatic candidate was rejected or expired");
      this.checkCurrent(candidate);

      const entries = new Map(this.active(base_version).map(entry => [entry.entry_id, entry]));
      let changed = false;
      for (const change of changes) {
        if (change.type === "conflict_needs_review") continue;
        const existing = entries.get(change.entry.entry_id);
        if (existing?.author_kind === "user" || change.entry.author_kind !== "dream") throw new Error("Candidate cannot write an explicit user rule");
        entries.set(change.entry.entry_id, change.entry);
        changed = true;
      }
      const version_id = changed ? this.writeVersion(base_version, [...entries.values()].sort(byId), "dream") : base_version;
      this.db.prepare("INSERT INTO publish_commits VALUES (?,?,?)").run(candidate.candidate_id, version_id, changed ? 1 : 0);
      return { version_id, published: changed };
    });
  }

  setRule(key: string, value: string): Receipt {
    identifier(key, "memory key");
    prose(value, "rule");
    return this.updatePublished(() => {
      const { head_version } = this.stamp();
      const id = logicalId(key);
      const masks = this.masks();
      if (masks.entries.has(id)) throw new MemoryError("REVOKED", "Memory key was permanently revoked");
      const entries = this.active(head_version, masks);
      const previous = entries.find(entry => entry.entry_id === id);
      if (previous?.author_kind === "user" && previous.value === value) return { version_id: head_version, published: false };
      const rule: Memory = { key, entry_id: id, category: "convention", value, author_kind: "user", observed_at: null,
        evidence_refs: [], input_refs: [] };
      return { version_id: this.writeVersion(head_version, [...entries.filter(entry => entry.entry_id !== id), rule].sort(byId), "user_rule"), published: true };
    });
  }

  revokeSource(raw: unknown): Stamp {
    const key = refKey(sourceRef(raw));
    return this.updatePublished(() => {
      const stamp = this.stamp();
      const inserted = this.db.prepare("INSERT OR IGNORE INTO source_revocations VALUES (?,?)").run(key, stamp.revocation_epoch + 1);
      if (inserted.changes) {
        this.db.prepare("DELETE FROM extracts WHERE cache_key IN (SELECT cache_key FROM extract_inputs WHERE ref=?)").run(key);
        this.db.exec("UPDATE project SET revocation_epoch=revocation_epoch+1 WHERE singleton=1");
      }
      return this.stamp();
    });
  }

  revokeEntry(entryId: string): Stamp {
    identifier(entryId, "entry_id");
    return this.updatePublished(() => {
      if (!this.db.prepare("SELECT 1 FROM entries WHERE entry_id=? LIMIT 1").get(entryId)) {
        throw new MemoryError("NOT_FOUND", "Unknown memory entry");
      }
      if (this.db.prepare("INSERT OR IGNORE INTO entry_revocations VALUES (?,?)").run(entryId, this.stamp().revocation_epoch + 1).changes) {
        this.db.exec("UPDATE project SET revocation_epoch=revocation_epoch+1 WHERE singleton=1");
      }
      return this.stamp();
    });
  }

  rollback(toVersion: number): Receipt {
    return this.updatePublished(() => {
      const { head_version } = this.stamp();
      const entries = this.active(head_version);
      const masks = this.masks();
      // Rollback restores dream entries only. It must not remove or restore superseded manual rules.
      const desired = new Map(this.active(toVersion, masks).filter(entry => entry.author_kind === "dream").map(entry => [entry.entry_id, entry]));
      for (const entry of entries) if (entry.author_kind === "user") desired.set(entry.entry_id, entry);
      const result = [...desired.values()].sort(byId);
      if (digest(result) === digest(entries)) return { version_id: head_version, published: false };
      return { version_id: this.writeVersion(head_version, result, "rollback"), published: true };
    });
  }
}
