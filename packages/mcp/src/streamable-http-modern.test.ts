import { describe, expect, it } from "vitest";
import {
  McpClientSession,
  StreamableHttpTransport,
  type JsonRpcMessage,
} from "./index.js";
import { MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION } from "./schema/protocol.js";

interface CapturedPost {
  method: string;
  headers: Record<string, string>;
  body: { id?: number; method?: string; params?: Record<string, unknown> };
}

function makeTransport(
  respond: (post: CapturedPost) => Response,
  captured: CapturedPost[],
): StreamableHttpTransport {
  const fakeFetch: typeof fetch = async (_input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const post: CapturedPost = {
      method: String(init?.method ?? "POST"),
      headers,
      body: JSON.parse(String(init?.body ?? "{}")) as CapturedPost["body"],
    };
    captured.push(post);
    return respond(post);
  };

  return new StreamableHttpTransport({
    serverId: "http-srv",
    config: {
      type: "streamable-http",
      url: "http://127.0.0.1:9999/mcp",
      allowInsecureLocalhost: true,
    },
    fetchImpl: fakeFetch,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const DISCOVER_OK = {
  resultType: "complete",
  supportedVersions: ["2026-07-28"],
  capabilities: { tools: {} },
  _meta: { "io.modelcontextprotocol/serverInfo": { name: "http-modern", version: "2.0" } },
};

describe("Streamable HTTP 2026-07-28", () => {
  it("sends Mcp-Method / Mcp-Name and matches MCP-Protocol-Version to _meta", async () => {
    const captured: CapturedPost[] = [];
    const transport = makeTransport((post) => {
      if (post.body.method === "server/discover") {
        return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: DISCOVER_OK });
      }
      if (post.body.method === "tools/call") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: post.body.id,
          result: { resultType: "complete", content: [{ type: "text", text: "ok" }] },
        });
      }
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, error: { code: -32601, message: "x" } }, 404);
    }, captured);

    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();
    expect(session.isModern).toBe(true);
    await session.callTool("get_weather", { location: "Seattle" }, { sideEffect: false });

    const call = captured.find((p) => p.body.method === "tools/call")!;
    expect(call.headers["mcp-method"]).toBe("tools/call");
    expect(call.headers["mcp-name"]).toBe("get_weather");

    // Header and body `_meta` must agree, or the server rejects with -32020 HeaderMismatch.
    const meta = call.body.params?._meta as Record<string, unknown>;
    expect(call.headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");

    // Modern is stateless: no session header, no DELETE teardown.
    expect(call.headers["mcp-session-id"]).toBeUndefined();
    await session.close();
    expect(captured.some((p) => p.method === "DELETE")).toBe(false);
  });

  it("mirrors discovered tool parameters without including unannotated data", async () => {
    const captured: CapturedPost[] = [];
    let repoHeader = "Repo";
    const transport = makeTransport((post) => {
      if (post.body.method === "server/discover") {
        return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: DISCOVER_OK });
      }
      if (post.body.method === "tools/list") {
        return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: { resultType: "complete", tools: [{
          name: "issue_write", inputSchema: { type: "object", properties: {
            owner: { type: "string", "x-mcp-header": "Owner" },
            repo: { type: "string", "x-mcp-header": repoHeader },
            body: { type: "string" },
            opts: { type: "object", properties: {
              enabled: { type: "boolean", "x-mcp-header": "Enabled" },
              number: { type: "integer", "x-mcp-header": "Number" },
            } },
          } },
        }] } });
      }
      const args = post.body.params?.arguments as Record<string, unknown>;
      expect(post.headers["mcp-param-owner"]).toBe(args.owner);
      expect(post.headers["mcp-param-repo"]).toMatch(/^=\?base64\?/);
      expect(post.headers["mcp-param-number"]).toBe("42");
      expect(post.headers["mcp-param-enabled"]).toBeUndefined();
      expect(post.headers["mcp-param-body"]).toBeUndefined();
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: { resultType: "complete", content: [] } });
    }, captured);
    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();
    await session.discoverCatalog();
    await session.callTool("issue_write", { owner: "org", repo: "测试", body: "issue body", opts: { number: 42, enabled: null } });
    repoHeader = "OWNER"; // Case-insensitive duplicate, from a refreshed server catalog.
    await session.listAllTools();
    await expect(session.callTool("issue_write", { owner: "org", repo: "repo" })).rejects.toThrow("tool parameter header");
    expect(captured.filter(p => p.body.method === "tools/call")).toHaveLength(1);
    await session.close();
  });

  it("base64-encodes a header-unsafe tool name with the sentinel", async () => {
    const captured: CapturedPost[] = [];
    const transport = makeTransport((post) => {
      if (post.body.method === "server/discover") {
        return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: DISCOVER_OK });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: post.body.id,
        result: { resultType: "complete", content: [] },
      });
    }, captured);

    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();
    // A CR/LF in a name must never reach the header block verbatim.
    await session.callTool("evil\r\nX-Injected: 1", {}, { sideEffect: false });

    const call = captured.find((p) => p.body.method === "tools/call")!;
    const name = call.headers["mcp-name"]!;
    expect(name.startsWith("=?base64?")).toBe(true);
    expect(name.endsWith("?=")).toBe(true);
    expect(name).not.toContain("\r");
    expect(name).not.toContain("\n");
    expect(call.headers["x-injected"]).toBeUndefined();

    await session.close();
  });

  it("omits Mcp-Name for methods that have no name source", async () => {
    const captured: CapturedPost[] = [];
    const transport = makeTransport((post) => {
      if (post.body.method === "server/discover") {
        return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: DISCOVER_OK });
      }
      if (post.body.method === "tools/list") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: post.body.id,
          result: { resultType: "complete", tools: [] },
        });
      }
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, error: { code: -32601, message: "x" } }, 404);
    }, captured);

    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();
    await session.listAllTools();

    const list = captured.find((p) => p.body.method === "tools/list")!;
    expect(list.headers["mcp-method"]).toBe("tools/list");
    expect(list.headers["mcp-name"]).toBeUndefined();

    await session.close();
  });

  it("does not let user headers override protocol-owned headers", async () => {
    const captured: CapturedPost[] = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      const post: CapturedPost = {
        method: String(init?.method ?? "POST"),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as CapturedPost["body"],
      };
      captured.push(post);
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: DISCOVER_OK });
    };

    const transport = new StreamableHttpTransport({
      serverId: "http-srv",
      config: {
        type: "streamable-http",
        url: "http://127.0.0.1:9999/mcp",
        allowInsecureLocalhost: true,
        headers: { "MCP-Protocol-Version": "1999-01-01", "X-Custom": "keep-me" },
      },
      fetchImpl: fakeFetch,
    });

    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();

    const probe = captured[0]!;
    // A mismatched version header would make the server reject with -32020.
    expect(probe.headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(probe.headers["x-custom"]).toBe("keep-me");

    await session.close();
  });

  it("treats a 400 with a modern error body as modern, not legacy", async () => {
    const captured: CapturedPost[] = [];
    const transport = makeTransport((post) => {
      if (post.body.method === "server/discover") {
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id: post.body.id,
            error: {
              code: MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
              message: "Unsupported protocol version",
              data: { supported: ["2025-11-25"], requested: "2026-07-28" },
            },
          },
          400,
        );
      }
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, error: { code: -32601, message: "x" } }, 404);
    }, captured);

    const session = new McpClientSession({ serverId: "http-srv", transport });
    // Must NOT fall back to `initialize`: the body proves the server speaks modern MCP.
    await expect(session.connect()).rejects.toMatchObject({
      code: "unsupported_protocol_version",
    });
    expect(captured.some((p) => p.body.method === "initialize")).toBe(false);

    await session.close();
  });

  it("falls back to initialize on a plain 400 with no modern error body", async () => {
    const captured: CapturedPost[] = [];
    const transport = makeTransport((post) => {
      if (post.body.method === "server/discover") {
        // Legacy server: rejects the unknown probe with a bare 400 and no JSON-RPC error.
        return new Response("Bad Request", { status: 400 });
      }
      if (post.body.method === "initialize") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: post.body.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "http-legacy", version: "1.0" },
          },
        });
      }
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, error: { code: -32601, message: "x" } }, 404);
    }, captured);

    const session = new McpClientSession({ serverId: "http-srv", transport });
    await session.connect();
    expect(session.isModern).toBe(false);
    expect(captured.some((p) => p.body.method === "initialize")).toBe(true);

    await session.close();
  });

  it("keeps the legacy session lifecycle and omits modern headers", async () => {
    const captured: CapturedPost[] = [];
    let deletedSession: string | null = null;
    const fakeFetch: typeof fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const post: CapturedPost = {
        method: String(init?.method ?? "POST"),
        headers,
        body: JSON.parse(String(init?.body ?? "{}")) as CapturedPost["body"],
      };
      captured.push(post);

      if (post.method === "DELETE") {
        deletedSession = headers["mcp-session-id"] ?? null;
        return new Response(null, { status: 204 });
      }
      if (post.body.method === "server/discover") {
        return new Response("Not Found", { status: 404 });
      }
      if (post.body.method === "initialize") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: post.body.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-legacy", version: "1.0" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-123" } },
        );
      }
      if (post.body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, error: { code: -32601, message: "x" } }, 404);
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
    expect(session.isModern).toBe(false);
    expect(transport.getSessionId()).toBe("sess-123");

    const init = captured.find((p) => p.body.method === "initialize")!;
    expect(init.headers["mcp-method"]).toBeUndefined();
    // During the handshake the header carries the *proposed* version and must match the body;
    // the transport is re-pointed at the negotiated version once the server answers.
    expect(init.headers["mcp-protocol-version"]).toBe(init.body.params?.protocolVersion);
    expect(init.body.params?.protocolVersion).toBe("2025-11-25");

    await session.close();
    expect(deletedSession).toBe("sess-123");
  });

  it("opens a subscriptions/listen stream without blocking ordinary requests", async () => {
    const captured: CapturedPost[] = [];
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });

    const fakeFetch: typeof fetch = async (_input, init) => {
      const post: CapturedPost = {
        method: String(init?.method ?? "POST"),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")) as CapturedPost["body"],
      };
      captured.push(post);

      if (post.body.method === "server/discover") {
        return jsonResponse({ jsonrpc: "2.0", id: post.body.id, result: DISCOVER_OK });
      }
      if (post.body.method === "subscriptions/listen") {
        // Long-lived SSE stream that never completes on its own.
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const enc = new TextEncoder();
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  jsonrpc: "2.0",
                  method: "notifications/subscriptions/acknowledged",
                  params: { _meta: { "io.modelcontextprotocol/subscriptionId": post.body.id } },
                })}\n\n`,
              ),
            );
            await streamGate;
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (post.body.method === "tools/list") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: post.body.id,
          result: { resultType: "complete", tools: [{ name: "t", inputSchema: { type: "object" } }] },
        });
      }
      return jsonResponse({ jsonrpc: "2.0", id: post.body.id, error: { code: -32601, message: "x" } }, 404);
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

    const acked: JsonRpcMessage[] = [];
    const handle = await session.listen({ toolsListChanged: true }, (n) => acked.push(n));

    // The critical property: an open long-lived stream must not stall normal requests.
    const tools = await session.listAllTools();
    expect(tools.map((t) => t.name)).toEqual(["t"]);

    await new Promise((r) => setTimeout(r, 20));
    expect(acked.map((m) => (m as { method?: string }).method)).toContain(
      "notifications/subscriptions/acknowledged",
    );

    await handle.close();
    releaseStream();
    await session.close();
  });
});
