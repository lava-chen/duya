import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const coordinator = process.argv.includes("--coordinator");
const root = await mkdtemp(join(tmpdir(), "duya-context-continuity-"));
const socket = join(root, "kernel.sock");
const dataDir = join(root, "data");
const skill = join(root, "skills", "fixture", "SKILL.md");
const prefs = join(root, "prefs", "disabled.json");
const trace = join(root, "wire.jsonl");
const fixture = fileURLToPath(new URL("./fixtures/context-continuity.mjs", import.meta.url));
const kernel = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld", import.meta.url));

let client, daemon, exited, logs = "";
async function until(label, read) {
  for (let i = 0; i < 450; i++) {
    const value = await read();
    if (value) return value;
    await delay(30);
  }
  throw new Error("Timed out: " + label + "\n" + logs.slice(-3000));
}
async function start() {
  daemon = spawn(kernel, ["serve", "--data-dir", dataDir, "--socket", socket], { stdio: ["ignore", "ignore", "pipe"] });
  daemon.stderr.on("data", chunk => { logs += chunk; });
  exited = new Promise(resolve => daemon.once("exit", resolve));
  client = await until("kernel socket", () => connectClient(socket).catch(() => null));
  await client.harnesses.register("context-continuity", { type: "command", program: process.execPath, args: [fixture, trace, coordinator ? "coordinator" : "coding"], cwd: null, env: {} });
}
async function stop() {
  client?.close(); daemon?.kill(); await exited;
  client = undefined; daemon = undefined;
}
async function traceRows() { return (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line)); }
function samePrefix(older, newer) {
  assert.equal(JSON.stringify(older.tools), JSON.stringify(newer.tools));
  assert.equal(older.instructions, newer.instructions);
  for (const [i, item] of older.input.entries()) {
    const expected = JSON.stringify(item);
    const actual = JSON.stringify(newer.input[i]);
    const diff = expected.split("").findIndex((value, offset) => actual?.[offset] !== value);
    assert.ok(expected === actual, `prefix block ${i} diff at ${diff}: ${expected.slice(Math.max(0,diff-26), diff+140)} vs ${actual?.slice(Math.max(0,diff-26), diff+140)}`);
  }
}
try {
  await Promise.all(["workspace", "skills/fixture", "prefs"].map(path => mkdir(join(root, path), { recursive: true })));
  const description = value => `---\nname: fixture\ndescription: ${value}\n---\nFixture Skill\n`;
  await writeFile(skill, description("ORIGINAL_DESCRIPTION"));
  await writeFile(prefs, "[]");
  await start();
  const { actor_id } = await client.actors.spawn({
    harness_spec: { type: "template", name: "context-continuity" },
    idempotency_key: "context-continuity",
    mounts: [
      { virtual_path: "/workspace", host_path: join(root, "workspace"), mode: "read_only" },
      { virtual_path: "/agent/personal-skills", host_path: join(root, "skills"), mode: "read_only" },
      { virtual_path: "/agent/skill-preferences", host_path: join(root, "prefs"), mode: "read_only" },
    ],
    grants: [
      { resource_pattern: "/fs", actions: ["read", "stat", "readdir"], policy: "allow", constraints: {} },
      { resource_pattern: "/models/default", actions: ["complete"], policy: "allow", constraints: {} },
    ],
  });
  const send = (id, payload) => client.channels.send({ actor_id, payload, priority: "normal", idempotency_key: id });
  const entries = async () => (await client.actors.entries({ actor_id })).entries;
  const user = async (n, extra = "") => {
    await send("step-" + n, { kind: "user_msg", content: [{ type: "text", text: "STEP" + n + extra }] });
    await until("done-" + n, async () => (await entries()).find(entry => coordinator
      ? entry.kind === "coordinator.history_reply" && entry.data.text.startsWith("done-" + n)
      : entry.kind === "conversation.assistant_turn" &&
        entry.data.content.some(block => block.type === "text" && block.text === "done-" + n)));
  };
  await user(1, " exact release decision: ORBIT-713");
  if (!coordinator) {
    const a = (await traceRows())[0];
    assert.match(JSON.stringify(a.wire), /ORIGINAL_DESCRIPTION/);
    await writeFile(skill, description("UPDATED_DESCRIPTION"));
    const beforeSecond = (await traceRows()).length;
    await user(2);
    const b = (await traceRows())[beforeSecond];
    samePrefix(a.wire, b.wire);
    assert.match(JSON.stringify(b.wire.input.at(-1)), /UPDATED_DESCRIPTION/);

    // Force a real Kernel/Actor restart before the Skill change is consumed again.
    await stop();
    await start();
    await writeFile(prefs, JSON.stringify(["personal/fixture"]));
    const beforeThird = (await traceRows()).length;
    await user(3);
    const c = (await traceRows())[beforeThird];
    assert.notEqual(c.pid, b.pid);
    samePrefix(b.wire, c.wire);
    assert.match(JSON.stringify(c.wire.input.at(-1)), /unavailable.*fixture/i);
  } else {
    await user(2);
    await user(3);
  }
  await send("manual-compact", { kind: "agent_command", command: "compact", argument: "" });
  const snapshot = await until("real compaction", async () => (await entries()).find(entry => entry.kind === "conversation.compaction"));
  assert.equal(snapshot.data.format, "structured/v1");
  const original = (await entries()).find(entry => entry.kind === "conversation.user_msg" &&
    entry.data.content.some(block => block.type === "text" && block.text.includes("ORBIT-713")));
  if (coordinator) assert.equal(snapshot.data.recallHints[0].entryId, original.entry_id);
  else assert.ok(!snapshot.data.recallHints?.length);
  const beforeFourth = (await traceRows()).length;
  await user(4);
  const d = (await traceRows())[beforeFourth];
  assert.doesNotMatch(JSON.stringify(d.wire.input[0]), /ORIGINAL_DESCRIPTION|UPDATED_DESCRIPTION/);
  await stop();
  await start();
  await user(5);
  const latest = await entries();
  const readIds = latest.filter(e => e.kind === "conversation.assistant_turn")
    .flatMap(e => e.data.content).filter(b => b.type === "tool_use" && /^read-[45]$/u.test(b.id))
    .map(b => b.input.message_id);
  if (coordinator) {
    const reply = latest.find(e => e.kind === "coordinator.history_reply" && e.data.text.includes("ORBIT-713"));
    assert.deepEqual(readIds, [reply.entry_id, reply.entry_id]);
    console.log("PASS real Kernel + Coordinator: archived user text and sent reply, not internal draft, stable read after restart (simulated provider).");
  } else {
    assert.deepEqual(readIds, []);
    console.log("PASS real Kernel + Coding: stable Skill prefix after edits/restart, immediate skill disable, compaction without history tool/hints (simulated provider).");
  }
} catch (error) {
  console.error(logs.slice(-4500));
  throw error;
} finally {
  await stop();
  await rm(root, { recursive: true, force: true });
}
