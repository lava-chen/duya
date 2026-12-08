import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createMarketplaceService, marketplaceSkillMounts } from "../../packages/plugin/dist/node/index.js";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

if (!process.argv[2]) throw new Error("Usage: node scripts/coding/run-marketplace-skill-e2e.mjs <marketplace-v1.json>");
const root = await mkdtemp(join(tmpdir(), "duya-marketplace-skill-"));
const dataDir = join(root, "data");
const workspace = join(root, "workspace");
const socket = join(root, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/coding-marketplace-skill.mjs", import.meta.url));
const kernel = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld", import.meta.url));
let daemon, client, exited, stderr = "";
async function waitFor(read) {
  for (let i = 0; i < 400; i++) {
    const result = await read();
    if (result) return result;
    await delay(25);
  }
  throw new Error("Marketplace skill E2E timed out\n" + stderr);
}
try {
  const market = createMarketplaceService({ dataDir, catalogFile: process.argv[2] });
  const pdf = (await market.list()).find(item => item.id === "duya-official.pdf");
  assert.equal(pdf?.availability, "installable");
  await market.install(pdf.id, pdf.version);
  await mkdir(workspace);
  daemon = spawn(kernel, ["serve", "--data-dir", dataDir, "--socket", socket], { stdio: ["ignore", "ignore", "pipe"] });
  exited = new Promise(resolve => daemon.once("exit", resolve));
  daemon.stderr.on("data", chunk => { stderr += chunk; });
  client = await waitFor(() => connectClient(socket).catch(() => null));
  for (const mode of ["enabled", "disabled"]) {
    if (mode === "disabled") await writeFile(join(dataDir, "plugins.json"), JSON.stringify({ disabled: [pdf.id] }));
    const mounts = await marketplaceSkillMounts(dataDir);
    assert.equal(mounts.length, mode === "enabled" ? 1 : 0);
    assert.ok(mounts.every(mount => mount.mode === "read_only"));
    const harness = "market-coding-" + mode;
    await client.harnesses.register(harness, { type: "command", program: process.execPath, args: [fixture, mode], cwd: null, env: {} });
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: harness }, idempotency_key: harness,
      mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }, ...mounts],
      grants: [
        { resource_pattern: "/fs", actions: ["read", "stat", "readdir", "write"], policy: "allow", constraints: {} },
        { resource_pattern: "/models/default", actions: ["complete"], policy: "allow", constraints: {} },
      ],
    });
    await client.channels.send({ actor_id, payload: { kind: "user_msg", content: [{ type: "text", text: "Find the PDF skill." }] },
      priority: "normal", idempotency_key: "initial" });
    await waitFor(async () => (await client.actors.entries({ actor_id })).entries.some(entry =>
      entry.kind === "conversation.assistant_turn" && entry.data.content.some(block => block.type === "text" &&
        block.text === "market-skill-pass:" + mode))).catch(async error => {
      const state = (await client.actors.entries({ actor_id })).entries.map(entry => ({ kind: entry.kind, data: entry.data }));
      throw new Error(error.message + "\n" + JSON.stringify(state).slice(-7000));
    });
    console.log("PASS Coding Marketplace skill: " + mode);
  }
} finally {
  client?.close();
  daemon?.kill();
  await exited;
  await rm(root, { recursive: true, force: true });
}
