import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { ensureLocalHost, resolveKerneldBinary, type LocalHostHandle } from "@duya/client/host";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { scopedStoreId } from "@duya/agent-dreaming/scope";

const cli = path.resolve(import.meta.dirname, "../../../dist/index.js");
const suitable = process.platform === "linux" && existsSync("/usr/bin/bwrap") && existsSync(cli) && existsSync(resolveKerneldBinary());
if (!suitable && process.env.DUYA_REQUIRE_MEMORY_HOST_E2E === "1") {
  throw new Error("Memory host E2E requires Linux, bubblewrap, and built CLI/Kernel");
}
const execCli = promisify(execFile);

it.skipIf(!suitable)("mounts opted-in project memory in the actual CLI; fails closed and remounts after restart", async () => {
  const root = await mkdtemp("/var/tmp/duya-memory-host-");
  const dataDir = path.join(root, "host");
  const workspace = path.join(root, "project");
  const unrelated = path.join(root, "other");
  const requests: { tools?: { function?: { name: string } }[]; messages: { role: string; content?: string }[] }[] = [];
  let holdNext: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    try {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString()) as typeof requests[number];
      requests.push(body);
      const hold = holdNext;
      holdNext = undefined;
      if (hold) await hold();
      const found = body.messages.some(m => m.role === "tool");
      const memoryVisible = body.tools?.some(t => t.function?.name === "memory_page") ?? false;
      const tool = !found && memoryVisible;
      const delta = tool
        ? { role: "assistant", tool_calls: [{ index: 0, id: "mem_read", type: "function",
            function: { name: "memory_page", arguments: JSON.stringify({ topic: "team" }) } }] }
        : { role: "assistant", content: "checked" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ index: 0, delta, finish_reason: null },
        { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }]) {
        res.write("data: " + JSON.stringify({ id: "cmpl_mem", object: "chat.completion.chunk", choices: [choice] }) + "\n\n");
      }
      res.end("data: [DONE]\n\n");
    } catch {
      res.writeHead(400).end();
    }
  });
  let host: LocalHostHandle | undefined;
  try {
    await Promise.all([mkdir(workspace), mkdir(unrelated), mkdir(path.join(dataDir, "memory"), { recursive: true, mode: 0o700 })]);
    const scope = { kind: "project" as const, owner: "test-owner", project: "alpha" };
    const database = path.join(dataDir, "memory", "alpha.sqlite");
    const store = new MemoryStore(database, scopedStoreId(scope));
    store.setRule("team.convention", "memory marker: purple canoe");
    store.close();
    await chmod(database, 0o600);
    await writeFile(path.join(dataDir, "memory-projects.json"), JSON.stringify({
      projects: [{ id: "alpha", owner: scope.owner, workspace }],
    }), { mode: 0o600 });
    await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("mock model bind failed");
    const profile = { id: "default", protocol: "openai" as const, upstreamModel: "gpt-4o",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: "test-fixture" };
    await writeFile(path.join(dataDir, "models.json"), JSON.stringify({ profiles: [profile] }));
    const boot = () => ensureLocalHost({ dataDir, ephemeral: true, sandbox: "enforce", profiles: [profile] });
    const run = (cwd: string, ...flags: string[]) => execCli(process.execPath, [
      cli, "run", "--prompt", "Look up the team convention.", "--json", "--cwd", cwd, ...flags,
    ], { cwd, env: { ...process.env, DUYA_DATA_DIR: dataDir }, timeout: 12_000 });
    async function readFromNewActor() {
      requests.length = 0;
      const { stdout } = await run(workspace, "--memory-project", "alpha");
      expect(JSON.stringify(requests)).toContain("purple canoe");
      const toolNames = requests[0]?.tools?.map(t => t.function?.name);
      expect(toolNames).toEqual(expect.arrayContaining(["memory_wiki", "memory_page", "memory_note"]));
      expect(toolNames).not.toEqual(expect.arrayContaining(["memory_trace"]));
      expect(toolNames).not.toEqual(expect.arrayContaining(["memory_propose"]));
      const actor = stdout.trim().split("\n").map(line => JSON.parse(line)).find(row => row.actorId).actorId as string;
      const { actor: record } = await host!.client.actors.get(actor);
      expect(record.environment?.workspace.roots).toEqual([{ path: workspace, mode: "read_only" }]);
      expect((await host!.client.resources.grants(actor)).grants
        .map(g => g.resource_pattern).sort()).toEqual(["/ext/memory/project", "/fs", "/models/*"]);
      expect((await host!.client.resources.list("/ext/memory/")).resources).toEqual([]);
    }
    host = await boot();
    await expect(run(unrelated, "--memory-project", "alpha")).rejects.toThrow("not authorized for this workspace");
    await readFromNewActor();
    requests.length = 0;
    await run(workspace);
    expect(requests[0]?.tools?.map(t => t.function?.name)).not.toContain("memory_page");
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    holdNext = async () => { entered(); await held; };
    const first = run(workspace, "--memory-project", "alpha");
    try {
      await Promise.race([ready, first.then(() => { throw new Error("Model did not reach gate"); })]);
      await expect(run(workspace, "--memory-project", "alpha")).rejects.toThrow(/overlaps existing|PROVIDER_CONFLICT/);
      expect((await host.client.resources.list("/ext/memory/")).resources).toHaveLength(3);
    } finally { release(); }
    await first;
    await readFromNewActor(); // releases the previous lease instead of leaving a conflicting prefix
    await host.dispose();
    host = await boot();
    await readFromNewActor(); // re-registers after a real Kernel restart
  } finally {
    await host?.dispose();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);
