import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { createLocalWorkspaceBinding } from "@duya/client";
import { buildCodingGrants } from "@duya/agent-coding/permissions";
import { isolatedCodingSpec } from "@duya/agent-coding/isolation";
import type { JsonValue } from "@duya-ai/protocol";
import { MemoryStore } from "@duya/agent-dreaming/store";
import { scopedStoreId, type MemoryScope } from "@duya/agent-dreaming/scope";
import { MemoryBindingRegistry } from "@duya/agent-dreaming/binding-registry";
import { attachRecoveredMemoryHostSession, recoverMemoryHostSession, startMemoryHostService } from "@duya/agent-dreaming/host-service";
import { createMemoryContractSession, memoryContractPlan, readMemorySessionReceipt } from "@duya/agent-dreaming/host-session";

const available = process.platform === "linux" && existsSync("/usr/bin/bwrap") && existsSync(resolveKerneldBinary());
if (!available && process.env.DUYA_REQUIRE_CODING_MEMORY_E2E === "1") {
  throw new Error("Coding memory E2E requires Linux, bubblewrap and a built Kernel");
}

it.skipIf(!available)("runs isolated Coding with writable workspace and scoped contract memory", async () => {
  const root = mkdtempSync("/var/tmp/duya-coding-memory-");
  const workspace = join(root, "workspace"), privateDir = join(root, "private");
  mkdirSync(workspace); mkdirSync(privateDir, { mode: 0o700 });
  const db = join(privateDir, "memory.sqlite");
  const scope: MemoryScope = { kind: "project", owner: "owner", project: "alpha" };
  let store = new MemoryStore(db, scopedStoreId(scope));
  let bindings = new MemoryBindingRegistry();
  const requests: { messages: { role: string; content?: unknown }[]; tools?: { function?: { name: string } }[] }[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") { res.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"fixture"}]}'); return; }
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString()) as typeof requests[number];
    requests.push(body);
    const command = `printf workspace-ok > marker; if cat '${db}' >/dev/null 2>&1; then printf leaked; else printf protected; fi`;
    let lastUser = -1;
    for (let index = body.messages.length - 1; index >= 0; index--) {
      const message = body.messages[index];
      if (message?.role === "user" && !/<(?:runtime_context|coding_runtime_update)>/.test(JSON.stringify(message.content))) {
        lastUser = index; break;
      }
    }
    const tool = !body.messages.slice(lastUser + 1).some(message => message.role === "tool");
    const lookup = JSON.stringify(body.messages[lastUser]).includes("Lookup memory");
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "shell", type: "function",
      function: lookup ? { name: "memory_page", arguments: JSON.stringify({ topic: "team" }) }
        : { name: "bash", arguments: JSON.stringify({ command }) } }] } : { role: "assistant", content: "done" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }]) {
      res.write(`data: ${JSON.stringify({ id: "coding-fixture", object: "chat.completion.chunk", choices: [choice] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  let host: Awaited<ReturnType<typeof ensureLocalHost>> | undefined;
  let plugin: Awaited<ReturnType<typeof startMemoryHostService>> | undefined;
  let storeClosed = false;
  try {
    const built = await build({ entryPoints: ["agents/coding/src/engine/cli.ts"], bundle: true,
      platform: "node", target: "node22", format: "cjs", minify: true, write: false, logLevel: "silent" });
    const spec = isolatedCodingSpec(gzipSync(built.outputFiles[0]!.contents), { args: ["--idle-ms", "50"] });
    store.setRule("team.convention", "memory marker: purple canoe");
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Fixture model did not bind");
    const boot = () => ensureLocalHost({ dataDir: join(root, "host"), ephemeral: true, sandbox: "enforce",
      allowStdioMcp: false, profiles: [{
      id: "default", protocol: "openai" as const, upstreamModel: "fixture", baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKey: "fixture",
    }] });
    host = await boot();
    expect(host.mcp).not.toBeNull();
    const second = await boot();
    try {
      expect(second.mcp).toBeNull();
    } finally { await second.dispose(); }
    await host.mcp!.replaceSource("late-plugin", [{
      id: "local-stdio", enabled: true, startupPolicy: "eager", origin: { kind: "user" },
      transport: { type: "stdio", command: process.execPath, args: ["--version"] },
    }]);
    expect(host.mcp!.listServers()).toEqual([]);
    const env = createLocalWorkspaceBinding(workspace);
    env.overrides.deny_read.push(privateDir);
    await host.client.harnesses.register("duya-coding-without-memory-e2e", spec);
    const withoutMemory = await host.client.actors.spawn({ harness_spec: { type: "template", name: "duya-coding-without-memory-e2e" },
      environment: env, mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
      grants: buildCodingGrants("auto-approve"), correlation_id: "coding-without-memory-e2e",
      idempotency_key: "coding-without-memory-e2e", metadata: { protocol: "duya.coding/v1" } });
    await host.client.channels.send({ actor_id: withoutMemory.actor_id, priority: "normal", idempotency_key: "permissions",
      payload: { kind: "coding_set_permission_mode", mode: "full-pass" } });
    await host.client.channels.send({ actor_id: withoutMemory.actor_id, priority: "normal", idempotency_key: "start",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Check the workspace." }] } });
    let withoutMemoryCompleted = false;
    for (let attempt = 0; attempt < 300; attempt++) {
      const entries = (await host.client.actors.entries({ actor_id: withoutMemory.actor_id, after_seq: 0, limit: 200 })).entries;
      if (entries.some(entry => entry.kind === "conversation.assistant_turn" && JSON.stringify(entry.data).includes("done"))) {
        withoutMemoryCompleted = true;
        break;
      }
      const status = (await host.client.actors.get(withoutMemory.actor_id)).actor.status;
      if (status === "FAILED" || status === "TERMINATED") throw new Error(`Coding actor without memory ${status}`);
      await delay(50);
    }
    expect(withoutMemoryCompleted).toBe(true);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(requests[0]?.tools?.some(tool => tool.function?.name?.startsWith("memory_"))).toBe(false);
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("purple canoe");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("<project_memory>");
    await host.client.actors.kill(withoutMemory.actor_id);
    await host.client.harnesses.unregister("duya-coding-without-memory-e2e");
    requests.length = 0;
    const prefix = "/ext/dreaming-0123456789abcdef0123456789abcdef/", resource = prefix + "memory";
    const startPlugin = () => startMemoryHostService({
      registerProvider: input => host!.client.resources.registerProvider(input),
      unregisterProvider: input => host!.client.resources.unregisterProvider(input),
      startServices: async () => async () => {}, closeStores: async () => { store.close(); storeClosed = true; },
      prefix, socketRoot: privateDir,
    });
    plugin = await startPlugin();
    bindings = plugin.bindings;
    await expect(startMemoryHostService({
      registerProvider: input => host!.client.resources.registerProvider(input),
      unregisterProvider: input => host!.client.resources.unregisterProvider(input),
      startServices: async () => async () => {}, prefix, socketRoot: privateDir,
    }))
      .rejects.toMatchObject({ code: "PROVIDER_CONFLICT" });
    const session = await createMemoryContractSession({ registry: bindings, resource, environment: env,
      protectedPaths: [privateDir], grants: buildCodingGrants("auto-approve"),
      spec,
      bindings: [{ bindingId: "project", scope, scopeId: "alpha", store,
        actions: new Set(["startup", "wiki", "page", "note"]) }],
      register: (name, spec, contractSlots) => host!.client.harnesses.register(name, spec, { contractSlots }),
      unregister: name => host!.client.harnesses.unregister(name), kill: id => host!.client.actors.kill(id),
      spawn: async (name, grants, receipt) => {
        const actor = await host!.client.actors.spawn({ harness_spec: { type: "template", name },
          environment: env, mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
          grants, correlation_id: "coding-memory-e2e",
          idempotency_key: "coding-memory-e2e", metadata: { protocol: "duya.coding/v1",
            duya_memory_session: receipt as unknown as JsonValue } });
        // Client-created actors must remain dormant until the Host binds them and sends work.
        await delay(200);
        expect((await host!.client.actors.get(actor.actor_id)).actor.status).toBe("CREATED");
        expect(requests).toHaveLength(0);
        return actor;
      },
    });
    const actorId = session.actor.actor_id;
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "permissions",
      payload: { kind: "coding_set_permission_mode", mode: "full-pass" } });
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "start",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Check the workspace." }] } });
    let entries: Awaited<ReturnType<typeof host.client.actors.entries>>["entries"] = [];
    for (let attempt = 0; attempt < 300; attempt++) {
      entries = (await host.client.actors.entries({ actor_id: actorId, after_seq: 0, limit: 200 })).entries;
      if (entries.some(entry => entry.kind === "conversation.assistant_turn" && JSON.stringify(entry.data).includes("done"))) break;
      const status = (await host.client.actors.get(actorId)).actor.status;
      if (status === "FAILED" || status === "TERMINATED") throw new Error(`Coding actor ${status}`);
      await delay(50);
    }
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(requests[0]?.messages)).toContain("purple canoe");
    expect(JSON.stringify(requests[0]?.messages)).toContain("<project_memory>");
    expect(JSON.stringify(requests[0]?.messages)).not.toContain("memory_trace");
    expect(requests[0]?.tools?.map(tool => tool.function?.name)).toEqual(expect.arrayContaining(["bash", "memory_wiki", "memory_page", "memory_note"]));
    expect(readFileSync(join(workspace, "marker"), "utf8")).toBe("workspace-ok");
    const shellResult = entries.find(entry => entry.kind === "conversation.tool_result" &&
      typeof entry.data === "object" && entry.data !== null && !Array.isArray(entry.data) && entry.data.toolName === "bash");
    expect(shellResult?.data).toMatchObject({ ok: true, output: { stdout: "protected", sandboxed: true } });
    store.setRule("team.convention", "memory marker: blue kayak");
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "lookup-new-memory",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Lookup memory." }] } });
    let lookupResult: unknown;
    for (let attempt = 0; attempt < 300; attempt++) {
      const rows = (await host.client.actors.entries({ actor_id: actorId, after_seq: 0, limit: 200 })).entries;
      lookupResult = rows.find(entry => entry.kind === "conversation.tool_result" &&
        typeof entry.data === "object" && entry.data !== null && !Array.isArray(entry.data) && entry.data.toolName === "memory_page")?.data;
      if (lookupResult) break;
      await delay(50);
    }
    expect(JSON.stringify(lookupResult)).toContain("blue kayak");
    const secondSession = await createMemoryContractSession({ registry: bindings, resource, environment: env,
      protectedPaths: [privateDir], grants: buildCodingGrants("auto-approve"), spec,
      bindings: [{ bindingId: "project", scope, scopeId: "alpha", store,
        actions: new Set(["startup", "wiki", "page", "note"]) }],
      register: (name, spec, contractSlots) => host!.client.harnesses.register(name, spec, { contractSlots }),
      unregister: name => host!.client.harnesses.unregister(name), kill: id => host!.client.actors.kill(id),
      spawn: (name, grants, receipt) => host!.client.actors.spawn({ harness_spec: { type: "template", name },
        environment: env, mounts: [{ virtual_path: "/workspace", host_path: workspace, mode: "read_write" }],
        grants, correlation_id: "coding-memory-second-e2e", idempotency_key: "coding-memory-second-e2e",
        metadata: { protocol: "duya.coding/v1", duya_memory_session: receipt as unknown as JsonValue } }),
    });
    let status = "";
    for (let attempt = 0; attempt < 200; attempt++) {
      status = (await host.client.actors.get(actorId)).actor.status;
      if (status === "PARKED") break;
      await delay(50);
    }
    expect(status).toBe("PARKED");
    await plugin.close();
    plugin = undefined;
    await host.dispose();
    host = await boot();
    store = new MemoryStore(db, scopedStoreId(scope));
    storeClosed = false;
    const receipt = readMemorySessionReceipt((await host.client.actors.get(actorId)).actor.metadata);
    expect(receipt).toEqual(session.receipt);
    if (!receipt) throw new Error("Memory receipt was not persisted");
    let projectAuthorized = true;
    const currentBindings = () => [{ bindingId: "project", scope, scopeId: "alpha", store, isAuthorized: () => projectAuthorized,
      actions: new Set(["startup", "wiki", "page", "note"] as const) }];
    plugin = await recoverMemoryHostSession({ actorId, spec, socketRoot: privateDir,
      registerProvider: input => host!.client.resources.registerProvider(input),
      unregisterProvider: input => host!.client.resources.unregisterProvider(input),
      getActor: id => host!.client.actors.get(id), getGrants: id => host!.client.resources.grants(id),
      resolve: async () => ({ contractSlots: memoryContractPlan(resource, currentBindings()).slots, protectedPaths: [privateDir],
        closeStores: async () => { store.close(); storeClosed = true; },
        authorize: async actor => actor.environment?.workspace.cwd === workspace && actor.metadata &&
          typeof actor.metadata === "object" && !Array.isArray(actor.metadata) && actor.metadata.protocol === "duya.coding/v1"
          ? currentBindings() : [],
      }),
      register: (name, spec, contractSlots) => host!.client.harnesses.register(name, spec, { contractSlots }),
    });
    bindings = plugin.bindings;
    const secondRecovery = { service: plugin, actorId: secondSession.actor.actor_id, spec,
      getActor: (id: string) => host!.client.actors.get(id), getGrants: (id: string) => host!.client.resources.grants(id),
      resolve: async () => ({ contractSlots: memoryContractPlan(resource, currentBindings()).slots, protectedPaths: [privateDir],
        authorize: async () => currentBindings() }),
      register: (name: string, harnessSpec: typeof spec, contractSlots: typeof secondSession.receipt.contractSlots) =>
        host!.client.harnesses.register(name, harnessSpec, { contractSlots }),
    };
    await expect(attachRecoveredMemoryHostSession({ ...secondRecovery,
      service: { ...plugin, resource: "/ext/other/memory" } })).rejects.toThrow(/does not belong/);
    await attachRecoveredMemoryHostSession(secondRecovery);
    expect(bindings.bindings.has(secondSession.actor.actor_id)).toBe(true);
    const secondStart = requests.length;
    await host.client.channels.send({ actor_id: secondSession.actor.actor_id, priority: "normal", idempotency_key: "permissions",
      payload: { kind: "coding_set_permission_mode", mode: "full-pass" } });
    await host.client.channels.send({ actor_id: secondSession.actor.actor_id, priority: "normal", idempotency_key: "start",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Check the workspace." }] } });
    let secondCompleted = false;
    for (let attempt = 0; attempt < 300; attempt++) {
      const entries = (await host.client.actors.entries({ actor_id: secondSession.actor.actor_id, after_seq: 0, limit: 200 })).entries;
      if (entries.some(entry => entry.kind === "conversation.assistant_turn" && JSON.stringify(entry.data).includes("done"))) {
        secondCompleted = true;
        break;
      }
      await delay(50);
    }
    expect(secondCompleted).toBe(true);
    expect(requests[secondStart]?.tools?.map(tool => tool.function?.name)).toContain("memory_wiki");
    expect(JSON.stringify(requests[secondStart]?.messages)).toContain("blue kayak");
    await host.client.actors.kill(secondSession.actor.actor_id);
    await secondSession.close();
    const beforeRecovery = requests.length;
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "after-restart",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Resume." }] } });
    for (let attempt = 0; attempt < 200 && requests.length === beforeRecovery; attempt++) await delay(50);
    expect(requests.length).toBeGreaterThan(beforeRecovery);
    const restoredSystem = JSON.stringify(requests[beforeRecovery]!.messages.filter(message => message.role === "system"));
    expect(restoredSystem).toContain("purple canoe");
    expect(restoredSystem).not.toContain("blue kayak");
    store.revokeEntry(store.show().entries[0]!.entry_id);
    const firstTurnCalls = requests.length;
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "after-revocation",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Continue." }] } });
    for (let attempt = 0; attempt < 200 && requests.length === firstTurnCalls; attempt++) await delay(50);
    expect(requests.length).toBeGreaterThan(firstTurnCalls);
    expect(JSON.stringify(requests[firstTurnCalls]!.messages.filter(message => message.role === "system")))
      .not.toContain("purple canoe");
    for (let attempt = 0; attempt < 200; attempt++) {
      status = (await host.client.actors.get(actorId)).actor.status;
      if (status === "PARKED") break;
      await delay(50);
    }
    expect(status).toBe("PARKED");
    projectAuthorized = false;
    const beforePolicyChange = requests.length;
    await host.client.channels.send({ actor_id: actorId, priority: "normal", idempotency_key: "after-policy-change",
      payload: { kind: "user_msg", content: [{ type: "text", text: "Continue after policy change." }] } });
    for (let attempt = 0; attempt < 200 && requests.length === beforePolicyChange; attempt++) await delay(50);
    expect(requests.length).toBeGreaterThan(beforePolicyChange);
    expect(requests[beforePolicyChange]?.tools?.some(tool => tool.function?.name?.startsWith("memory_"))).toBe(false);
    expect(JSON.stringify(requests[beforePolicyChange]?.messages)).not.toContain("purple canoe");
    await host.client.actors.kill(actorId);
    await session.close();
  } finally {
    if (plugin) await plugin.close(); else { bindings.close(); if (!storeClosed) store.close(); }
    await host?.dispose();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
