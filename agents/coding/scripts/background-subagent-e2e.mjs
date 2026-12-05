import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const { ensureLocalHost } = await import(root + "/packages/client/dist/host/index.js");
const { createLocalWorkspaceBinding } = await import(root + "/packages/client/dist/core/index.js");
const { buildCodingGrants } = await import(root + "/agents/coding/dist/permissions.js");
const { resolveCodingAgentHarness } = await import(root + "/agents/coding/dist/registration.js");
const { codingPresentation } = await import(root + "/agents/coding/dist/presentation/index.js");

const directory = await mkdtemp(join(tmpdir(), "duya-background-subagent-"));
const workspace = join(directory, "workspace");
const socket = join(directory, "kernel.sock");
const kernel = spawn(process.env.DUYA_KERNEL_BIN ?? join(root, "kernel/target/debug/duya-kerneld"),
  ["serve", "--data-dir", directory, "--socket", socket], { stdio: ["ignore", "ignore", "pipe"] });
let logs = "";
kernel.stderr.on("data", data => { logs = (logs + data).slice(-8000); });
const clients = new Set();
const calls = new Map();
const releaseExplorer = new Map();
let host;

function messageText(content) {
  return typeof content === "string" ? content : content?.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";
}
function streamReply(id, content, tool) {
  const chunk = (delta, finish_reason) => ({ id, object: "chat.completion.chunk", created: 1, model: "fixture-model",
    choices: [{ index: 0, delta, finish_reason }] });
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id,
    type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] }
    : { role: "assistant", content };
  return new Response([chunk(delta, null), chunk({}, tool ? "tool_calls" : "stop")]
    .map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
}
async function until(read, match, label) {
  let last;
  for (let attempt = 0; attempt < 240; attempt++) {
    try {
      last = await read();
      if (match(last)) return last;
    } catch (error) { last = String(error); }
    await delay(75);
  }
  throw new Error(label + ": " + JSON.stringify(last)?.slice(-6500) + "\n" + logs);
}
const known = new Set(["review_repo", "cancel_repo", "review_explorer", "cancel_explorer"]);
const bash = scenario => [
  "set -eu",
  `printf 'started\\n' >> ${scenario}.launches`,
  "printf 'SDK regression started\\n'",
  `while [ ! -f ${scenario}.release ]; do sleep 0.1; done`,
  "node --test test/tree.test.mjs",
  `printf 'finished\\n' > ${scenario}.complete`,
].join("; ");

try {
  // Real repository sources and Node test suite, on a disposable mount.
  await mkdir(join(workspace, "test"), { recursive: true });
  for (const file of ["tree.mjs", "observe.mjs", "test/tree.test.mjs"]) {
    await copyFile(join(root, "sdk/typescript/packages/client-sdk", file), join(workspace, file));
  }
  await until(() => stat(socket), Boolean, "Kernel listening");
  host = await ensureLocalHost({
    dataDir: directory, ephemeral: true, harnesses: [resolveCodingAgentHarness()],
    profiles: [{ id: "default", protocol: "openai", upstreamModel: "fixture-model", apiKey: "fixture-only" }],
    fetchImpl: async (_url, init) => {
      const { messages, tools } = JSON.parse(init.body);
      const scenarioIn = content => [...known].find(name => messageText(content).includes(name + ": "));
      const userIndex = messages.findLastIndex(message => message.role === "user" && scenarioIn(message.content));
      const prompt = messageText(messages[userIndex]?.content);
      const scenario = scenarioIn(prompt);
      assert.ok(scenario, prompt);
      const count = (calls.get(scenario) ?? 0) + 1;
      calls.set(scenario, count);
      const replies = messages.slice(userIndex + 1).filter(message => message.role === "tool");
      const call = (name, input) => streamReply(`${scenario}_${count}`, null, { name, input });
      const say = content => streamReply(`${scenario}_${count}`, content);
      if (scenario.endsWith("_explorer")) {
        assert.ok(!tools.some(tool => ["bash", "write", "edit", "spawn_agent"].includes(tool.function.name)));
        if (!replies.length) return call("read", { path: "/workspace/tree.mjs" });
        assert.match(messageText(replies[0].content), /observeActorTree/);
        await new Promise(resolve => releaseExplorer.set(scenario, resolve));
        return say(JSON.stringify({ summary: "Actor tree reconciles on reconnect.", changed_files: [],
          verification: ["Reviewed observeActorTree in tree.mjs"], artifacts: [], open_questions: [] }));
      }
      if (replies.length === 0) return call("bash", { command: bash(scenario), timeoutMs: 35000 });
      if (replies.length === 1) {
        assert.match(messageText(replies[0].content), /"detached":\s*true/);
        return call("spawn_agent", { prompt: scenario.replace("_repo", "_explorer") +
          ": Inspect tree.mjs read-only and summarize how reconnect refreshes actor state.",
        role: "explorer", mode: "one_shot" });
      }
      if (replies.length === 2) {
        const child = JSON.parse(messageText(replies[1].content));
        return call("wait_agent", { mode: "all", targets: [{ child_actor_id: child.child_actor_id, task_id: child.task_id }] });
      }
      assert.equal(scenario, "review_repo", "cancelled parent must not resume");
      assert.equal(replies.length, 3, "one tool result for each call");
      assert.match(messageText(replies[2].content), /Actor tree reconciles on reconnect/);
      assert.ok(!replies.some(message => messageText(message.content).includes("tests 2")),
        "background logs must not get injected in the parent context");
      return say("REPO_REVIEW_COMPLETE");
    },
  });
  const attach = async id => {
    const session = await host.sessions.withPresentation(codingPresentation).openSession(id);
    clients.add(session);
    return session;
  };
  const entries = async id => (await host.client.actors.entries({ actor_id: id, limit: 100 })).entries;
  const inbox = rows => rows.filter(row => row.kind === "coding.inbox.item").map(row => row.data);
  const forTool = (rows, name) => rows.filter(row => row.kind === "conversation.tool_result" && row.data.toolName === name);
  const deadline = async (session, scenario) => {
    await session.send({ kind: "user_msg", content: [{ type: "text", text: scenario +
      ": Run the Client SDK actor-tree regression and delegate an independent read-only code review." }] });
    const actorId = session.actorId;
    const all = await until(() => entries(actorId), rows => inbox(rows).some(item => item.status === "running"), "job started");
    const job = inbox(all).find(item => item.status === "running");
    assert.equal(job.detached, false);
    const logs = await until(() => session.processJobs.read(job.jobId),
      state => state.chunks.some(chunk => chunk.text.includes("SDK regression started")), "first log");
    assert.equal(logs.status, "running");
    await session.processJobs.detach(job.jobId);
    const waiting = await until(() => entries(actorId), rows => rows.some(row =>
      row.kind === "coding.turn_state" && row.data.status === "waiting_for_actors"), "parent waiting on explorer");
    const child = forTool(waiting, "spawn_agent")[0].data.output.child_actor_id;
    assert.deepEqual(forTool(waiting, "bash")[0].data.output, { job_id: job.jobId, status: "running", detached: true });
    await until(() => releaseExplorer.get(scenario.replace("_repo", "_explorer")), Boolean, "explorer read its file");
    return { job, child };
  };
  async function open() {
    const actor = await host.sessions.createSession({
      harnessSpec: { type: "template", name: host.defaultHarnessName },
      protocol: "duya.coding/v1", traits: ["duya.conversation/v1", "duya.interaction/v1", "duya.artifacts/v1"],
      environment: createLocalWorkspaceBinding(workspace, "workspace"),
      mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
      grants: buildCodingGrants("auto-approve"),
    });
    return attach(actor.actor_id);
  }

  const review = await open();
  const { job, child } = await deadline(review, "review_repo");
  await review.close();
  clients.delete(review);
  await writeFile(join(workspace, "review_repo.release"), "");
  const duringWait = await until(() => entries(review.actorId), rows => inbox(rows).some(
    item => item.id === job.id && item.status === "succeeded"), "real SDK tests complete while disconnected");
  assert.equal(calls.get("review_repo"), 3);
  assert.equal(forTool(duringWait, "wait_agent").length, 0);
  const notices = inbox(duringWait).filter(item => item.id === job.id && item.status === "succeeded");
  assert.equal(notices.length, 1);
  assert.match(notices[0].detail, /tests 2/);
  assert.match(notices[0].detail, /pass 2/);
  releaseExplorer.get("review_explorer")();
  const after = await attach(review.actorId);
  const state = await until(() => after.store.getSnapshot(), value =>
    value.turnStatus === "completed" && JSON.stringify(value.entries).includes("REPO_REVIEW_COMPLETE"), "client replay and completion");
  assert.equal(forTool(state.entries, "wait_agent").length, 1);
  assert.equal(inbox(state.entries).filter(item => item.id === job.id && item.status === "succeeded").length, 1);
  assert.equal((await host.client.actors.get(child)).actor.status, "TERMINATED");
  assert.equal(await readFile(join(workspace, "review_repo.launches"), "utf8"), "started\n");
  assert.equal(calls.get("review_repo"), 4);
  console.log("Verified: same-ID detach, real SDK tests, read-only delegation, client reconnect, one receipt and no extra model call.");

  const stop = await open();
  const cancelled = await deadline(stop, "cancel_repo");
  await stop.cancel("integration regression: cancel parent");
  await until(() => stop.store.getSnapshot(), value => value.turnStatus === "cancelled", "parent turn cancellation");
  await until(() => stop.processJobs.read(cancelled.job.jobId), value => value.status === "cancelled", "detached job stops");
  await until(() => host.client.actors.get(cancelled.child), value => value.actor.status === "TERMINATED", "child reclaimed");
  releaseExplorer.get("cancel_explorer")();
  const late = await until(() => entries(stop.actorId), rows => inbox(rows).some(
    item => item.id === cancelled.job.id && item.status === "cancelled"), "late result saved without resuming");
  assert.equal(inbox(late).filter(item => item.id === cancelled.job.id && item.status === "cancelled").length, 1);
  assert.equal(calls.get("cancel_repo"), 3);
  assert.doesNotMatch(JSON.stringify(late), /REPO_REVIEW_COMPLETE/);
  await assert.rejects(stat(join(workspace, "cancel_repo.complete")), { code: "ENOENT" });
  console.log("Verified: cancelling the parent stops its Bash job and child; late completion updates the inbox without a new model turn.");
} finally {
  for (const release of releaseExplorer.values()) release();
  await Promise.allSettled([...clients].map(session => session.close()));
  await host?.dispose();
  if (kernel.exitCode === null && kernel.signalCode === null) { kernel.kill("SIGTERM"); await once(kernel, "exit"); }
  await rm(directory, { recursive: true, force: true });
}
