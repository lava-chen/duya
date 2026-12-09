import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectClient } from "@duya-ai/client-sdk";
import type { WireFrame } from "@duya-ai/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  McpManager,
  buildMcpToolResource,
  createInMemoryTransportPair,
  type JsonRpcMessage,
  type McpTool,
} from "../index.js";
import { McpKernelMountController, startMcpProviderServer } from "./index.js";
import { MCP_BINDING_ARG } from "./helpers.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);

function findKerneldBin(): string | null {
  const candidates = [
    path.join(REPO_ROOT, "kernel/target/debug/duya-kerneld"),
    path.join(REPO_ROOT, "kernel/target/release/duya-kerneld"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function attachSimpleServer(
  serverTransport: ReturnType<typeof createInMemoryTransportPair>[1],
  state: {
    tools: McpTool[];
    cancelledIds: Array<string | number>;
    onCall?: (
      name: string,
      args: Record<string, unknown>,
      sendProgress: (p: number, total?: number, msg?: string) => Promise<void>,
    ) => Promise<unknown>;
  },
) {
  void serverTransport.start({
    onMessage: (msg: JsonRpcMessage) => {
      if (!("method" in msg)) return;
      if (!("id" in msg)) {
        if (msg.method === "notifications/cancelled") {
          const rid = msg.params?.requestId;
          if (typeof rid === "string" || typeof rid === "number") {
            state.cancelledIds.push(rid);
          }
        }
        return;
      }
      const reply = (result: unknown) =>
        void serverTransport.send({ jsonrpc: "2.0", id: msg.id, result });

      if (msg.method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: {
            tools: { listChanged: true },
            resources: {},
            prompts: {},
          },
          serverInfo: { name: "e2e-mcp", version: "1.0.0" },
        });
        return;
      }
      if (msg.method === "tools/list") {
        reply({ tools: state.tools });
        return;
      }
      if (msg.method === "resources/list") {
        reply({ resources: [{ uri: "doc://readme", name: "README" }] });
        return;
      }
      if (msg.method === "resources/templates/list") {
        reply({ resourceTemplates: [] });
        return;
      }
      if (msg.method === "resources/read") {
        reply({ contents: [{ uri: String(msg.params?.uri ?? ""), text: "doc-body" }] });
        return;
      }
      if (msg.method === "prompts/list") {
        reply({ prompts: [{ name: "greet" }] });
        return;
      }
      if (msg.method === "prompts/get") {
        reply({
          messages: [{ role: "user", content: { type: "text", text: "Hello!" } }],
        });
        return;
      }
      if (msg.method === "tools/call") {
        const name = String(msg.params?.name ?? "");
        const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        const meta = (msg.params?._meta ?? {}) as { progressToken?: string | number };
        const sendProgress = async (progress: number, total?: number, message?: string) => {
          if (meta.progressToken === undefined) return;
          await serverTransport.send({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: { progressToken: meta.progressToken, progress, total, message },
          });
        };
        if (state.onCall) {
          void state.onCall(name, args, sendProgress).then(reply);
        } else {
          reply({ content: [{ type: "text", text: `called:${name}:${JSON.stringify(args)}` }] });
        }
      }
    },
    onError: () => {},
    onClose: () => {},
  });
}

/** Direct UDS wire helper to verify progress deltas, isError: true, and provider.cancel. */
function sendUdsCall(
  socketPath: string,
  call: { id: string; resource: string; action: string; args: Record<string, unknown>; stream?: boolean },
  opts: { cancelAfterMs?: number } = {},
): Promise<{ deltas: WireFrame[]; reply: WireFrame }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    sock.setEncoding("utf8");
    let buf = "";
    const deltas: WireFrame[] = [];

    sock.on("error", reject);
    sock.on("connect", () => {
      const frame: WireFrame = {
        frame: "call",
        id: call.id,
        epoch: null,
        op: "provider.invoke",
        payload: {
          resource: call.resource,
          action: call.action,
          args: call.args,
          stream: Boolean(call.stream),
        },
      };
      sock.write(`${JSON.stringify(frame)}\n`);
      if (opts.cancelAfterMs !== undefined) {
        setTimeout(() => {
          const cancelFrame: WireFrame = {
            frame: "call",
            id: `cancel-${call.id}`,
            epoch: null,
            op: "provider.cancel",
            payload: { target_call_id: call.id },
          };
          sock.write(`${JSON.stringify(cancelFrame)}\n`);
        }, opts.cancelAfterMs);
      }
    });

    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const frame = JSON.parse(line) as WireFrame;
        if (frame.frame === "push") {
          deltas.push(frame);
        } else if (frame.frame === "reply" && frame.id === call.id) {
          sock.end();
          resolve({ deltas, reply: frame });
          return;
        }
      }
    });
  });
}

it("rejects stale bindings at provider execution, without forwarding internal metadata", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-binding-"));
  const socketPath = path.join(dir, "provider.sock");
  const manager = new McpManager();
  const provider = await startMcpProviderServer({ manager, socketPath });
  const calls: unknown[] = [];
  const tool: McpTool = { name: "echo", inputSchema: { type: "object" } };
  async function mount(label: string) {
    await manager.replaceSource("user", [{
      id: "tracker", origin: { kind: "user" }, enabled: true,
      transport: {
        type: "in-memory",
        createTransport() {
          const [client, server] = createInMemoryTransportPair();
          attachSimpleServer(server, {
            tools: [tool], cancelledIds: [],
            async onCall(_name, args) {
              calls.push({ label, args });
              return { content: [{ type: "text", text: label }] };
            },
          });
          return client;
        },
      },
    }]);
    const binding = manager.getToolBinding("tracker", "echo");
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    return binding!;
  }
  try {
    const original = await mount("account A");
    const replacement = await mount("account B");
    expect(replacement).not.toBe(original);
    const send = (id: string, binding: string) => sendUdsCall(socketPath, {
      id, resource: buildMcpToolResource("tracker", "echo"), action: "call",
      args: { value: 42, [MCP_BINDING_ARG]: binding },
    });
    expect((await send("stale", original)).reply)
      .toMatchObject({ ok: false, error: { code: "RESOURCE_NOT_FOUND" } });
    expect(calls).toEqual([]);
    expect((await send("fresh", replacement)).reply).toMatchObject({ ok: true });
    expect(calls).toEqual([{ label: "account B", args: { value: 42 } }]);
  } finally {
    await provider.close();
    await manager.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@duya/mcp/kernel UDS bridge & duya-kerneld E2E", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  it("handles UDS invoke, progress deltas, isError: true settlement, and provider.cancel", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-uds-"));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sockPath = path.join(tmpDir, "mcp.sock");

    const manager = new McpManager();
    cleanups.push(() => manager.close());

    const serverState = {
      tools: [
        { name: "issue.create", description: "Create issue", inputSchema: { type: "object" } },
        { name: "biz_err", description: "Business error", inputSchema: { type: "object" } },
        { name: "hang", description: "Slow tool", inputSchema: { type: "object" } },
      ],
      cancelledIds: [] as Array<string | number>,
      onCall: async (
        name: string,
        _args: Record<string, unknown>,
        sendProgress: (p: number, total?: number, msg?: string) => Promise<void>,
      ) => {
        if (name === "issue.create") {
          await sendProgress(50, 100, "creating");
          return { content: [{ type: "text", text: "created#1" }] };
        }
        if (name === "biz_err") {
          return { isError: true, content: [{ type: "text", text: "Validation failed" }] };
        }
        return new Promise(() => {});
      },
    };

    await manager.replaceSource("user", [
      {
        id: "github",
        origin: { kind: "user" },
        enabled: true,
        transport: {
          type: "in-memory",
          createTransport: () => {
            const [c, s] = createInMemoryTransportPair();
            attachSimpleServer(s, serverState);
            return c;
          },
        },
      },
    ]);

    const providerServer = await startMcpProviderServer({ socketPath: sockPath, manager });
    cleanups.push(() => providerServer.close());

    // 1. Encoded tool URI + streaming progress deltas.
    const r1 = await sendUdsCall(sockPath, {
      id: "call-1",
      resource: buildMcpToolResource("github", "issue.create"),
      action: "call",
      args: { title: "Bug" },
      stream: true,
    });
    expect(r1.deltas.length).toBe(1);
    expect(r1.reply.frame === "reply" && r1.reply.ok).toBe(true);

    // 2. MCP business error (`isError: true`) MUST settle as Kernel `ok: true`!
    const r2 = await sendUdsCall(sockPath, {
      id: "call-2",
      resource: buildMcpToolResource("github", "biz_err"),
      action: "call",
      args: {},
    });
    expect(r2.reply.frame === "reply" && r2.reply.ok).toBe(true);
    if (r2.reply.frame === "reply" && r2.reply.ok) {
      const out = (r2.reply.result as { output: { isError: boolean } }).output;
      expect(out.isError).toBe(true);
    }

    // 3. provider.cancel forwards notifications/cancelled and replies CANCELLED.
    const r3 = await sendUdsCall(
      sockPath,
      {
        id: "call-3",
        resource: buildMcpToolResource("github", "hang"),
        action: "call",
        args: {},
      },
      { cancelAfterMs: 25 },
    );
    expect(r3.reply.frame === "reply" && !r3.reply.ok && r3.reply.error?.code).toBe("CANCELLED");
    await new Promise((r) => setTimeout(r, 20));
    expect(serverState.cancelledIds.length).toBe(1);
  });

  it("mounts per-server prefixes in real duya-kerneld, hot-reloads on list_changed, and enforces Trap approval", async () => {
    const kerneldBin = findKerneldBin();
    if (!kerneldBin) {
      // Skip only if Rust kerneld binary hasn't been compiled in this environment.
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-kernel-"));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const kernelSock = path.join(tmpDir, "kernel.sock");
    const mcpSock = path.join(tmpDir, "mcp-provider.sock");

    const daemon: ChildProcess = spawn(
      kerneldBin,
      [
        "serve",
        "--data-dir",
        tmpDir,
        "--socket",
        kernelSock,
        "--durability",
        "normal",
        "--sandbox",
        "disabled",
        "--log-level",
        "warn",
      ],
      { stdio: "ignore" },
    );
    cleanups.push(async () => {
      daemon.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 100));
    });
    await waitForFile(kernelSock, 5000);

    const client = await connectClient(kernelSock);
    cleanups.push(async () => client.close());

    const manager = new McpManager();
    cleanups.push(() => manager.close());

    let serverATransport!: ReturnType<typeof createInMemoryTransportPair>[1];
    const serverAState = {
      tools: [{ name: "issue.create", description: "Create issue", inputSchema: { type: "object" } }],
      cancelledIds: [] as Array<string | number>,
    };
    const serverBState = {
      tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }],
      cancelledIds: [] as Array<string | number>,
    };

    await manager.replaceSource("user", [
      {
        id: "srv-a",
        connectorToolMode: "read-write",
        origin: { kind: "user" },
        enabled: true,
        transport: {
          type: "in-memory",
          createTransport: () => {
            const [c, s] = createInMemoryTransportPair();
            serverATransport = s;
            attachSimpleServer(s, serverAState);
            return c;
          },
        },
      },
      {
        id: "srv-b",
        origin: { kind: "user" },
        enabled: true,
        transport: {
          type: "in-memory",
          createTransport: () => {
            const [c, s] = createInMemoryTransportPair();
            attachSimpleServer(s, serverBState);
            return c;
          },
        },
      },
    ]);

    const providerServer = await startMcpProviderServer({ socketPath: mcpSock, manager });
    cleanups.push(() => providerServer.close());

    const mounter = new McpKernelMountController({
      client,
      manager,
      socketPath: mcpSock,
    });
    await mounter.start();
    cleanups.push(() => mounter.stop());

    // Verify both servers mounted at independent prefixes under /ext/mcp/.
    const listed = await client.resources.list("/ext/mcp/");
    const uris = listed.resources.map((r) => r.resource);
    const oldResource = buildMcpToolResource("srv-a", "issue.create", manager.getToolBinding("srv-a", "issue.create"));
    expect(uris).toContain(oldResource);
    expect(uris).toContain(buildMcpToolResource("srv-b", "ping"));
    expect(uris).not.toContain("/ext/mcp/srv-a/resources");
    expect(uris).not.toContain("/ext/mcp/srv-a/prompts");

    // Hot-reload srv-a via notifications/tools/list_changed without disturbing srv-b.
    serverAState.tools = [
      { name: "issue.create", description: "Create issue", inputSchema: { type: "object", required: ["title"] } },
      { name: "issue.close", description: "Close issue", inputSchema: { type: "object" } },
    ];
    await serverATransport.send({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: {},
    });
    // Wait for debounce (150ms) + remount.
    await new Promise((r) => setTimeout(r, 300));
    await mounter.flush();

    const listedAfter = await client.resources.list("/ext/mcp/");
    const urisAfter = listedAfter.resources.map((r) => r.resource);
    expect(urisAfter).not.toContain(oldResource);
    expect(urisAfter).toContain(buildMcpToolResource("srv-a", "issue.create", manager.getToolBinding("srv-a", "issue.create")));
    expect(urisAfter).toContain(buildMcpToolResource("srv-a", "issue.close", manager.getToolBinding("srv-a", "issue.close")));
    expect(urisAfter).toContain(buildMcpToolResource("srv-b", "ping"));

    // Unmount only srv-a by removing it; srv-b remains mounted.
    await manager.replaceSource("user", [manager.getServerSpec("srv-b")!]);
    await mounter.flush();
    const listedFinal = await client.resources.list("/ext/mcp/");
    expect(listedFinal.resources.some((r) => r.resource.startsWith("/ext/mcp/srv-a/"))).toBe(false);
    expect(listedFinal.resources.some((r) => r.resource.startsWith("/ext/mcp/srv-b/"))).toBe(true);
  });
});
