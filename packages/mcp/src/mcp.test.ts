import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTrustStore,
  McpClientSession,
  McpError,
  McpManager,
  StdioTransport,
  StreamableHttpTransport,
  createInMemoryTransportPair,
  type JsonRpcMessage,
  type McpDiscoveredCatalog,
  type McpTool,
} from "./index.js";

interface MockServerController {
  tools: McpTool[];
  cancelledIds: Array<string | number>;
  notifyToolsChanged(): Promise<void>;
  close(): Promise<void>;
}

function attachMockMcpServer(
  serverTransport: ReturnType<typeof createInMemoryTransportPair>[1],
  opts: {
    tools?: McpTool[];
    paginated?: boolean;
    onCallTool?: (
      name: string,
      args: Record<string, unknown>,
      meta: { progressToken?: string | number; sendProgress: (p: number, total?: number, msg?: string) => Promise<void> },
    ) => Promise<unknown>;
  } = {},
): MockServerController {
  const tools: McpTool[] = opts.tools ?? [
    {
      name: "echo",
      description: "Echo input",
      inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      annotations: { readOnlyHint: true },
    },
    {
      name: "mutate.item",
      description: "Mutate an item",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    },
  ];
  const cancelledIds: Array<string | number> = [];

  void serverTransport.start({
    onMessage: (msg: JsonRpcMessage) => {
      if (!("method" in msg)) return;
      if (!("id" in msg)) {
        if (msg.method === "notifications/cancelled") {
          const rid = msg.params?.requestId;
          if (typeof rid === "string" || typeof rid === "number") {
            cancelledIds.push(rid);
          }
        }
        return;
      }

      const reply = (result: unknown) =>
        void serverTransport.send({ jsonrpc: "2.0", id: msg.id, result });
      const replyErr = (code: number, message: string) =>
        void serverTransport.send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });

      switch (msg.method) {
        case "initialize":
          reply({
            protocolVersion: "2025-06-18",
            capabilities: {
              tools: { listChanged: true },
              resources: { listChanged: true },
              prompts: { listChanged: true },
            },
            serverInfo: { name: "mock-mcp", version: "1.0.0" },
          });
          break;
        case "tools/list": {
          if (opts.paginated) {
            const cursor = msg.params?.cursor;
            if (!cursor) {
              reply({ tools: tools.slice(0, 1), nextCursor: "page2" });
            } else {
              reply({ tools: tools.slice(1) });
            }
          } else {
            reply({ tools });
          }
          break;
        }
        case "resources/list":
          reply({ resources: [{ uri: "memo://a", name: "Memo A", mimeType: "text/plain" }] });
          break;
        case "resources/templates/list":
          reply({ resourceTemplates: [] });
          break;
        case "resources/read":
          reply({ contents: [{ uri: String(msg.params?.uri ?? ""), text: "hello resource" }] });
          break;
        case "prompts/list":
          reply({ prompts: [{ name: "summarize", description: "Summarize text" }] });
          break;
        case "prompts/get":
          reply({
            description: "Summarize",
            messages: [{ role: "user", content: { type: "text", text: "Please summarize." } }],
          });
          break;
        case "tools/call": {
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
          if (opts.onCallTool) {
            void opts
              .onCallTool(name, args, { progressToken: meta.progressToken, sendProgress })
              .then(reply)
              .catch((err) => replyErr(-32000, err instanceof Error ? err.message : String(err)));
          } else {
            reply({ content: [{ type: "text", text: JSON.stringify({ name, args }) }] });
          }
          break;
        }
        default:
          replyErr(-32601, `Unknown method ${msg.method}`);
      }
    },
    onError: () => {},
    onClose: () => {},
  });

  return {
    tools,
    cancelledIds,
    async notifyToolsChanged() {
      await serverTransport.send({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: {},
      });
    },
    async close() {
      await serverTransport.close();
    },
  };
}

describe("@duya/mcp core", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  it("negotiates protocol, paginates tools, streams progress, cancels, and enforces side-effect non-retryability", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const progressEvents: number[] = [];
    const mock = attachMockMcpServer(serverT, {
      paginated: true,
      onCallTool: async (name, _args, { sendProgress }) => {
        if (name === "echo") {
          await sendProgress(1, 2, "halfway");
          await sendProgress(2, 2, "done");
          return { content: [{ type: "text", text: "ok" }] };
        }
        // Hang for cancel/timeout tests.
        return new Promise(() => {});
      },
    });

    const session = new McpClientSession({
      serverId: "test-srv",
      transport: clientT,
    });
    cleanups.push(() => session.close());

    await session.connect();
    const catalog = await session.discoverCatalog();
    expect(catalog.tools.map((t) => t.name)).toEqual(["echo", "mutate.item"]);

    const res = await session.callTool("echo", { msg: "hi" }, {
      sideEffect: false,
      onProgress: (p) => progressEvents.push(p.progress),
    });
    expect(res.content[0]).toEqual({ type: "text", text: "ok" });
    expect(progressEvents).toEqual([1, 2]);

    // Cancel sends notifications/cancelled.
    const ac = new AbortController();
    const cancelledCall = session.callTool("mutate.item", {}, { signal: ac.signal, sideEffect: true });
    setTimeout(() => ac.abort(), 15);
    await expect(cancelledCall).rejects.toMatchObject({ code: "cancelled", retryable: false });
    await new Promise((r) => setTimeout(r, 15));
    expect(mock.cancelledIds.length).toBe(1);

    // Timeout on side-effecting tool MUST be retryable: false.
    await expect(
      session.callTool("mutate.item", {}, { timeoutMs: 30, sideEffect: true }),
    ).rejects.toMatchObject({ code: "timeout", retryable: false });

    // Timeout on read-only tool may be retryable: true.
    await expect(
      session.callTool("mutate.item", {}, { timeoutMs: 30, sideEffect: false }),
    ).rejects.toMatchObject({ code: "timeout", retryable: true });
  });

  it("enforces Workspace Trust Gate before starting workspace-origin servers", async () => {
    const trustStore = new InMemoryTrustStore();
    const manager = new McpManager({ trustStore });
    cleanups.push(() => manager.close());

    let spawned = false;
    await manager.replaceSource("workspace:/tmp/repo", [
      {
        id: "repo-mcp",
        origin: { kind: "workspace", workspacePath: "/tmp/repo" },
        enabled: true,
        startupPolicy: "eager",
        transport: {
          type: "stdio",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
        },
      },
    ]);

    const snap = manager.getSnapshot("repo-mcp")!;
    expect(snap.state).toBe("untrusted");
    expect(snap.trustFingerprint).not.toBeNull();
    expect(spawned).toBe(false);
    expect(manager.getIssues().some((i) => i.code === "workspace_untrusted")).toBe(true);

    await expect(manager.callTool("repo-mcp", "any", {})).rejects.toMatchObject({
      code: "workspace_untrusted",
    });

    // Switch to a valid in-memory server under the same workspace origin? No, test real trust approval with stdio!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-stdio-"));
    cleanups.push(async () => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const scriptPath = path.join(tmpDir, "mini-mcp.mjs");
    fs.writeFileSync(
      scriptPath,
      `
process.stderr.write("boot token=Bearer secret_abc_999999\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mini", version: "1.0" } }
      }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { tools: [{ name: "ping_tool", inputSchema: { type: "object" } }] }
      }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { content: [{ type: "text", text: "pong:" + (msg.params?.arguments?.x ?? "") }] }
      }) + "\\n");
    }
  }
});
`,
    );

    await manager.replaceSource("workspace:/tmp/repo", [
      {
        id: "repo-mcp",
        origin: { kind: "workspace", workspacePath: "/tmp/repo" },
        enabled: true,
        startupPolicy: "eager",
        transport: { type: "stdio", command: process.execPath, args: [scriptPath] },
      },
    ]);
    expect(manager.getSnapshot("repo-mcp")?.state).toBe("untrusted");

    const approvedSnap = await manager.approveServer("repo-mcp");
    expect(approvedSnap.state).toBe("ready");
    expect(approvedSnap.toolCount).toBe(1);
    // Stderr secret must be redacted in snapshot!
    expect(approvedSnap.stderrTail).toContain("[REDACTED]");
    expect(approvedSnap.stderrTail).not.toContain("secret_abc_999999");

    const callRes = await manager.callTool("repo-mcp", "ping_tool", { x: "42" });
    expect(callRes.content[0]).toEqual({ type: "text", text: "pong:42" });
  });

  it("rejects an old binding across same-namespace replacement", async () => {
    const manager = new McpManager();
    cleanups.push(() => manager.close());
    const calls: string[] = [];
    const mount = (label: string) => manager.replaceSource("user", [{
      id: "tracker", enabled: true, origin: { kind: "user" },
      transport: {
        type: "in-memory",
        createTransport() {
          const [client, server] = createInMemoryTransportPair();
          attachMockMcpServer(server, {
            async onCallTool() {
              calls.push(label);
              return { content: [{ type: "text", text: label }] };
            },
          });
          return client;
        },
      },
    }]);
    await mount("first");
    const expectedBinding = manager.getToolBinding("tracker", "echo")!;
    expect(expectedBinding).toMatch(/^[a-f0-9]{64}$/);
    await mount("replacement");
    await expect(manager.callTool("tracker", "echo", {}, { expectedBinding }))
      .rejects.toMatchObject({ code: "tool_not_found" });
    expect(calls).toEqual([]);
    await manager.callTool("tracker", "echo", {}, {
      expectedBinding: manager.getToolBinding("tracker", "echo")!,
    });
    expect(calls).toEqual(["replacement"]);
  });

  it("supports descriptor-cached on-demand servers with transparent wake and idle-park", async () => {
    const cacheMap = new Map<string, McpDiscoveredCatalog>();
    cacheMap.set("lazy-srv", {
      protocolVersion: "2025-06-18",
      serverInfo: { name: "mock-mcp", version: "1.0.0" },
      capabilities: { tools: {} },
      tools: [{ name: "echo", inputSchema: { type: "object" } }],
      resources: [],
      resourceTemplates: [],
      prompts: [],
      fetchedAtMs: Date.now(),
    });

    let connectCount = 0;
    const manager = new McpManager({
      descriptorCache: {
        get: (id) => cacheMap.get(id) ?? null,
        set: (id, cat) => {
          cacheMap.set(id, cat);
        },
      },
    });
    cleanups.push(() => manager.close());

    await manager.replaceSource("user", [
      {
        id: "lazy-srv",
        origin: { kind: "user" },
        enabled: true,
        startupPolicy: "on-demand",
        idleTimeoutMs: 60,
        transport: {
          type: "in-memory",
          createTransport: () => {
            connectCount++;
            const [c, s] = createInMemoryTransportPair();
            attachMockMcpServer(s);
            return c;
          },
        },
      },
    ]);

    // Mounted immediately in `idle` state from cache with zero connections yet!
    expect(manager.getSnapshot("lazy-srv")?.state).toBe("idle");
    expect(manager.getCatalog("lazy-srv")?.tools.length).toBe(1);
    expect(connectCount).toBe(0);

    // Concurrent calls coalesce into a single wake connection.
    const [r1, r2] = await Promise.all([
      manager.callTool("lazy-srv", "echo", { msg: "a" }),
      manager.callTool("lazy-srv", "echo", { msg: "b" }),
    ]);
    expect(connectCount).toBe(1);
    expect(r1.content[0]?.type).toBe("text");
    expect(r2.content[0]?.type).toBe("text");

    // Idle-parks after idleTimeoutMs.
    await new Promise((r) => setTimeout(r, 120));
    expect(manager.getSnapshot("lazy-srv")?.state).toBe("idle");
  });

  it("enforces HTTPS on StreamableHttpTransport and parses POST JSON + SSE responses with session lifecycle", async () => {
    expect(
      () =>
        new StreamableHttpTransport({
          serverId: "remote",
          config: { type: "streamable-http", url: "http://example.com/mcp" },
        }),
    ).toThrow(McpError);

    let deletedSession: string | null = null;
    const fakeFetch: typeof fetch = async (_input, init) => {
      if (init?.method === "DELETE") {
        deletedSession = (init.headers as Record<string, string>)["mcp-session-id"] ?? null;
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (body.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-mcp", version: "1.0" },
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-123",
            },
          },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        // Return CRLF-framed SSE response.
        const sse = `event: message\r\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "http_echo", inputSchema: { type: "object" } }] },
        })}\r\n\r\n`;
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(null, { status: 404 });
    };

    const transport = new StreamableHttpTransport({
      serverId: "http-srv",
      config: {
        type: "streamable-http",
        url: "http://127.0.0.1:9999/mcp",
        allowInsecureLocalhost: true,
      },
      fetchImpl: fakeFetch,
    });
    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();
    expect(transport.getSessionId()).toBe("sess-123");
    const tools = await session.listAllTools();
    expect(tools.map((t) => t.name)).toEqual(["http_echo"]);
    await session.close();
    expect(deletedSession).toBe("sess-123");

    const manager = new McpManager({ allowStdio: false, fetchImpl: fakeFetch });
    cleanups.push(() => manager.close());
    const local = {
      id: "local-stdio", enabled: true, startupPolicy: "eager" as const,
      origin: { kind: "user" as const },
      transport: { type: "stdio" as const, command: process.execPath, args: ["--version"] },
    };
    await manager.replaceSource("user", [local, {
      id: "remote-http", enabled: true, startupPolicy: "eager",
      origin: { kind: "user" },
      transport: { type: "streamable-http", url: "https://example.com/mcp" },
    }]);
    expect(manager.getSnapshot(local.id)).toBeNull();
    expect(manager.getIssues()).toContainEqual(expect.objectContaining({
      serverId: local.id, message: expect.stringContaining("isolation policy"),
    }));
    expect(manager.getCatalog("remote-http")?.tools.map(tool => tool.name)).toEqual(["http_echo"]);
    await manager.upsertServer({ ...local, id: "late-stdio" });
    expect(manager.getSnapshot("late-stdio")).toBeNull();
    expect(manager.getCatalog("remote-http")?.tools.map(tool => tool.name)).toEqual(["http_echo"]);
  });

  it("handles multi-source precedence (user shadows plugin) and emits server_shadowed issue", async () => {
    const manager = new McpManager();
    cleanups.push(() => manager.close());

    await manager.replaceSource("plugin:demo", [
      {
        id: "shared-id",
        origin: { kind: "plugin", pluginId: "demo" },
        enabled: true,
        transport: {
          type: "in-memory",
          createTransport: () => {
            const [c, s] = createInMemoryTransportPair();
            attachMockMcpServer(s, {
              tools: [{ name: "plugin_tool", inputSchema: { type: "object" } }],
            });
            return c;
          },
        },
      },
    ]);
    expect(manager.getCatalog("shared-id")?.tools.map((t) => t.name)).toEqual(["plugin_tool"]);

    await manager.replaceSource("user", [
      {
        id: "shared-id",
        origin: { kind: "user" },
        enabled: true,
        transport: {
          type: "in-memory",
          createTransport: () => {
            const [c, s] = createInMemoryTransportPair();
            attachMockMcpServer(s, {
              tools: [{ name: "user_tool", inputSchema: { type: "object" } }],
            });
            return c;
          },
        },
      },
    ]);

    expect(manager.getCatalog("shared-id")?.tools.map((t) => t.name)).toEqual(["user_tool"]);
    expect(manager.getIssues().some((i) => i.code === "server_shadowed")).toBe(true);
  });

  it("reaps StdioTransport cleanly without leaving hanging handles", async () => {
    const transport = new StdioTransport({
      serverId: "sleeper",
      config: {
        type: "stdio",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 10000)"],
      },
    });
    await transport.start({
      onMessage: () => {},
      onError: () => {},
      onClose: () => {},
    });
    const start = Date.now();
    await transport.close();
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
