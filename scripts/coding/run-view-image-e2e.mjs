// Build the CLI's dependency graph and local Kernel first. Model responses are scripted.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { connectClient } from "../../sdk/typescript/packages/client-sdk/index.mjs";

const root = await mkdtemp(join(tmpdir(), "duya-view-image-"));
const workspace = join(root, "workspace");
const socket = join(root, "kernel.sock");
const fixture = fileURLToPath(new URL("./fixtures/coding-view-image.mjs", import.meta.url));
const kernelBinary = process.env.DUYA_KERNEL_BIN ?? fileURLToPath(new URL("../../kernel/target/debug/duya-kerneld", import.meta.url));
let daemon, client, exited;
let diagnostics = "";
async function until(label, read) {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value) return value;
    await delay(25);
  }
  throw new Error("Timed out: " + label + "\n" + diagnostics);
}
try {
  await mkdir(workspace);
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGNk0PjAwMDAxMDAgKAAFCwBHofLL1MAAAAASUVORK5CYII=", "base64");
  const outside = join(root, "outside.png");
  await Promise.all([
    writeFile(join(workspace, "figure.bin"), image),
    writeFile(join(workspace, "denied.png"), image),
    writeFile(join(workspace, "third.png"), image),
    writeFile(join(workspace, "large.png"), Buffer.alloc(512 * 1024 + 1)),
    writeFile(outside, image),
    symlink(outside, join(workspace, "outbound.png")),
  ]);
  daemon = spawn(kernelBinary, ["serve", "--data-dir", join(root, "data"), "--socket", socket], { stdio: ["ignore", "ignore", "pipe"] });
  exited = new Promise(resolve => daemon.once("exit", resolve));
  daemon.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  client = await until("daemon startup", () => connectClient(socket).catch(() => null));
  for (const mode of ["basic", "approve", "reject"]) {
    const harness = "coding-view-image-" + mode;
    await client.harnesses.register(harness, { type: "command", program: process.execPath, args: [fixture, mode], cwd: null, env: {} });
    const { actor_id } = await client.actors.spawn({
      harness_spec: { type: "template", name: harness },
      idempotency_key: harness,
      mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_only" }],
      grants: [
        { resource_pattern: "/fs", actions: ["read"], policy: mode === "basic" ? "allow" : "ask", constraints: { path_prefixes: ["/workspace"] } },
        { resource_pattern: "/models/default", actions: ["complete"], policy: "allow", constraints: {} },
      ],
      environment: {
        environment: { kind: "local", id: "local:default" },
        workspace: { roots: [{ path: workspace, mode: "read_only" }], cwd: workspace, alias: "/workspace" },
        profile: "workspace",
        overrides: { deny_read: ["**/denied.png"] },
      },
    });
    await client.channels.send({ actor_id, payload: { kind: "user_msg", content: [{ type: "text", text: "Check the figure." }] }, priority: "normal", idempotency_key: "start" });
    const entries = async () => (await client.actors.entries({ actor_id })).entries;
    if (mode !== "basic") {
      const trap = await until("real image read permission: " + mode, async () => (await client.traps.list(actor_id, "OPEN")).traps[0]);
      assert.equal((await entries()).filter(e => e.kind === "conversation.tool_result").length, 0);
      await (mode === "approve" ? client.traps.approve(trap.trap_id) : client.traps.deny(trap.trap_id));
    }
    await until("vision payload verified: " + mode, async () => (await entries()).some(e =>
      e.kind === "conversation.assistant_turn" && e.data.content.some(b => b.type === "text" && b.text === "view-image-pass:" + mode)));
    const png = (await entries()).filter(e => e.kind === "conversation.tool_result" && e.data.toolCallId === "png");
    assert.equal(png.length, 1);
    assert.equal(png[0].data.ok, mode !== "reject");
    console.log("[PASS] Coding view_image real Kernel: " + mode);
  }
} finally {
  client?.close();
  daemon?.kill();
  await exited;
  await rm(root, { recursive: true, force: true });
}
