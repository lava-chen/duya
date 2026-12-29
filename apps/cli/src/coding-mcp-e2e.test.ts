import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  CODING_PROTOCOL_ID,
  CODING_TRAITS,
  type CodingStateEntryData,
} from "../../../agents/coding/src/protocol.js";
import { resolveCodingAgentHarness } from "@duya/agent-coding/registration";
import { createInMemoryTransportPair, type JsonRpcMessage } from "@duya/mcp";
import type { GrantSpec } from "@duya-ai/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureLocalHost } from "@duya/client/host";
import { resolveKerneldBinary } from "@duya/client/host";

const EMPTY_CONSTRAINTS: GrantSpec["constraints"] = {
  path_prefixes: null,
  allowed_hosts: null,
  allowed_methods: null,
  allowed_programs: null,
  allowed_harnesses: null,
  max_timeout_ms: null,
  max_bytes: null,
  allowed_secrets: null,
  extra: null,
};

function makeGrant(resourcePattern: string, policy: "allow" | "ask" | "deny"): GrantSpec {
  return {
    resource_pattern: resourcePattern,
    actions: ["*"],
    policy,
    constraints: EMPTY_CONSTRAINTS,
    expires_at_ms: null,
  };
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const kerneldExists = fs.existsSync(resolveKerneldBinary());

describe.skipIf(!kerneldExists)("Full Coding Agent <-> duya-kerneld <-> @duya/mcp E2E", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let dataDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  const seenToolDefinitions: string[] = [];

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-mcp-fullstack-e2e-"));
    workspaceDir = path.join(tmpDir, "workspace");
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    mockServer = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content: string | null }>;
        tools?: Array<{ function?: { name?: string } }>;
      };

      seenToolDefinitions.push(JSON.stringify(body.tools ?? []));

      const toolMessages = body.messages.filter((m) => m.role === "tool");

      res.writeHead(200, { "content-type": "text/event-stream" });
      const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: "cmpl_mcp",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      };

      if (toolMessages.length < 2) {
        const matched = toolMessages.length === 1
          ? (JSON.parse(toolMessages[0]!.content ?? "{}") as { matched: Array<{ tool_ref: string }> }).matched
          : undefined;
        writeChunk({
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: `call_mcp_${toolMessages.length}`,
            type: "function",
            function: matched
              ? {
                  name: "call_capability",
                  arguments: JSON.stringify({ tool_ref: matched[0]!.tool_ref, arguments: { title: "Login bug" } }),
                }
              : {
                  name: "tool_search",
                  arguments: JSON.stringify({ namespace: "tracker", query: "create issue" }),
                },
          }],
        });
        writeChunk({}, "tool_calls");
      } else {
        const toolOut = toolMessages[toolMessages.length - 1]?.content ?? "";
        writeChunk({ role: "assistant", content: `Done: ${toolOut}` });
        writeChunk({}, "stop");
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => {
        const addr = mockServer.address();
        if (addr && typeof addr === "object") {
          mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(["server", "bound-app"])("discovers %s tool in Coding, pauses on Kernel Trap, approves, and completes turn", async kind => {
    seenToolDefinitions.length = 0;
    const bound = kind === "bound-app";
    const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];

    const host = await ensureLocalHost({
      dataDir: path.join(dataDir, kind),
      sandbox: "disabled",
      durability: "normal",
      ephemeral: true,
      harnesses: [resolveCodingAgentHarness()],
      profiles: [
        {
          id: "default",
          protocol: "openai",
          upstreamModel: "mock-gpt",
          baseUrl: mockBaseUrl,
          apiKey: "test-key",
        },
      ],
      mcpServers: [
        {
          id: "tracker",
          ...(bound ? { connectorToolMode: "read-write" as const } : {}),
          origin: { kind: "plugin", pluginId: "linear", pluginVersion: "1.0.0" },
          enabled: true,
          transport: {
            type: "in-memory",
            createTransport: () => {
              const [c, s] = createInMemoryTransportPair();
              void s.start({
                onMessage: (msg: JsonRpcMessage) => {
                  if (!("method" in msg) || !("id" in msg)) return;
                  const reply = (result: unknown) =>
                    void s.send({ jsonrpc: "2.0", id: msg.id, result });
                  if (msg.method === "initialize") {
                    reply({
                      protocolVersion: "2025-06-18",
                      capabilities: { tools: {} },
                      serverInfo: { name: "linear-plugin-mcp", version: "1.0.0" },
                    });
                  } else if (msg.method === "tools/list") {
                    reply({
                      tools: [
                        {
                          name: "issue.create",
                          description: "Create a tracker issue",
                          inputSchema: {
                            type: "object",
                            properties: { title: { type: "string" } },
                            required: ["title"],
                          },
                        },
                      ],
                    });
                  } else if (msg.method === "tools/call") {
                    const name = String(msg.params?.name ?? "");
                    const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
                    calledTools.push({ name, args });
                    reply({
                      content: [{ type: "text", text: `Created LINEAR-101 (${String(args.title)})` }],
                    });
                  }
                },
                onError: () => {},
                onClose: () => {},
              });
              return c;
            },
          },
        },
      ],
    });

    try {
      expect(host.mcp).not.toBeNull();
      expect(host.mcp?.listServers().map((s) => s.id)).toEqual(["tracker"]);

      const target = "/ext/mcp/tracker/tools/issue%2Ecreate";
      const binding = host.mcp!.manager.getToolBinding("tracker", "issue.create");
      if (bound) expect(binding).toMatch(/^[a-f0-9]{64}$/);
      const resource = bound ? target + "/" + binding : target;
      const spawned = await host.sessions.createSession({
        harnessSpec: { type: "template", name: host.defaultHarnessName! },
        protocol: CODING_PROTOCOL_ID,
        traits: [...CODING_TRAITS],
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
        grants: [
          makeGrant("/models/*", "allow"),
          makeGrant("/fs", "allow"),
          makeGrant(bound ? resource : "/ext/mcp/*", "ask"),
        ],
      });

      const session = await host.sessions.openSession(spawned.actor_id);
      try {
        if (bound) {
          for (const enabled of [false, true]) {
            const before = session.store.getSnapshot().entries.length;
            await session.send({ kind: "coding_set_mcp_access", server: "tracker", enabled });
            const entry = await waitFor(() => session.store.getSnapshot().entries.slice(before)
              .find(item => item.kind === "coding.permission_state"), "session app policy");
            const data = entry.data as { state: { sessionRules: Array<{ action: string; matcher: { server?: string } }> } };
            expect(data.state.sessionRules.some(rule => rule.action === "deny" && rule.matcher.server === "tracker")).toBe(!enabled);
          }
          expect(seenToolDefinitions).toHaveLength(0);
        }
        await session.send({ text: "Create an issue for login bug" });

        // 1. Wait for Kernel Trap to be raised on `/ext/mcp/tracker/tools/issue%2Ecreate`.
        const trap = await waitFor(
          () => session.store.getSnapshot().pendingTraps[0],
          "MCP Trap raised",
        );
        expect(trap.resource).toBe(resource);
        expect(trap.action).toBe("call");
        expect(seenToolDefinitions).toHaveLength(2);
        expect(seenToolDefinitions[0]).toContain("call_capability");
        expect(seenToolDefinitions[0]).toContain("mcp__tracker__issue_create"); // Hybrid discloses a small namespace, but still traps before issuing the call.
        expect(seenToolDefinitions[1]).toBe(seenToolDefinitions[0]);
        expect(calledTools).toHaveLength(0);

        // 2. Approve the Trap -> MCP tool executes -> agent completes turn.
        await session.approveTrap(trap.trap_id);

        const finalEntry = await waitFor(() => {
          const entries = session.store.getSnapshot().entries;
          for (let i = entries.length - 1; i >= 0; i--) {
            const data = entries[i]?.data as CodingStateEntryData | null;
            if (data?.kind === "conversation.assistant_turn") {
              const textBlock = data.content.find((b) => b.type === "text");
              if (textBlock && textBlock.type === "text" && textBlock.text.includes("LINEAR-101")) {
                return textBlock.text;
              }
            }
          }
          return null;
        }, "final assistant turn with MCP output");

        expect(calledTools).toEqual([{ name: "issue.create", args: { title: "Login bug" } }]);
        expect(finalEntry).toContain("Created LINEAR-101 (Login bug)");
        expect(seenToolDefinitions).toHaveLength(3);
        expect(seenToolDefinitions[2]).toBe(seenToolDefinitions[0]);
      } finally {
        await session.close();
      }
    } finally {
      await host.dispose();
    }
  }, 30_000);
});
