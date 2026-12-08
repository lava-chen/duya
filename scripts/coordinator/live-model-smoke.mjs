#!/usr/bin/env node
// Opt-in: sends only synthetic prompts and a temporary marker file to a configured provider.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createLocalWorkspaceBinding } from "@duya/client";
import { createHostModelRuntime, defaultDataDir, resolvePersistedModelProfile } from "@duya/client/host";
import { buildAgentSessionGrants, resolveContractBindings } from "@duya/plugin";
import { discoverPluginsInDir } from "@duya/plugin/node";
import { preparePluginDev } from "../../apps/desktop/scripts/prepare-plugin-dev.mjs";

const profileId = process.argv[2];
const withWorker = process.argv.includes("--worker");
if (!profileId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(profileId)) {
  process.stderr.write("Usage: node scripts/coordinator/live-model-smoke.mjs <configured-profile-id> [--worker]\n");
  process.exit(2);
}
const source = defaultDataDir();
const profile = resolvePersistedModelProfile(source, profileId);
if (!profile) {
  process.stderr.write("Configured profile not found. No requests were sent.\n");
  process.exit(2);
}
const scratch = await mkdtemp(join(tmpdir(),"duya-coordinator-live-"));
const folder = join(scratch,"project");
const marker = `fixture-${randomBytes(5).toString("hex")}`;
const docsMarker = "Synthetic research checklist";
let host;
const observed=[];
try {
  await mkdir(folder);
  await writeFile(join(folder,"README.md"),`# Isolated fixture\nActual check value: ${marker}\n`);
  host=await preparePluginDev({
    dataDir:join(scratch,"kernel"),socketPath:join(scratch,"kernel.sock"),ephemeral:true,
    profiles:[{...profile,id:"default"}],runtime:createHostModelRuntime(source),mcpServers:[],
  });
  const plugins=["coordinator",...(withWorker?["coding"]:[])].flatMap(name=>
    discoverPluginsInDir(new URL(`../../agents/${name}`,import.meta.url).pathname,"bundled").plugins);
  const manifest=plugins.find(item=>item.manifest.id==="builtin:duya-coordinator").manifest;
  const plan=resolveContractBindings({plugins}).plan;
  // No process, network-extension, or write authority. Spawn is opt-in, limited to the Worker contract.
  const grants=buildAgentSessionGrants(manifest,plan).filter(g=>g.resource_pattern==="/models/default"||g.resource_pattern==="/fs"||
    (withWorker&&(g.resource_pattern==="/actors"||g.resource_pattern==="/actors/*")))
    .map(g=>g.resource_pattern==="/fs"?{...g,actions:["read","readdir","stat"]}:g);
  const {actor_id}=await host.sessions.createSession({
    harnessSpec:{type:"template",name:"duya-coordinator"},protocol:"duya.coordinator/v1",
    environment:createLocalWorkspaceBinding(folder),
    mounts:[{virtual_path:"/workspace",host_path:folder,mode:"read_only"}],
    grants,budget:{max_input_tokens:90000,max_output_tokens:12000,max_invocations:36,max_wall_time_ms:180000},
  });
  await host.client.journal.watch({actor_id,from_seq:0,include_children:false},{onEvent:event=>observed.push(event)});
  const phases = () => observed.filter(event=>event.event_type==="coordinator.reply");
  async function send(id,text,accept){
    const before=Math.max(0,...observed.map(event=>event.seq));
    await host.client.channels.send({actor_id,idempotency_key:id,priority:"normal",payload:{kind:"project.message",text}});
    const deadline=Date.now()+45_000;
    while(Date.now()<deadline) {
      const reply=phases().find(event=>event.seq>before&&accept(String(event.payload?.message??"")));
      if(reply)return;
      if(phases().some(event=>event.seq>before && /^The model (call failed|ended without)/.test(String(event.payload?.message??"")))) {
        throw new Error(`[${id}] configured model request failed`);
      }
      await sleep(250);
    }
    const {actor} = await host.client.actors.get(actor_id);
    const {entries} = await host.client.actors.entries({actor_id,limit:50});
    const shape = entries.flatMap(entry => entry.kind === "coordinator.model_message"
      ? [{role:entry.data.role, blocks:entry.data.content.map(block => block.type === "tool_use"
        ? `tool:${block.name}` : block.type)}] : []);
    process.stderr.write(JSON.stringify({actorStatus:actor.status,checkpoints:actor.latest_cp_seq,
      visibleReplies:phases().length,eventTypes:[...new Set(observed.map(e=>e.event_type))],messageShape:shape}) + "\n");
    throw new Error(`[${id}] timed out waiting for a matching visible reply`);
  }
  await send("plain","This is a synthetic test. Answer with exactly COORD-LIVE-OK. Do not create tasks or agents.",text=>text.includes("COORD-LIVE-OK"));
  assert(!observed.some(event=>event.event_type==="coordinator.task.updated"||event.event_type==="coordinator.agent.updated"));
  process.stdout.write("[plain] real model replied without creating tasks or agents\n");
  await send("repo","Read README.md in this project with a workspace tool and tell me its exact check value. Do not write files or create any agents or tasks.",text=>text.includes(marker));
  assert(!observed.some(event=>event.event_type==="coordinator.task.updated"||event.event_type==="coordinator.agent.updated"));
  process.stdout.write("[read] real model found an undisclosed marker in the mounted temporary workspace\n");
  await send("track",`Make exactly one independent task titled "${docsMarker}" with high priority and no Agent, then confirm the task title. Do not spawn any Agents.`,text=>text.includes(docsMarker));
  const tasks=observed.filter(event=>event.event_type==="coordinator.task.updated");
  assert.equal(tasks.length,1,"exactly one tracker update is expected");
  assert.equal(tasks[0].payload.task.title,docsMarker);
  assert.equal(tasks[0].payload.task.priority,"high");
  assert.deepEqual(tasks[0].payload.task.agentIds,[]);
  assert(!observed.some(event=>event.event_type==="coordinator.agent.updated"));
  process.stdout.write("[tracker] real model created one high-priority task with no Agent binding\n");
  if(withWorker) {
    const other = `worker-${randomBytes(5).toString("hex")}`;
    await writeFile(join(folder,"SECOND.md"),`# Isolated Worker fixture\nActual check value: ${other}\n`);
    await send("worker",
      "For this synthetic test, delegate reading SECOND.md to exactly one reusable read-only Worker using the explicit configured model profile default. Do not read it yourself, create additional Tasks, or invite more Agents. Give me its exact check value once it reports. You can park while the Worker runs.",
      text=>text.includes(other));
    const rows=observed.filter(event=>event.event_type==="coordinator.agent.updated");
    const worker = rows[0]?.payload.agent;
    assert(worker && worker.modelProfile==="default" && worker.mode==="worker");
    assert.equal(new Set(rows.map(event=>event.payload.agent.id)).size,1);
    assert(observed.some(event=>event.event_type==="coordinator.worker.message" && event.payload?.actor_id===worker.id &&
      String(event.payload.message??"").includes(other)));
    assert.equal(observed.filter(event=>event.event_type==="coordinator.task.updated").length,1);
    process.stdout.write("[worker] real model delegated to the pinned Worker, then integrated its undisclosed result without creating a task\n");
  }
} catch(error) {
  const reason = error instanceof Error && /^\[(plain|repo|track|worker)\]/.test(error.message) ? error.message
    : (error?.code === "ERR_ASSERTION" ? "A behavioral assertion failed." : "The live fixture could not start or complete.");
  process.stderr.write(`Live Coordinator acceptance failed: ${reason}\n`);
  process.exitCode=1;
} finally {
  await host?.dispose();
  await rm(scratch,{recursive:true,force:true});
}
