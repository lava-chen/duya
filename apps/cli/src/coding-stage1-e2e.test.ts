import { codingPresentation } from "@duya/agent-coding/presentation";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CODING_PROTOCOL_ID,
  CODING_TRAITS,
  type CodingStateEntryData,
} from "../../../agents/coding/src/protocol.js";
import { resolveCodingAgentBin, resolveCodingAgentHarness } from "@duya/agent-coding/registration";
import type { GrantSpec } from "@duya-ai/protocol";
import { ensureLocalHost } from "@duya/client/host";
import { resolveKerneldBinary } from "@duya/client/host";

const ALLOW_ALL_CONSTRAINTS: GrantSpec["constraints"] = {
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

function makeAllowGrant(resourcePattern: string): GrantSpec {
  return {
    resource_pattern: resourcePattern,
    actions: ["*"],
    policy: "allow",
    constraints: ALLOW_ALL_CONSTRAINTS,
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

describe.skipIf(!kerneldExists)("Stage 1 Cross-Process E2E", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let dataDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let crashInFlightHold: (() => void) | null = null;
  let crashSignalHit = false;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-stage1-e2e-"));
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
        messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> | null }>;
      };

      const messageText = (message: (typeof body.messages)[number] | undefined): string => {
        const content = message?.content;
        if (typeof content === "string") return content;
        return content?.filter(part => part.type === "text").map(part => part.text ?? "").join("") ?? "";
      };
      const messages = body.messages;
      // Coding may append a standalone runtime context after a tool result.
      const lastUserIdx = messages.findLastIndex(message =>
        message.role === "user" && !/^<(?:runtime_context|coding_runtime_update)>/.test(messageText(message).trimStart()));
      const lastUser = messageText(messages[lastUserIdx]);
      const toolCount =
        lastUserIdx >= 0
          ? messages.slice(lastUserIdx + 1).filter((m) => m.role === "tool").length
          : 0;

      res.writeHead(200, { "content-type": "text/event-stream" });

      const sendChunk = (obj: unknown) => {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };

      if (lastUser.includes("create_and_edit")) {
        if (toolCount === 0) {
          sendChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_write",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: "/workspace/hello.txt",
                          data: "hello world\n",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          sendChunk({
            choices: [{ finish_reason: "tool_calls", delta: {} }],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          });
        } else if (toolCount === 1) {
          sendChunk({ choices: [{ delta: { tool_calls: [{
            index: 0, id: "call_read",
            function: { name: "read", arguments: JSON.stringify({ path: "/workspace/hello.txt" }) },
          }] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else if (toolCount === 2) {
          const receipt = messageText(messages.findLast(message => message.role === "tool"));
          const version = /text-v1:[0-9a-f]{64}/u.exec(receipt)?.[0];
          if (!version) {
            res.end();
            return;
          }
          sendChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_edit",
                      function: {
                        name: "edit",
                        arguments: JSON.stringify({
                          path: "/workspace/hello.txt",
                          version,
                          oldText: "world",
                          newText: "duya",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          sendChunk({
            choices: [{ finish_reason: "tool_calls", delta: {} }],
            usage: { prompt_tokens: 120, completion_tokens: 25 },
          });
        } else {
          sendChunk({ choices: [{ delta: { content: "Streamed " } }] });
          await new Promise((r) => setTimeout(r, 20));
          sendChunk({ choices: [{ delta: { content: "complete!" } }] });
          sendChunk({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 150, completion_tokens: 10 },
          });
        }
      } else if (lastUser.includes("crash_recovery")) {
        if (toolCount === 0) {
          sendChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_crash_write",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: "/workspace/crash.txt",
                          data: "persisted-before-kill",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          sendChunk({
            choices: [{ finish_reason: "tool_calls", delta: {} }],
            usage: { prompt_tokens: 50, completion_tokens: 15 },
          });
        } else if (!crashSignalHit) {
          crashSignalHit = true;
          // Hold this response open until the test SIGKILLs the harness process.
          await new Promise<void>((resolve) => {
            crashInFlightHold = resolve;
            res.on("close", resolve);
          });
          return;
        } else {
          sendChunk({ choices: [{ delta: { content: "Recovered cleanly!" } }] });
          sendChunk({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 80, completion_tokens: 8 },
          });
        }
      } else if (lastUser.includes("follow_up_after_park")) {
        const sawPrevious = messages.some(
          (message) => messageText(message).includes("Streamed complete!"),
        );
        sendChunk({
          choices: [{ delta: { content: sawPrevious ? "Woke with full context!" : "Missing context!" } }],
        });
        sendChunk({
          choices: [{ finish_reason: "stop", delta: {} }],
          usage: { prompt_tokens: 90, completion_tokens: 8 },
        });
      } else {
        sendChunk({ choices: [{ delta: { content: "ok" } }] });
        sendChunk({
          choices: [{ finish_reason: "stop", delta: {} }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        });
      }

      res.write("data: [DONE]\n\n");
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockServer.address() as { port: number };
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    crashInFlightHold?.();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("forks a previous Coding checkpoint and only resends the edited input on the new actor", async () => {
    const host = await ensureLocalHost({
      dataDir,
      ephemeral: true,
      harnesses: [resolveCodingAgentHarness({ idleMs: 120 })],
      profiles: [{ id: "default", protocol: "openai", upstreamModel: "gpt-4o", baseUrl: mockBaseUrl, apiKey: "test" }],
    });
    try {
      const client = host.sessions.withPresentation(codingPresentation);
      const spawned = await client.createSession({
        harnessSpec: { type: "template", name: host.defaultHarnessName! },
        protocol: CODING_PROTOCOL_ID, traits: [...CODING_TRAITS],
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_only" }],
        grants: [makeAllowGrant("/models/*"), makeAllowGrant("/fs")],
      });
      const original = await client.openSession(spawned.actor_id);
      const prompt = (text: string) => ({ kind: "user_msg", content: [{ type: "text", text }] });
      const messages = (session: typeof original) => session.store.getSnapshot().entries.flatMap(entry => {
        if (entry.kind !== "conversation.user_msg") return [];
        return [entry.data as Extract<CodingStateEntryData, { kind: "conversation.user_msg" }>];
      });
      const texts = (session: typeof original) => messages(session).map(msg => msg.content.find(b => b.type === "text")?.text);
      await original.send(prompt("keep this first request"));
      await waitFor(() => messages(original).length === 1 && original.store.getSnapshot().status === "PARKED", "first request parked");
      await original.send(prompt("original second request"));
      await waitFor(() => messages(original).length === 2 && original.store.getSnapshot().status === "PARKED", "second request parked");
      const firstReply = original.store.getSnapshot().entries.find(entry => entry.kind === "conversation.assistant_turn");
      const answerCheckpoint = (firstReply?.data as Extract<CodingStateEntryData, { kind: "conversation.assistant_turn" }>)?.forkCheckpoint;
      expect(answerCheckpoint).toEqual(expect.any(Number));
      const answerFork = await original.fork({ atCpSeq: answerCheckpoint });
      const answerSession = await client.openSession(answerFork.actor_id);
      try {
        expect(texts(answerSession)).toEqual(["keep this first request"]);
        expect(answerSession.store.getSnapshot().entries.some(entry => entry.entry_id === firstReply?.entry_id)).toBe(true);
      } finally { await answerSession.close(); }
      const checkpoint = messages(original)[1]?.editForkCheckpoint;
      expect(checkpoint).toEqual(expect.any(Number));
      const spawnedBranch = await original.fork({ atCpSeq: checkpoint });
      const branch = await client.openSession(spawnedBranch.actor_id);
      try {
        expect(texts(branch)).toEqual(["keep this first request"]);
        await branch.send(prompt("revised second request"), "coding-edit-fork:test");
        await waitFor(() => messages(branch).length === 2 && branch.store.getSnapshot().status === "PARKED", "branch request parked");
        expect(texts(branch)).toEqual(["keep this first request", "revised second request"]);
        expect(texts(original)).toEqual(["keep this first request", "original second request"]);
      } finally {
        await branch.close();
        await original.close();
      }
    } finally { await host.dispose(); }
  }, 25_000);

  it("runs streaming, /fs write+edit CAS, SIGKILL crash recovery, park+wake, and concurrent clients", async () => {
    const codingHarness = resolveCodingAgentHarness({ idleMs: 700 });
    const host1 = await ensureLocalHost({
      dataDir,
      ephemeral: true,
      harnesses: [codingHarness],
      profiles: [
        {
          id: "default",
          protocol: "openai",
          upstreamModel: "gpt-4o",
          baseUrl: mockBaseUrl,
          apiKey: "test",
        },
      ],
    });

    // R6: Second concurrent client connecting to same kernel must reuse existing /models/default without PROVIDER_CONFLICT.
    const host2 = await ensureLocalHost({
      dataDir,
      ephemeral: false,
      harnesses: [codingHarness],
      profiles: [
        {
          id: "default",
          protocol: "openai",
          upstreamModel: "gpt-4o",
          baseUrl: mockBaseUrl,
          apiKey: "test",
        },
      ],
    });

    try {
      const spawned = await host1.sessions.createSession({
        harnessSpec: { type: "template", name: host1.defaultHarnessName! },
        protocol: CODING_PROTOCOL_ID,
        traits: [...CODING_TRAITS],
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
        grants: [makeAllowGrant("/models/*"), makeAllowGrant("/fs"), makeAllowGrant("/process")],
      });

      const session = await host1.sessions.withPresentation(codingPresentation).openSession(spawned.actor_id);
      expect(session.protocol).toBe(CODING_PROTOCOL_ID);
      expect(session.traits).toEqual([...CODING_TRAITS]);

      let sawStreamingDelta = false;
      const unsub = session.store.subscribe(() => {
        const snap = session.store.getSnapshot();
        for (const eph of Object.values(snap.ephemeralByCallId)) {
          if (eph.kind === "model" && eph.text.includes("Streamed")) {
            sawStreamingDelta = true;
          }
        }
      });

      // Gate 1 & 2: Streaming deltas -> atomic deduplication + real /fs write & edit (ETag CAS).
      await session.send({
        kind: "user_msg",
        content: [{ type: "text", text: "create_and_edit" }],
      });

      const completedTurn = await waitFor(() => {
        const snap = session.store.getSnapshot();
        return snap.entries.find(
          (e) =>
            e.kind === "conversation.assistant_turn" &&
            (e.data as CodingStateEntryData & { stopReason?: string }).stopReason === "end_turn",
        );
      }, "turn 1 completion");

      expect(sawStreamingDelta, JSON.stringify(completedTurn.data)).toBe(true);
      expect(session.store.getSnapshot().ephemeralByCallId).toEqual({});
      expect(fs.readFileSync(path.join(workspaceDir, "hello.txt"), "utf8")).toBe("hello duya\n");

      // Gate 4: Idle park -> ACTOR_PARKED -> follow-up wakes Harness with full context.
      await waitFor(
        () => session.store.getSnapshot().status === "PARKED",
        "actor parked after idle timeout",
      );

      await session.send({
        kind: "user_msg",
        content: [{ type: "text", text: "follow_up_after_park" }],
      });

      const wakeReply = await waitFor(() => {
        const snap = session.store.getSnapshot();
        return snap.entries.find((e) => {
          if (e.kind !== "conversation.assistant_turn") return false;
          const d = e.data as Extract<CodingStateEntryData, { kind: "conversation.assistant_turn" }>;
          return d.content.some(
            (b) => b.type === "text" && b.text.includes("Woke with full context!"),
          );
        });
      }, "wake after park with context");
      expect(wakeReply).toBeDefined();

      // Closing non-ephemeral host2 must NOT tear down shared daemon or providers.
      await host2.dispose();
      const healthAfterHost2 = await host1.client.health();
      expect(healthAfterHost2.mounted_providers).toBeGreaterThanOrEqual(1);

      // Gate 3: SIGKILL mid-model-call -> Kernel respawns -> preserves the unknown request without replay; an explicit new turn recovers
      await session.send({
        kind: "user_msg",
        content: [{ type: "text", text: "crash_recovery" }],
      });

      await waitFor(() => crashSignalHit, "mock server holding 2nd model request");
      const literalPattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Other suites and local sessions can run the same Coding executable.
      const kernelPattern = `duya-kerneld serve --data-dir ${literalPattern(dataDir)} `;
      const kernelPid = execFileSync("pgrep", ["-f", kernelPattern], { encoding: "utf8" }).trim();
      expect(kernelPid).toMatch(/^\d+$/);
      const harnessPattern = literalPattern(resolveCodingAgentBin());
      const harnessPid = Number(execFileSync("pgrep", ["-P", kernelPid, "-f", harnessPattern], { encoding: "utf8" }).trim());
      expect(Number.isInteger(harnessPid) && harnessPid > 0).toBe(true);
      process.kill(harnessPid, "SIGKILL");

      await waitFor(() => session.store.getSnapshot().entries.some(e =>
        e.kind === "common.system_note" &&
        (e.data as { detail?: { code?: string } } | null)?.detail?.code === "EFFECT_UNKNOWN"
      ), "unknown model outcome recorded after restart", 20_000);
      expect(session.store.getSnapshot().entries.some(e =>
        e.kind === "conversation.assistant_turn" && JSON.stringify(e.data).includes("Recovered cleanly!")
      )).toBe(false);

      // A fresh user message can wake the same session without resending the lost request.
      await session.send({ kind: "user_msg", content: [{ type: "text", text: "follow_up_after_park" }] });
      await waitFor(() => session.store.getSnapshot().entries.filter(e =>
        e.kind === "conversation.assistant_turn" && JSON.stringify(e.data).includes("Woke with full context!")
      ).length === 2, "explicit new turn after restart");
      expect(fs.readFileSync(path.join(workspaceDir, "crash.txt"), "utf8")).toBe(
        "persisted-before-kill",
      );

      unsub();
      await session.close();
    } finally {
      await host1.dispose();
    }
  }, 35_000);
});
