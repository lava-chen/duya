import { describe, expect, it } from "vitest";
import {
  McpClientSession,
  createInMemoryTransportPair,
  type JsonRpcMessage,
  type McpTool,
} from "./index.js";
import {
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  META_SUBSCRIPTION_ID,
  MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
} from "./schema/protocol.js";

interface RecordedRequest {
  method: string;
  params: Record<string, unknown>;
  id: string | number;
}

/**
 * Minimal scriptable modern/legacy MCP server over the in-memory transport pair.
 */
function attachScriptedServer(
  serverTransport: ReturnType<typeof createInMemoryTransportPair>[1],
  handler: (req: RecordedRequest) => { result?: unknown; error?: { code: number; message: string } } | null,
  recorded: RecordedRequest[],
): void {
  void serverTransport.start({
    onMessage: (msg: JsonRpcMessage) => {
      if (!("method" in msg)) return;
      if (!("id" in msg)) {
        recorded.push({ method: msg.method, params: msg.params ?? {}, id: "notification" });
        return;
      }
      const req: RecordedRequest = {
        method: msg.method,
        params: msg.params ?? {},
        id: msg.id,
      };
      recorded.push(req);
      const out = handler(req);
      if (out === null) return; // Simulate a server that silently ignores the method.
      if (out.error) {
        void serverTransport.send({ jsonrpc: "2.0", id: msg.id, error: out.error });
      } else {
        void serverTransport.send({ jsonrpc: "2.0", id: msg.id, result: out.result });
      }
    },
    onError: () => {},
    onClose: () => {},
  });
}

const TOOLS: McpTool[] = [{ name: "echo", inputSchema: { type: "object", properties: {} } }];

describe("MCP 2026-07-28 modern era", () => {
  it("negotiates modern via server/discover and sends per-request _meta", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return {
            result: {
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
              _meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-srv", version: "2.0" } },
              ttlMs: 60_000,
              cacheScope: "private",
            },
          };
        }
        if (req.method === "tools/list") return { result: { resultType: "complete", tools: TOOLS } };
        return { error: { code: -32601, message: `Unknown ${req.method}` } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();

    expect(session.protocolVersion).toBe("2026-07-28");
    expect(session.isModern).toBe(true);
    expect(session.serverInfo?.name).toBe("modern-srv");

    // The handshake must be discover-only: no `initialize`, no `notifications/initialized`.
    expect(recorded.map((r) => r.method)).toEqual(["server/discover"]);

    const catalog = await session.discoverCatalog();
    expect(catalog.modern).toBe(true);
    expect(catalog.ttlMs).toBe(60_000);
    expect(catalog.cacheScope).toBe("private");
    expect(catalog.supportedVersions).toEqual(["2026-07-28"]);

    // Every subsequent request carries the reserved per-request metadata.
    const listReq = recorded.find((r) => r.method === "tools/list")!;
    const meta = listReq.params._meta as Record<string, unknown>;
    expect(meta[META_PROTOCOL_VERSION]).toBe("2026-07-28");
    expect(meta[META_CLIENT_INFO]).toEqual({ name: "duya-mcp", version: "0.1.0" });
    expect(meta[META_CLIENT_CAPABILITIES]).toEqual({});

    await session.close();
  });

  it("preserves caller _meta (progressToken) alongside reserved keys", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        if (req.method === "tools/call") {
          return { result: { resultType: "complete", content: [{ type: "text", text: "ok" }] } };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();
    await session.callTool("echo", {}, { onProgress: () => {}, sideEffect: false });

    const call = recorded.find((r) => r.method === "tools/call")!;
    const meta = call.params._meta as Record<string, unknown>;
    expect(typeof meta.progressToken).toBe("string");
    expect(meta[META_PROTOCOL_VERSION]).toBe("2026-07-28");

    await session.close();
  });

  it("falls back to initialize when the probe returns a non-modern error", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { error: { code: -32601, message: "Method not found" } };
        }
        if (req.method === "initialize") {
          return {
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "legacy-srv", version: "1.0" },
            },
          };
        }
        if (req.method === "tools/list") return { result: { tools: TOOLS } };
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "legacy", transport: clientT });
    await session.connect();

    expect(session.protocolVersion).toBe("2025-06-18");
    expect(session.isModern).toBe(false);
    expect(recorded.map((r) => r.method)).toEqual([
      "server/discover",
      "initialize",
      "notifications/initialized",
    ]);

    await session.discoverCatalog();

    // Legacy requests must NOT carry modern per-request metadata.
    const listReq = recorded.find((r) => r.method === "tools/list")!;
    expect(listReq.params._meta).toBeUndefined();

    await session.close();
  });

  it("does NOT fall back when the server returns UnsupportedProtocolVersion", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return {
            error: {
              code: MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
              message: "Unsupported protocol version",
              data: { supported: ["2026-07-28"], requested: "2026-07-28" },
            },
          };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    // A modern-only error proves the server is modern, so downgrading to `initialize` is wrong.
    await expect(session.connect()).rejects.toMatchObject({
      code: "unsupported_protocol_version",
    });
    expect(recorded.some((r) => r.method === "initialize")).toBe(false);

    await session.close();
  });

  it("falls back when discover advertises only legacy versions", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2025-11-25"], capabilities: { tools: {} } } };
        }
        if (req.method === "initialize") {
          return {
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "dual", version: "1.0" },
            },
          };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "dual", transport: clientT });
    await session.connect();
    expect(session.isModern).toBe(false);
    expect(recorded.some((r) => r.method === "initialize")).toBe(true);

    await session.close();
  });

  it("treats an absent resultType as complete", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        // No `resultType` at all: pre-2026 shape.
        if (req.method === "tools/call") {
          return { result: { content: [{ type: "text", text: "legacy-shape" }] } };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();
    const res = await session.callTool("echo", {}, { sideEffect: false });
    expect(res.content[0]).toEqual({ type: "text", text: "legacy-shape" });

    await session.close();
  });

  it("drives the MRTR loop with a new request id and echoes requestState verbatim", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];
    let round = 0;

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        if (req.method === "tools/call") {
          round++;
          if (round === 1) {
            return {
              result: {
                resultType: "input_required",
                inputRequests: {
                  login: {
                    method: "elicitation/create",
                    params: { mode: "form", message: "username?" },
                  },
                },
                requestState: "opaque-blob-xyz",
              },
            };
          }
          return { result: { resultType: "complete", content: [{ type: "text", text: "done" }] } };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({
      serverId: "modern",
      transport: clientT,
      onInputRequired: async () => ({ login: { action: "accept", content: { name: "octocat" } } }),
    });
    await session.connect();
    const res = await session.callTool("echo", {}, { sideEffect: false });

    expect(res.content[0]).toEqual({ type: "text", text: "done" });

    const calls = recorded.filter((r) => r.method === "tools/call");
    expect(calls.length).toBe(2);
    // MRTR retries are independent requests, so the JSON-RPC id MUST differ.
    expect(calls[0]!.id).not.toBe(calls[1]!.id);
    expect(calls[1]!.params.requestState).toBe("opaque-blob-xyz");
    expect(calls[1]!.params.inputResponses).toEqual({
      login: { action: "accept", content: { name: "octocat" } },
    });

    await session.close();
  });

  it("fails cleanly when input_required arrives with no handler", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        if (req.method === "tools/call") {
          return {
            result: {
              resultType: "input_required",
              inputRequests: { a: { method: "elicitation/create", params: {} } },
            },
          };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();
    await expect(session.callTool("echo", {}, { sideEffect: false })).rejects.toMatchObject({
      code: "input_required_unsatisfied",
    });

    await session.close();
  });

  it("rejects server-initiated requests in modern mode", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];
    let serverSawError: number | null = null;

    void serverT.start({
      onMessage: (msg: JsonRpcMessage) => {
        if ("method" in msg && "id" in msg) {
          recorded.push({ method: msg.method, params: msg.params ?? {}, id: msg.id });
          if (msg.method === "server/discover") {
            void serverT.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } },
            });
          }
          return;
        }
        if ("id" in msg && "error" in msg) {
          serverSawError = msg.error.code;
        }
      },
      onError: () => {},
      onClose: () => {},
    });

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();

    // 2026-07-28 removed server-initiated requests; servers must use MRTR instead.
    await serverT.send({ jsonrpc: "2.0", id: 999, method: "roots/list", params: {} });
    await new Promise((r) => setTimeout(r, 20));
    expect(serverSawError).toBe(-32601);

    await session.close();
  });

  it("routes subscription notifications by subscriptionId", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        return null; // `subscriptions/listen` stays open; never answered.
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();

    const received: string[] = [];
    const handle = await session.listen(
      { toolsListChanged: true },
      (note) => received.push(note.method),
    );

    const listenReq = recorded.find((r) => r.method === "subscriptions/listen")!;
    expect(listenReq.params.notifications).toEqual({ toolsListChanged: true });

    await serverT.send({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
      params: { _meta: { [META_SUBSCRIPTION_ID]: listenReq.id } },
    });
    // A notification for a different subscription must not be delivered here.
    await serverT.send({
      jsonrpc: "2.0",
      method: "notifications/prompts/list_changed",
      params: { _meta: { [META_SUBSCRIPTION_ID]: 4242 } },
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(received).toEqual(["notifications/tools/list_changed"]);

    await handle.close();
    await session.close();
  });

  it("refuses subscriptions/listen on a legacy server", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { error: { code: -32601, message: "Method not found" } };
        }
        if (req.method === "initialize") {
          return {
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "legacy", version: "1.0" },
            },
          };
        }
        if (req.method === "ping") return { result: {} };
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "legacy", transport: clientT });
    await session.connect();

    // `ping` still exists for legacy servers.
    await expect(session.ping()).resolves.toBeUndefined();
    // `subscriptions/listen` is 2026-07-28 only.
    await expect(session.listen({}, () => {})).rejects.toMatchObject({ code: "protocol_error" });

    await session.close();
  });

  it("refuses ping on a modern server", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();
    // Removed from the core protocol in 2026-07-28; must fail locally, not on the wire.
    await expect(session.ping()).rejects.toMatchObject({ code: "protocol_error" });
    expect(recorded.some((r) => r.method === "ping")).toBe(false);

    await session.close();
  });

  it("rejects a repeated pagination cursor instead of looping", async () => {
    const [clientT, serverT] = createInMemoryTransportPair();
    const recorded: RecordedRequest[] = [];

    attachScriptedServer(
      serverT,
      (req) => {
        if (req.method === "server/discover") {
          return { result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
        }
        if (req.method === "tools/list") {
          // Always hands back the same cursor: a naive client loops until the page cap.
          return { result: { tools: TOOLS, nextCursor: "same-cursor" } };
        }
        return { error: { code: -32601, message: "nope" } };
      },
      recorded,
    );

    const session = new McpClientSession({ serverId: "modern", transport: clientT });
    await session.connect();
    await expect(session.listAllTools()).rejects.toMatchObject({ code: "protocol_error" });

    await session.close();
  });
});
