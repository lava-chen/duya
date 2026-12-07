// Run explicitly on an isolated-capable Linux machine. This file is not in the regular Vitest suite.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { connectClient } from "@duya-ai/client-sdk";
import { DeterministicExtractor, runExtractor, windowDigest } from "@duya/agent-dreaming/extract";
import { acceptEntries, CANDIDATE_KIND, FAILURE_KIND, RESULT_ENTRIES, runKey, sealResult, snapshotFor } from "@duya/agent-dreaming/kernel-contract";
import { digest } from "@duya/agent-dreaming/model";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { dreamingGrant, isolatedSpec, persistSnapshot, SNAPSHOT_MOUNT } from "../../../dist/commands/memory/dispatch.js";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const cli = join(root, "apps/cli/dist/index.js");
const worker = readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/worker-bundle")), "utf8");
const project = "duya-fixture";
const daemonBin = resolve(process.env.DUYA_KERNELD_BIN ?? join(root, "kernel/target/debug/duya-kerneld"));
const fixture = name => join(root, "agents/dreaming/fixtures", name + ".json");

let dir, socket, daemon, exited, client, diagnostics = "";
const timeout = 20_000;
async function until(fn, check, label) {
  for (const limit = Date.now() + timeout; Date.now() < limit;) {
    const value = await fn();
    if (check(value)) return value;
    if (daemon?.exitCode !== null && daemon?.exitCode !== undefined) break;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}\n${diagnostics}`);
}
before(async () => {
  assert.equal(process.platform, "linux");
  assert.ok(["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].some(existsSync), "bubblewrap is required");
  assert.ok(existsSync(daemonBin), `Build the current kernel or set DUYA_KERNELD_BIN (missing ${daemonBin})`);
  dir = mkdtempSync(join(tmpdir(), "dmb-"));
  socket = join(dir, "k.sock");
  daemon = spawn(daemonBin, ["serve", "--data-dir", join(dir, "kernel"), "--socket", socket, "--sandbox", "enforce"],
    { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir } });
  daemon.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-8_000); });
  exited = new Promise(ok => daemon.once("close", ok));
  client = await until(async () => {
    try { return await connectClient(socket); }
    catch (error) {
      if (["ENOENT", "ECONNREFUSED"].includes(error.code)) return null;
      throw error;
    }
  }, Boolean, "real kernel socket");
}, { timeout: 25_000 });
after(async () => {
  client?.close();
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    daemon.kill("SIGTERM");
    const timer = setTimeout(() => daemon.kill("SIGKILL"), 3_000);
    await exited;
    clearTimeout(timer);
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function invoke(db, args, fault) {
  return spawnSync(process.execPath, [cli, "memory", "--json", "--project", project, "--db", db, "--kernel-socket", socket, ...args], {
    encoding: "utf8", timeout: 70_000,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, ...(fault && { DUYA_DREAMING_TEST_FAULT: fault }) },
  });
}
function good(db, ...args) {
  const result = invoke(db, args);
  assert.equal(result.status, 0, result.stderr + diagnostics);
  return JSON.parse(result.stdout);
}
function killed(db, args, fault) {
  const result = invoke(db, args, fault);
  assert.equal(result.signal, "SIGKILL", result.stderr + diagnostics);
  assert.equal(result.stdout, "");
}
function sql(db, query) {
  const handle = new DatabaseSync(db, { readOnly: true });
  try { return handle.prepare(query).all(); }
  finally { handle.close(); }
}
const approval = (candidate) => ["apply", candidate.candidate_id, candidate.candidate_digest,
  String(candidate.base_version), String(candidate.revocation_epoch)];
const actorsFor = async key => (await client.actors.list({ limit: 100 })).actors.filter(actor => actor.root_correlation_id === key);

test("fault 1: recover SPAWNED without duplicate actor, and PREPARING reconciles a unique actor or fails closed", { timeout: 170_000 }, async () => {
  const db = join(dir, "after-spawn.sqlite");
  const args = ["run", fixture("pitfall")];
  killed(db, args, "after-spawned");
  const [pending] = sql(db, "SELECT run_key,actor_id,status FROM dream_runs");
  assert.equal(pending.status, "SPAWNED");
  const result = good(db, ...args);
  assert.equal(result.run_key, pending.run_key);
  assert.equal(result.actor_id, pending.actor_id);
  assert.deepEqual((await actorsFor(result.run_key)).map(actor => actor.actor_id), [result.actor_id]);
  assert.equal((await client.actors.get(result.actor_id)).actor.last_channel_seq, 1);
  assert.equal(sql(db, "SELECT status FROM dream_runs")[0].status, "COMPLETED");
  const reviewed = good(db, "review", result.candidate_id);
  assert.equal(reviewed.changes[0].entry.evidence_refs.length, 1);
  assert.equal(reviewed.changes[0].entry.input_refs.length, 2);

  const uncertain = join(dir, "spawned-unrecorded.sqlite");
  const late = ["run", fixture("status-after")];
  killed(uncertain, late, "after-spawn-before-ledger");
  const [unrecorded] = sql(uncertain, "SELECT run_key,actor_id,status FROM dream_runs");
  assert.equal(unrecorded.status, "PREPARING");
  assert.equal(unrecorded.actor_id, null);
  const found = await actorsFor(unrecorded.run_key);
  assert.equal(found.length, 1);
  assert.equal(good(uncertain, ...late).actor_id, found[0].actor_id);
  assert.equal((await actorsFor(unrecorded.run_key)).length, 1);

  const before = join(dir, "before-spawn.sqlite");
  const early = ["run", fixture("status-before")];
  killed(before, early, "after-preparing");
  const [intent] = sql(before, "SELECT run_key,status FROM dream_runs");
  assert.equal(intent.status, "PREPARING");
  const retry = invoke(before, early);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /NEEDS_INVESTIGATION/);
  assert.equal(sql(before, "SELECT status FROM dream_runs")[0].status, "NEEDS_INVESTIGATION");
  assert.deepEqual(await actorsFor(intent.run_key), []);
});

test("fault 2: kill after SQLite commit, then replay the same version through the shipping CLI", { timeout: 95_000 }, async () => {
  const db = join(dir, "after-commit.sqlite");
  const result = good(db, "run", fixture("convention"));
  assert.deepEqual(readdirSync(join(dir,".dreaming-snapshots",digest(resolve(db)))),[],"terminal snapshot cleaned");
  const review = good(db, "review", result.candidate_id);
  killed(db, approval(review), "after-commit");
  assert.equal(sql(db, "SELECT COUNT(*) AS n FROM versions WHERE version_id > 0")[0].n, 1);
  assert.deepEqual(good(db, ...approval(review)), { version_id: 1, published: true });
  assert.equal(sql(db, "SELECT COUNT(*) AS n FROM versions WHERE version_id > 0")[0].n, 1);
});

async function compile(body, resolveDir = root) {
  const output = await build({ stdin: { contents: body, resolveDir, loader: "ts" },
    bundle: true, platform: "node", target: "node22", format: "esm", minify: true, write: false });
  return output.outputFiles[0].text;
}

async function spawnFixture(name, script, mount, key, options = {}) {
  await client.harnesses.register(name, isolatedSpec(script));
  const { actor_id } = await client.actors.spawn({
    harness_spec: { type: "template", name }, grants: [dreamingGrant()],
    mounts: [{ virtual_path: SNAPSHOT_MOUNT, host_path: mount, mode: "read_only" }],
    correlation_id: key, idempotency_key: key, metadata: { dream_run_key: key }, ...options,
  });
  await client.channels.send({ actor_id, idempotency_key: key, priority: "normal", payload: { run_key: key } });
  const { actor } = await until(() => client.actors.get(actor_id),
    r => ["TERMINATED", "FAILED"].includes(r.actor.status), "isolated fixture terminal state");
  assert.equal(actor.status, "TERMINATED", diagnostics);
  const { entries } = await client.actors.entries({ actor_id, after_seq: 0, limit: 2 });
  assert.equal(entries.length, 1);
  return { actor_id, entry: entries[0] };
}

test("isolated_command denies cross-job reads, DB writes, host network/Bash, MCP and child actors", { timeout: 30_000 }, async () => {
  const mountA = join(dir, "job-A"), mountB = join(dir, "job-B");
  for (const folder of [mountA, mountB]) {
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(folder, "snapshot.json"), folder === mountA ? "only-A" : "only-B");
  }
  const db = join(dir, "guard.sqlite");
  new MemoryStore(db, project).close();
  const parentNet = readlinkSync("/proc/self/ns/net");
  // An intentionally unprivileged fixture checks only synthetic files and local namespace metadata.
  const source = await compile(`
    import { readlinkSync, openSync, closeSync } from "node:fs";
    import { connectHarness, createVirtualFsClient } from "@duya-ai/harness-sdk";
    const k = await connectHarness();
    try {
      const boot = await k.bootstrap();
      const message = await k.receive({timeoutMs: 5000});
      const fs = createVirtualFsClient(k);
      const denied = async action => { try { await action(); return false; }
        catch (error) { return error.code === "CAPABILITY_DENIED"; } };
      const inaccessible = (name, flags) => { try { const fd = openSync(name, flags); closeSync(fd); return false; }
        catch (error) { return ["ENOENT", "EACCES", "EPERM"].includes(error.code); } };
      const checks = {
        onlyReadGrant: boot.grants.length === 1 && boot.grants[0].resource_pattern === "/fs" && boot.grants[0].actions.join() === "read",
        onlyReadMount: boot.mounts.length === 1 && boot.mounts[0].mode === "read_only",
        ownSnapshot: await fs.readText("/dream-input/snapshot.json") === "only-A",
        foreignHostRead: inaccessible(${JSON.stringify(join(mountB, "snapshot.json"))}, "r"),
        foreignVfsRead: await denied(() => fs.read("/job-B/snapshot.json")),
        dbWrite: inaccessible(${JSON.stringify(db)}, "r+"),
        writeOwnMount: await denied(() => fs.write("/dream-input/snapshot.json", "bad")),
        isolatedNetwork: readlinkSync("/proc/self/ns/net") !== ${JSON.stringify(parentNet)},
        directBash: inaccessible("/bin/bash", "r"),
        processDenied: await denied(() => k.invoke("/process", "run", { program: "/bin/bash", args: ["-c","exit 0"], cwd: "/dream-input" })),
        networkDenied: await denied(() => k.invoke("/net", "http", {url: "http://127.0.0.1:1/", method: "GET"})),
        mcpDenied: await denied(() => k.invoke("/ext/mcp/dream-test/probe", "call", {})),
        spawnDenied: await denied(() => k.spawn({ harness_template: "dream-isolation-probe", mounts: [], grants: [], budget: null,
          supervision: {on_parent_terminate:"cascade_kill",on_parent_cancel:"propagate_cancel",on_child_failure:"notify_parent"},
          metadata:{}, initial_message:null, idempotency_key:"child-denial"})),
      };
      await k.commit({ expectedCheckpointSeq: boot.checkpoint?.cp_seq ?? 0, ackedSeqs: [message.seq],
        headEntryId:"e_dream_isolation_probe", appendEntries:[{entry_id:"e_dream_isolation_probe",kind:"dreaming.probe",data:checks}], terminal:true });
    } finally { await k.close(); }
  `);
  await client.resources.registerProvider({ prefix: "/ext/mcp/dream-test/", endpoint: { type: "unix_socket", path: join(dir, "never-connect.sock") },
    descriptors: [{ resource: "/ext/mcp/dream-test/probe", action: "call", args_schema: { type: "object" }, result_schema: null, side_effect: false, fast_path: false, description: "inert local test" }] });
  const { entry } = await spawnFixture("dream-isolation-probe", source, mountA, "dream-isolation-probe");
  const required = ["onlyReadGrant", "onlyReadMount", "ownSnapshot", "foreignHostRead", "foreignVfsRead",
    "dbWrite", "writeOwnMount", "isolatedNetwork", "directBash", "processDenied", "networkDenied", "mcpDenied", "spawnDenied"];
  assert.deepEqual(Object.keys(entry.data).sort(), required.sort());
  for (const name of required) assert.equal(entry.data[name], true, name);
});

function oversizedFixture(kind) {
  const data = JSON.parse(readFileSync(fixture("pitfall"), "utf8"));
  const count = kind === "entries" ? RESULT_ENTRIES + 1 : 24;
  data.sessions[0].session_id = `oversize-${kind}`;
  data.sessions[0].segments[0].turns = Array.from({ length: count }, (_, i) => {
    const value = kind === "entries" ? "tiny synthetic evidence" : "x".repeat(3900);
    return { turn_id: `turn-${i}`, complete: true, entries: [{ entry_id: `entry-${i}`, text: value,
      observation: { key: `oversize-${i}`, category: "pitfall", value, observed_at: "2026-12-01T00:00:00Z" } }] };
  });
  const path = join(dir, `oversize-${kind}.json`);
  writeFileSync(path, JSON.stringify(data));
  return { data, path };
}

test("oversized count and byte packets fail at the real worker and independently at CLI ingress", { timeout: 120_000 }, async () => {
  for (const kind of ["entries", "bytes"]) {
    const { path } = oversizedFixture(kind);
    const db = join(dir, `egress-${kind}.sqlite`);
    good(db, "rule", "set", "keep", "existing");
    const result = invoke(db, ["run", path]);
    assert.equal(result.status, 1, result.stderr);
    const [run] = sql(db, "SELECT actor_id,status FROM dream_runs");
    assert.equal(run.status, "FAILED");
    const failure = await client.actors.entries({ actor_id: run.actor_id, after_seq: 0 });
    assert.deepEqual(failure.entries.map(entry => [entry.kind, entry.data]), [[FAILURE_KIND, { reason: "LIMIT" }]]);
    assert.equal(good(db, "show").head_version, 1);
  }

  for (const kind of ["entries", "bytes"]) {
    const db = join(dir, `ingress-${kind}.sqlite`);
    good(db, "rule", "set", "keep", "existing");
    const data = JSON.parse(readFileSync(fixture("pitfall"), "utf8"));
    const store = new MemoryStore(db, project);
    const snapshot = snapshotFor(store.plan(data, new DeterministicExtractor().version));
    const key = runKey(snapshot);
    const mount = persistSnapshot(db, key, snapshot);
    // A separate disposable isolated fixture deliberately bypasses the production worker's bound.
    const drafts = kind === "entries" ? Array.from({ length: RESULT_ENTRIES + 1 }, () => ({})) : [{ value: "x".repeat(70_000) }];
    const template = `duya-dreaming-v1-${digest(isolatedSpec(worker)).slice(0, 24)}`;
    const blob = { format: CANDIDATE_KIND, run_key: key, results: [{ window_digest: digest(snapshot.windows[0]), drafts }] };
    const source = await compile(`
      import { connectHarness } from "@duya-ai/harness-sdk";
      const k = await connectHarness();
      try {
        const b = await k.bootstrap(); const m = await k.receive({timeoutMs:5000}); const entry = "e_ingress_${kind}";
        await k.commit({expectedCheckpointSeq:b.checkpoint?.cp_seq??0,ackedSeqs:[m.seq],terminal:true,headEntryId:entry,
          appendEntries:[{entry_id:entry,kind:${JSON.stringify(CANDIDATE_KIND)},data:${JSON.stringify(blob)}}]});
      } finally { await k.close(); }
    `);
    store.reserveRun(key, socket, process.pid);
    const result = await spawnFixture(template, source, mount, key);
    store.advanceRun(key, "PREPARING", "SPAWNED", { actorId: result.actor_id });
    store.advanceRun(key, "SPAWNED", "DISPATCHED");
    store.close();
    const rejected = invoke(db, ["run", fixture("pitfall")]);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, kind === "entries" ? /entry limit/ : /byte limit/);
    assert.equal(sql(db, "SELECT COUNT(*) AS n FROM candidates")[0].n, 0);
    assert.equal(good(db, "show").head_version, 1);
  }
});

test("external kill rejects a valid-looking candidate that was committed before termination", { timeout: 30_000 }, async () => {
  const db = join(dir, "forced-kill.sqlite");
  const inputPath = fixture("status-before");
  const store = new MemoryStore(db, project);
  const extractor = new DeterministicExtractor();
  const snapshot = snapshotFor(store.plan(JSON.parse(readFileSync(inputPath, "utf8")), extractor.version));
  const key = runKey(snapshot);
  const mount = persistSnapshot(db, key, snapshot);
  const template = `duya-dreaming-v1-${digest(isolatedSpec(worker)).slice(0, 24)}`;
  const data = sealResult(key, snapshot.windows.map(window => ({
    window_digest: windowDigest(window), drafts: runExtractor(extractor, window),
  })));
  const premature = await compile(`
    import {connectHarness} from "@duya-ai/harness-sdk";
    const k = await connectHarness();
    try {
      const b = await k.bootstrap(); const m = await k.receive({timeoutMs:5000});
      await k.commit({expectedCheckpointSeq:b.checkpoint?.cp_seq??0,ackedSeqs:[m.seq],headEntryId:"e_dream_premature",
        appendEntries:[{entry_id:"e_dream_premature",kind:${JSON.stringify(CANDIDATE_KIND)},data:${JSON.stringify(data)}}]});
      await k.receive({timeoutMs:20000});
    } finally { await k.close(); }
  `);
  try {
    store.reserveRun(key, socket, process.pid);
    await client.harnesses.register(template, isolatedSpec(premature));
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: template }, grants: [dreamingGrant()],
      mounts: [{ virtual_path: SNAPSHOT_MOUNT, host_path: mount, mode: "read_only" }],
      correlation_id: key, idempotency_key: key, metadata: { dream_run_key: key },
    });
    store.advanceRun(key, "PREPARING", "SPAWNED", { actorId: actor_id });
    await client.channels.send({ actor_id, idempotency_key: key, priority: "normal", payload: { run_key: key } });
    store.advanceRun(key, "SPAWNED", "DISPATCHED");
    await until(() => client.actors.entries({ actor_id }), packet => packet.entries.length === 1, "premature candidate");
    await client.actors.kill(actor_id, "test: external cancellation");
    await until(() => client.actors.get(actor_id), r => r.actor.status === "TERMINATED", "externally killed worker");
    const result = invoke(db, ["run", inputPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /did not finish with a terminal commit/);
    assert.equal(sql(db, "SELECT COUNT(*) AS n FROM candidates")[0].n, 0);
    assert.equal(store.show().head_version, 0);
  } finally { store.close(); }
});

test("isolated worker resumes at the next window after SIGKILL following a durable checkpoint", { timeout: 30_000 }, async () => {
  const db = join(dir, "mid-window.sqlite");
  const extractor = new DeterministicExtractor();
  const store = new MemoryStore(db, project);
  const input = JSON.parse(readFileSync(fixture("pitfall"), "utf8"));
  for (const name of ["convention", "status-after"]) {
    input.sessions.push(...JSON.parse(readFileSync(fixture(name), "utf8")).sessions);
  }
  try {
    const snapshot = snapshotFor(store.plan(input, extractor.version));
    assert.equal(snapshot.windows.length, 3);
    const key = runKey(snapshot);
    const mount = persistSnapshot(db, key, snapshot);
    // Instrument the actual worker source only in this test bundle. No production fault switch.
    const workerPath = join(root, "agents/dreaming/src/kernel-worker.mts");
    const source = readFileSync(workerPath, "utf8");
    const hook = 'events: [{ event_type: "dreaming.window_done", payload: { next: state.next } }] })).cp_seq;';
    assert.equal(source.split(hook).length, 2, "checkpoint hook found exactly once");
    const faulted = await compile(source.replace(hook, hook + '\n      if (state.next === 1) process.kill(process.pid, "SIGKILL");'), dirname(workerPath));
    const { actor_id, entry } = await spawnFixture("dream-mid-window-probe", faulted, mount, key);
    const actor = (await client.actors.get(actor_id)).actor;
    assert.ok(actor.lease_epoch >= 2, "a replacement process acquired a new lease");
    const progress = [];
    const watch = await client.journal.watch({ actor_id, from_seq: 0, include_ephemeral: false }, {
      onEvent: event => progress.push(event),
    });
    try {
      await until(() => progress, events => events.some(event => event.event_type === "ACTOR_TERMINATED"), "completed worker journal");
      const windows = progress.filter(event => event.event_type === "dreaming.window_done");
      assert.deepEqual(windows.map(event => event.payload.next), [1, 2, 3]);
      assert.ok(windows[0].epoch < windows[1].epoch, "window 1 committed before the worker restarted");
      assert.equal(windows[1].epoch, windows[2].epoch);
      assert.deepEqual(acceptEntries(actor.status, [entry], key, snapshot.windows), snapshot.windows.map(window => ({
        window_digest: windowDigest(window), drafts: runExtractor(extractor, window),
      })));
    } finally { await watch.unwatch(); }
  } finally { store.close(); }
});

test("Coding memory tools cross real Kernel grants into a scoped provider, draft capture and revoked readback", {timeout:35000},async()=>{
  const {MEMORY_RESOURCE,MEMORY_PREFIX,startMemoryProvider}=await import("@duya/agent-dreaming/provider");
  const {logicalId}=await import("@duya/agent-dreaming/model");
  const host=mkdtempSync(join(dir,"memory-provider-"));
  const store=new MemoryStore(join(host,"memory.sqlite"),project);
  const evidence=JSON.parse(readFileSync(fixture("pitfall"),"utf8"));
  const bindings=new Map();
  const providerSock=join(host,"p.sock");
  const provider=await startMemoryProvider(providerSock,bindings);
  const name="memory-coding-provider-fixture";
  const script=await compile(`
    import { connectHarness } from "@duya-ai/harness-sdk";
    import { createMemoryTools } from "./agents/coding/src/engine/tools/memory.ts";
    const kernel=await connectHarness();
    try{
      const b=await kernel.bootstrap();
      const m=await kernel.receive({timeoutMs:10000});
      const tools=createMemoryTools();
      const call=async (name,input)=>await tools.find(t=>t.definition.name===name).execute(input,
        {kernel,idempotencyKey:"memory-test-"+name});
      const trace=await call("memory_trace",{query:"socket"});
      const row=trace.output?.[0];
      const proposal=row?await call("memory_propose",{session_id:row.session_id,entry_id:row.entry_id,
        quote:row.text,key:"foreground.readiness",category:"pitfall",value:"Check readiness before proceeding."}):null;
      const wiki=await call("memory_wiki",{query:"readiness"});
      const read=await call("memory_note",{entry_id:${JSON.stringify(logicalId("foreground.readiness"))}});
      const ids="e_"+crypto.randomUUID();
      await kernel.commit({expectedCheckpointSeq:b.checkpoint?.cp_seq??0,ackedSeqs:[m.seq],headEntryId:ids,
        appendEntries:[{entry_id:ids,kind:"test.memory-provider",data:{trace:trace.ok,proposal,wiki:wiki.ok,read}}],terminal:true});
    }finally{await kernel.close();}
  `);
  const resourceGrant={resource_pattern:MEMORY_RESOURCE,actions:["trace","propose","wiki","note"],policy:"allow",constraints:{},expires_at_ms:null};
  try{
    await client.resources.registerProvider({prefix:MEMORY_PREFIX,endpoint:{type:"unix_socket",path:providerSock},descriptors:provider.descriptors});
    await client.harnesses.register(name,isolatedSpec(script));
    let seq=0;
    async function run(allowed){
      const runKey="memory-provider-test-"+(++seq);
      const {actor_id}=await client.actors.spawn({harness_spec:{type:"template",name},mounts:[],grants:[resourceGrant],
        correlation_id:runKey,idempotency_key:runKey,metadata:{test:"memory-provider"}});
      if(allowed)bindings.set(actor_id,{store,readEvidence:()=>evidence,allowProposal:true});
      await client.channels.send({actor_id,priority:"normal",idempotency_key:runKey,payload:{}});
      const {actor}=await until(()=>client.actors.get(actor_id),r=>["TERMINATED","FAILED"].includes(r.actor.status),"memory tool fixture");
      assert.equal(actor.status,"TERMINATED",diagnostics);
      const {entries}=await client.actors.entries({actor_id,after_seq:0,limit:5});
      return entries[0].data;
    }
    const denied=await run(false);
    assert.equal(denied.trace,false);
    assert.equal(denied.wiki,false);
    const first=await run(true);
    assert.equal(first.trace,true);
    assert.equal(first.proposal.ok,true,JSON.stringify(first));
    assert.equal(first.read.output,null);
    const c=store.review(first.proposal.output.candidate_id);
    store.publish(c);
    const second=await run(true);
    assert.match(second.read.output.note.value,/readiness/);
    store.revokeSource({session_id:"pitfall",entry_id:"finding"});
    const last=await run(true);
    assert.equal(last.read.output,null);
    assert.equal(last.proposal,null);
  }finally{
    await client.resources.unregisterProvider(MEMORY_PREFIX).catch(()=>{});
    await provider.close();
    store.close();
  }
});

test("isolated Dreaming actor invokes a Kernel model profile, reads the shared provider and commits only a receipt", {timeout:35000},async()=>{
  const {createServer}=await import("node:net");
  const {runReflectionActor}=await import("@duya/agent-dreaming/reflect-runtime");
  const host=mkdtempSync(join(dir,"reflect-"));
  const store=new MemoryStore(join(host,"state.sqlite"),project);
  const evidence=JSON.parse(readFileSync(fixture("pitfall"),"utf8"));
  const text=evidence.sessions[0].segments[0].turns[0].entries[0].text;
  delete evidence.sessions[0].segments[0].turns[0].entries[0].observation;
  const evidenceRef={session_id:"pitfall",entry_id:"finding"};
  const steps=[{action:"read",...evidenceRef},{action:"finish",claims:[{
    kind:"note",key:"test.autonomous",category:"pitfall",value:"Only proceed after verifying socket readiness.",
    evidence:[{...evidenceRef,quote:text}],related_keys:[],checks:null
  }]}];
  const calls=[];
  let revokeOnRequest=false;
  const server=createServer(conn=>{
    let buf="";
    conn.on("error",()=>{});
    conn.on("data",bytes=>{
      buf+=bytes.toString();
      if(!buf.includes("\n"))return;
      const f=JSON.parse(buf.split("\n")[0]);calls.push(f.payload);
      if(revokeOnRequest) store.revokeSource(evidenceRef);
      const output={content:[{type:"text",text:JSON.stringify(steps.shift())}]};
      conn.end(JSON.stringify({frame:"reply",id:f.id,ok:true,result:{output}})+"\n");
    });
  });
  const mp=join(host,"m.sock"), model="/models/reflect-test";
  await new Promise((ok,err)=>{server.once("error",err);server.listen(mp,ok);});
  try{
    await client.resources.registerProvider({prefix:model+"/",endpoint:{type:"unix_socket",path:mp},descriptors:[
      {resource:model,action:"complete",args_schema:{type:"object"},result_schema:null,side_effect:false,fast_path:true,description:"Deterministic reflection model fixture"},
    ]});
    const bundle=readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/reflect-worker-bundle")),"utf8");
    const out=await runReflectionActor(client,store,evidence,{profile:"reflect-test",bundle,timeoutMs:18000});
    assert.equal(calls.length,2);
    assert.equal(calls[0].actor_id,out.actor_id);
    assert.match(JSON.stringify(calls[1].args.messages),/wait for socket readiness/i);
    assert.deepEqual(store.show().entries,[]);
    const entries=await client.actors.entries({actor_id:out.actor_id,limit:5,after_seq:0});
    assert.deepEqual(entries.entries[0].data,{candidate_id:out.candidate_id});
    assert(!JSON.stringify(entries.entries).includes(text));
    store.publish(store.review(out.candidate_id));
    assert.equal(store.show().entries[0].key,"test.autonomous");

    // Revocation commits while a model reply is in flight. The read must not
    // return the stale text, and there must be no subsequent model request.
    steps.push({action:"read",...evidenceRef});
    calls.length=0;
    revokeOnRequest=true;
    await assert.rejects(runReflectionActor(client,store,evidence,{profile:"reflect-test",bundle,timeoutMs:6000}),
      /Reflection evidence revoked/);
    assert.equal(calls.length,1);
    assert(!JSON.stringify(calls[0].args.messages).includes(text));
    assert.deepEqual(store.show().entries,[]);
  }finally{
    await client.resources.unregisterProvider(model+"/").catch(()=>{});
    await new Promise(ok=>server.close(ok));
    store.close();
  }
});

test("reflection resumes from reference-only steps and stages exactly once after a crash", {timeout:35000},async()=>{
  const {createServer}=await import("node:net");
  const {runReflectionActor}=await import("@duya/agent-dreaming/reflect-runtime");
  const host=mkdtempSync(join(dir,"reflection-resume-"));
  const db=join(host,"db");
  const store=new MemoryStore(db,project);
  const evidence=JSON.parse(readFileSync(fixture("pitfall"),"utf8"));
  const source=evidence.sessions[0];
  const entry=source.segments[0].turns[0].entries[0];
  const ref={session_id:source.session_id,entry_id:entry.entry_id};
  const steps=[
    {action:"read",...ref},
    {action:"finish",claims:[{kind:"note",category:"pitfall",key:"test.reflection.restart",value:"Read source before proposing.",evidence:[{...ref,quote:entry.text.slice(0,30)}],related_keys:[],checks:null}]},
  ];
  const calls=[];
  const server=createServer(conn=>{
    let buf="";
    conn.on("error",()=>{});
    conn.on("data",part=>{
      buf+=part;
      if(!buf.includes("\n"))return;
      const req=JSON.parse(buf.split("\n")[0]);calls.push(req.payload);
      const output={content:[{type:"text",text:JSON.stringify(steps.shift()??{action:"unexpected-repeat"})}]};
      conn.end(JSON.stringify({frame:"reply",id:req.id,ok:true,result:{output}})+"\n");
    });
  });
  const model="/models/reflect-crash-test", socket=join(host,"model.sock");
  await new Promise((ok,err)=>{server.once("error",err);server.listen(socket,ok);});
  try{
    await client.resources.registerProvider({prefix:model+"/",endpoint:{type:"unix_socket",path:socket},descriptors:[
      {resource:model,action:"complete",args_schema:{type:"object"},result_schema:null,side_effect:false,fast_path:true,description:"Scripted crash test"},
    ]});
    const workerPath=join(root,"agents/dreaming/src/runtime/reflect-worker.mts");
    const original=readFileSync(workerPath,"utf8");
    const stepCommit='events:[{event_type:"dreaming.reflection.step",payload:{next:state.steps.length}}]})).cp_seq;';
    const stageResult='return receipt(fields(result.output,"staging receipt").candidate_id);';
    assert.equal(original.split(stepCommit).length,2);
    assert.equal(original.split(stageResult).length,2);
    const faulted=await compile(original.replace(stepCommit,stepCommit+'\nif(state.steps.length===1)process.kill(process.pid,"SIGKILL");')
      .replace(stageResult,'process.kill(process.pid,"SIGKILL");'+stageResult),dirname(workerPath));
    const result=await runReflectionActor(client,store,evidence,{profile:"reflect-crash-test",bundle:faulted,timeoutMs:24000});
    assert.equal(calls.length,2,"no completed model step replayed");
    assert.match(JSON.stringify(calls[1].args.messages),new RegExp(entry.text.slice(0,17),"i"));
    const {actor}=await client.actors.get(result.actor_id);
    assert(actor.lease_epoch>=3,"both crashed worker processes were replaced");
    const rows=(await client.actors.entries({actor_id:result.actor_id,limit:5,after_seq:0})).entries;
    assert.equal(rows.length,1);
    assert.deepEqual(rows[0].data,{candidate_id:result.candidate_id});
    const kernelDb=new DatabaseSync(join(dir,"kernel","kernel.db"),{readOnly:true});
    try{
      const checkpoints=kernelDb.prepare("SELECT encoding,control_state_bytes FROM checkpoints WHERE actor_id=? ORDER BY cp_seq")
        .all(result.actor_id);
      const bodies=checkpoints.map(row=>{
        assert.equal(row.encoding,"raw","short fixture checkpoint must fit without compression");
        const body=Buffer.from(row.control_state_bytes).toString("utf8");
        assert(!body.includes(entry.text));
        assert(!body.includes("Read source before proposing."));
        return JSON.parse(body);
      });
      const completed=bodies.find(body=>body.steps?.length===1);
      assert.deepEqual(completed.steps,[{kind:"read",ref,hash:digest({...ref,text:entry.text})}]);
    }finally{kernelDb.close();}
    const verify=new DatabaseSync(db);
    try{
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM reflection_staged").get().n,1);
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM candidates").get().n,1);
    }finally{verify.close();}
    assert.deepEqual(store.show().entries,[],"stage is not publication");
  }finally{
    await client.resources.unregisterProvider(model+"/").catch(()=>{});
    await new Promise(ok=>server.close(ok));
    store.close();
  }
});

test("shipping CLI rebinds the same reflection after its controller is killed", {timeout:35000},async()=>{
  const {createServer}=await import("node:net");
  const host=mkdtempSync(join(dir,"reflection-controller-"));
  const db=join(host,"db");
  const evidence=JSON.parse(readFileSync(fixture("pitfall"),"utf8"));
  const source=evidence.sessions[0], entry=source.segments[0].turns[0].entries[0];
  const ref={session_id:source.session_id,entry_id:entry.entry_id};
  const hits=[];
  let pending;
  function reply(conn,req,action){
    conn.end(JSON.stringify({frame:"reply",id:req.id,ok:true,result:{output:{content:[{type:"text",text:JSON.stringify(action)}]}}})+"\n");
  }
  const server=createServer(conn=>{
    let buf="";
    conn.on("error",()=>{});
    conn.on("data",part=>{
      buf+=part;
      if(!buf.includes("\n"))return;
      const req=JSON.parse(buf.split("\n")[0]);hits.push(req.payload);
      if(hits.length===1)reply(conn,req,{action:"read",...ref});
      else pending=()=>reply(conn,req,{action:"finish",claims:[{kind:"note",category:"pitfall",
        key:"test.rebound",value:"Rebound controller validated source.",evidence:[{...ref,quote:entry.text}],related_keys:[],checks:null}]});
    });
  });
  const model="/models/reflect-controller-test", modelSocket=join(host,"model.sock");
  await new Promise((ok,err)=>{server.once("error",err);server.listen(modelSocket,ok);});
  const args=["memory","--json","--project",project,"--db",db,"--kernel-socket",socket,
    "reflect",fixture("pitfall"),"reflect-controller-test"];
  const run=extra=>{
    const child=spawn(process.execPath,[cli,...args,...extra],{stdio:["ignore","pipe","pipe"],
      env:{PATH:process.env.PATH??"/usr/bin:/bin",HOME:dir}});
    const output={stdout:"",stderr:""};
    child.stdout.on("data",b=>{output.stdout+=b;});
    child.stderr.on("data",b=>{output.stderr+=b;});
    const exited=new Promise(ok=>child.once("close",(code,signal)=>ok({code,signal,...output})));
    return {child,output,exited};
  };
  const started=[];
  try{
    await client.resources.registerProvider({prefix:model+"/",endpoint:{type:"unix_socket",path:modelSocket},descriptors:[
      {resource:model,action:"complete",args_schema:{type:"object"},result_schema:null,side_effect:false,fast_path:true,description:"Scripted rebind test"},
    ]});
    const first=run([]); started.push(first);
    const actorId=await until(()=>first.output.stderr.match(/Reflection Actor: (act_[a-zA-Z0-9]+)/)?.[1],Boolean,"first controller Actor");
    await until(()=>pending,Boolean,"second model step in flight");
    const duplicate=run(["--resume-reflection",actorId]);started.push(duplicate);
    const active=await duplicate.exited;
    assert.notEqual(active.code,0);
    assert.match(active.stderr,/active controller/);
    first.child.kill("SIGKILL");
    assert.equal((await first.exited).signal,"SIGKILL");
    const invalid=run(["different goal","--resume-reflection",actorId]); started.push(invalid);
    const denied=await invalid.exited;
    assert.notEqual(denied.code,0);
    assert.match(denied.stderr,/binding changed/);
    const second=run(["--resume-reflection",actorId]); started.push(second);
    await until(()=>second.output.stderr.includes(actorId)||second.child.exitCode!==null,Boolean,"replacement controller rebind");
    assert(second.output.stderr.includes(actorId),second.output.stderr);
    pending();
    const completed=await second.exited;
    assert.equal(completed.code,0,completed.stderr);
    assert.equal(JSON.parse(completed.stdout).actor_id,actorId);
    assert.equal(hits.length,2,"only original model calls");
    const store=new MemoryStore(db,project);
    try{
      assert.equal(store.review(JSON.parse(completed.stdout).candidate_id).changes[0].entry.key,"test.rebound");
      assert.deepEqual(store.show().entries,[]);
    }finally{store.close();}
  }finally{
    for(const process of started) if(process.child.exitCode===null&&process.child.signalCode===null)process.child.kill("SIGTERM");
    await client.resources.unregisterProvider(model+"/").catch(()=>{});
    server.closeAllConnections?.();
    await new Promise(ok=>server.close(ok));
  }
});

test("optional real local model can reflect over an unannotated transcript through Kernel",{
  timeout:120000,skip:process.env.DUYA_DREAMING_REAL_MODEL!=="1"
},async()=>{
  const {startModelProviderServer}=await import("@duya/ai/provider");
  const {runReflectionActor}=await import("@duya/agent-dreaming/reflect-runtime");
  const host=mkdtempSync(join(dir,"real-reflect-"));
  const store=new MemoryStore(join(host,"db"),project);
  const evidence=JSON.parse(readFileSync(fixture("pitfall"),"utf8"));
  delete evidence.sessions[0].segments[0].turns[0].entries[0].observation;
  const model="qwen4-35b-a3b-compact",profile="reflect-local",p=join(host,"model.sock");
  const requestUsage=[], statuses=[];
  const modelServer=await startModelProviderServer({socketPath:p,profiles:[{
    id:profile,protocol:"openai",upstreamModel:model,baseUrl:"http://127.0.0.1:18876/v1",apiKey:"local-fixture"
  }],fetchImpl:async(_url,init)=>{
    const request=JSON.parse(String(init.body));
    const res=await fetch("http://127.0.0.1:18876/v1/chat/completions",{method:"POST",
      headers:{"content-type":"application/json"},signal:init.signal,redirect:"error",body:JSON.stringify({
        model:request.model,messages:request.messages,temperature:0,max_tokens:1024,stream:false,
        chat_template_kwargs:{enable_thinking:false},response_format:{type:"json_schema",json_schema:{name:"reflection",strict:true,schema:{
          type:"object",properties:{action:{type:"string",enum:["read","finish","search","notes"]},session_id:{type:"string"},
          entry_id:{type:"string"},query:{type:"string"},claims:{type:"array",items:{type:"object"}}},
          required:["action"],additionalProperties:false,
        }}},
      })});
    statuses.push(res.status);
    if(res.ok)requestUsage.push((await res.clone().json()).usage??null);
    return res;
  }});
  try{
    await client.resources.registerProvider({prefix:"/models/",endpoint:{type:"unix_socket",path:p},descriptors:modelServer.descriptors()});
    const bundle=readFileSync(new URL(import.meta.resolve("@duya/agent-dreaming/reflect-worker-bundle")),"utf8");
    const result=await runReflectionActor(client,store,evidence,{bundle,profile,timeoutMs:90000,
      goal:'Read session_id "pitfall", entry_id "finding" first. Then propose one new pitfall under key test.socket, grounded by an exact quote. Use JSON actions, do not send markdown.'});
    assert(result.changes.some(c=>c.type==="add"&&c.entry.evidence_refs.some(r=>r.entry_id==="finding")));
    assert.deepEqual(store.show().entries,[]);
    store.publish(store.review(result.candidate_id));
    console.log(JSON.stringify({real_model:model,requests:requestUsage.length,total_tokens:requestUsage.reduce((s,r)=>s+(r?.total_tokens??0),0)}));
  }catch(e){
    throw new Error(`${e.message}; synthetic local model HTTP statuses: ${statuses.join(",")||"no upstream requests"}`,{cause:e});
  }finally{
    await client.resources.unregisterProvider("/models/").catch(()=>{});
    await modelServer.close();store.close();
  }
});
