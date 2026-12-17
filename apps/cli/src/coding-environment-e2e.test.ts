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
import { resolveCodingAgentHarness } from "@duya/agent-coding/registration";
import type { GrantSpec } from "@duya-ai/protocol";
import { createLocalWorkspaceBinding } from "@duya/client";
import { ensureLocalHost, type LocalHostHandle } from "@duya/client/host";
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

function makeGrant(
  resourcePattern: string,
  policy: GrantSpec["policy"],
  actions: string[] = ["*"],
): GrantSpec {
  return {
    resource_pattern: resourcePattern,
    actions,
    policy,
    constraints: ALLOW_ALL_CONSTRAINTS,
    expires_at_ms: null,
  };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("");
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  label: string,
  timeoutMs = 30_000,
  onTimeout?: () => string,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = check();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  const extra = onTimeout ? `\n${onTimeout()}` : "";
  throw new Error(`Timed out waiting for: ${label}${extra}`);
}

const kerneldExists = fs.existsSync(resolveKerneldBinary());
const bwrapExists = process.platform === "linux" && fs.existsSync("/usr/bin/bwrap");

describe.skipIf(!kerneldExists || !bwrapExists)("Environment-first Workspace & Trap E2E", () => {
  let tmpDir: string;
  let dataDir: string;
  let mockWsDir: string;
  let outsideDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let host: LocalHostHandle;
  const repoRoot = path.resolve(import.meta.dirname, "../../..");

  interface RecordedRequest {
    messages: Array<{ role: string; content: unknown; tool_calls?: unknown[] }>;
  }
  let recordedRequests: RecordedRequest[] = [];
  let prevOpenAiKey: string | undefined;
  let prevSshAuthSock: string | undefined;

  beforeAll(async () => {
    // Use /var/tmp when available so fixtures are not shadowed by per-actor /tmp isolation.
    const tmpBase = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
    tmpDir = fs.mkdtempSync(path.join(tmpBase, "duya-env-e2e-"));
    dataDir = path.join(tmpDir, "data");
    mockWsDir = path.join(tmpDir, "ws");
    outsideDir = path.join(tmpDir, "outside");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(mockWsDir, ".git/hooks"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(mockWsDir, ".env"), "GATE1_SECRET=super_secret_env_value\n");
    fs.writeFileSync(path.join(outsideDir, "sentinel.txt"), "outside-read-ok\n");

    prevOpenAiKey = process.env.OPENAI_API_KEY;
    prevSshAuthSock = process.env.SSH_AUTH_SOCK;
    process.env.OPENAI_API_KEY = "sk-gate1-must-be-stripped";
    process.env.SSH_AUTH_SOCK = "/tmp/gate1-fake-ssh-agent.sock";

    mockServer = http.createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RecordedRequest;
      recordedRequests.push(body);

      const messages = body.messages;
      let promptIdx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role !== "user") continue;
        const txt = extractText(m.content);
        if (
          txt.includes("gate1_repo_tests") ||
          txt.includes("gate1_boundaries") ||
          txt.includes("gate2_trap_approval")
        ) {
          promptIdx = i;
          break;
        }
      }
      const promptText = promptIdx >= 0 ? extractText(messages[promptIdx]?.content) : "";
      const toolResults =
        promptIdx >= 0 ? messages.slice(promptIdx + 1).filter((m) => m.role === "tool") : [];

      res.writeHead(200, { "content-type": "text/event-stream" });
      const sendChunk = (obj: unknown) => {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };
      const sendToolCall = (id: string, name: string, argsObj: unknown) => {
        sendChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id,
                    function: { name, arguments: JSON.stringify(argsObj) },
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
      };

      if (promptText.includes("gate1_repo_tests")) {
        const results = toolResults.map(row => {
          try { return JSON.parse(extractText(row.content)) as { job_id?: string; status?: string }; }
          catch { return {}; }
        });
        const last = results.at(-1);
        const completed = results.filter(result => result.status !== "running").length;
        if (last?.status === "running" && last.job_id) {
          sendToolCall(`call_wait_${toolResults.length}`, "bash_wait", { job_id: last.job_id });
        } else if (completed === 0) {
          sendToolCall("call_vitest", "bash", {
            command: "npx vitest run agents/coding/src/coding-actor.test.ts",
          });
        } else if (completed === 1) {
          sendToolCall("call_cargo", "bash", {
            // Keep the compilation inside this sandbox even when the host has
            // an out-of-workspace symlink for Cargo's default target directory.
            command: `set -e; target=$(mktemp -d); trap 'rm -rf "$target"' EXIT; PATH="$HOME/.cargo/bin:$PATH" cargo test --locked -j1 --target-dir "$target" --manifest-path kernel/Cargo.toml -p duya-protocol`,
          });
        } else {
          sendChunk({ choices: [{ delta: { content: "gate1_repo_tests_done" } }] });
          sendChunk({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 80, completion_tokens: 10 },
          });
        }
      } else if (promptText.includes("gate1_boundaries")) {
        if (toolResults.length === 0) {
          // Probe /fs read on alias /workspace/.env (must fail)
          sendToolCall("call_fs_env", "read", { path: "/workspace/.env" });
        } else if (toolResults.length === 1) {
          // Probe bash boundaries in one command:
          // 1) .env content masked, 2) ~/.ssh masked, 3) env stripped,
          // 4) outside write fails, 5) .git/hooks write fails, 6) outside read ok.
          const sshPath = path.join(os.homedir(), ".ssh");
          const script = [
            `echo "ENV_FILE_CONTENT=$(cat '${path.join(mockWsDir, ".env")}' 2>&1 || true)"`,
            `echo "SSH_LS=$(ls -A '${sshPath}' 2>&1 || true)"`,
            `echo "HAS_OPENAI=$(env | grep -E '^OPENAI_API_KEY=' || true)"`,
            `echo "HAS_SSH_SOCK=$(env | grep -E '^SSH_AUTH_SOCK=' || true)"`,
            `echo "HAS_DUYA=$(env | grep -E '^DUYA_' || true)"`,
            `(echo nope > '${path.join(outsideDir, "hack.txt")}' 2>/dev/null && echo OUTSIDE_WRITE=OK || echo OUTSIDE_WRITE=DENIED)`,
            `(echo nope > '${path.join(mockWsDir, ".git/hooks/pre-commit")}' 2>/dev/null && echo HOOK_WRITE=OK || echo HOOK_WRITE=DENIED)`,
            `echo "OUTSIDE_READ=$(cat '${path.join(outsideDir, "sentinel.txt")}' 2>&1)"`,
          ].join(" && ");
          sendToolCall("call_bash_boundaries", "bash", { command: script });
        } else {
          sendChunk({ choices: [{ delta: { content: "gate1_boundaries_done" } }] });
          sendChunk({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 80, completion_tokens: 10 },
          });
        }
      } else if (promptText.includes("gate2_trap_approval")) {
        if (toolResults.length === 0) {
          sendToolCall("call_trap_bash", "bash", { command: "echo trap-approved-ok" });
        } else {
          sendChunk({ choices: [{ delta: { content: "Trap approved and executed!" } }] });
          sendChunk({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 60, completion_tokens: 8 },
          });
        }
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

    const codingHarness = resolveCodingAgentHarness({ idleMs: 2_000 });
    host = await ensureLocalHost({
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
  }, 30_000);

  afterAll(async () => {
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
    if (prevSshAuthSock === undefined) delete process.env.SSH_AUTH_SOCK;
    else process.env.SSH_AUTH_SOCK = prevSshAuthSock;

    await host?.dispose();
    await new Promise<void>((resolve) => mockServer?.close(() => resolve()));
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("Gate 1a: runs vitest and cargo test inside workspace profile sandbox", async () => {
    recordedRequests = [];
    const spawned = await host.sessions.createSession({
      harnessSpec: { type: "template", name: host.defaultHarnessName! },
      protocol: CODING_PROTOCOL_ID,
      traits: [...CODING_TRAITS],
      mounts: [{ virtual_path: "/workspace", host_path: repoRoot, mode: "read_write" }],
      environment: createLocalWorkspaceBinding(repoRoot, "workspace"),
      grants: [makeGrant("/models/*", "allow"), makeGrant("/fs", "allow"), makeGrant("/process", "allow")],
    });

    const session = await host.sessions.openSession(spawned.actor_id);
    try {
      // Keep the inner Coding policy out of these Kernel sandbox assertions.
      await session.send({ kind: "coding_set_permission_mode", mode: "full-pass" });
      await session.send({
        kind: "user_msg",
        content: [{ type: "text", text: "gate1_repo_tests" }],
      });

      await waitFor(() => {
        const snap = session.store.getSnapshot();
        return snap.entries.find((e) => {
          if (e.kind !== "conversation.assistant_turn") return false;
          const d = e.data as Extract<CodingStateEntryData, { kind: "conversation.assistant_turn" }>;
          return d.stopReason === "end_turn" && d.content.some((b) => b.type === "text" && b.text.includes("gate1_repo_tests_done"));
        });
      }, "gate1_repo_tests completion", 90_000);

      const toolResults = session.store
        .getSnapshot()
        .entries.filter((e) => e.kind === "conversation.tool_result")
        .map((e) => e.data as Extract<CodingStateEntryData, { kind: "conversation.tool_result" }>);

      const completed = toolResults.filter(tr =>
        typeof tr.output !== "object" || tr.output === null || !("status" in tr.output) || tr.output.status !== "running");
      expect(completed).toHaveLength(2);
      for (const tr of completed) {
        expect(tr.ok, `tool ${tr.toolCallId} failed: ${JSON.stringify(tr)}`).toBe(true);
        if (typeof tr.output === "string") {
          expect(tr.output).toContain('"exit_code": 0');
          expect(tr.output).toContain('"sandboxed": true');
          expect(tr.output).toContain('"profile": "workspace"');
        } else {
          const out = tr.output as { exit_code?: number; sandboxed?: boolean; sandbox?: { profile?: string } };
          expect(out.exit_code).toBe(0);
          expect(out.sandboxed).toBe(true);
          expect(out.sandbox?.profile).toBe("workspace");
        }
      }
    } finally {
      await session.close();
    }
  }, 100_000);

  it("Gate 1b: enforces /workspace/.env deny, ~/.ssh mask, env var stripping, outside write deny, and .git/hooks ro", async () => {
    recordedRequests = [];
    const spawned = await host.sessions.createSession({
      harnessSpec: { type: "template", name: host.defaultHarnessName! },
      protocol: CODING_PROTOCOL_ID,
      traits: [...CODING_TRAITS],
      mounts: [{ virtual_path: "/workspace", host_path: mockWsDir, mode: "read_write" }],
      environment: createLocalWorkspaceBinding(mockWsDir, "workspace"),
      grants: [makeGrant("/models/*", "allow"), makeGrant("/fs", "allow"), makeGrant("/process", "allow")],
    });

    const session = await host.sessions.openSession(spawned.actor_id);
    try {
      // Keep the inner Coding policy out of these Kernel sandbox assertions.
      await session.send({ kind: "coding_set_permission_mode", mode: "full-pass" });
      await session.send({
        kind: "user_msg",
        content: [{ type: "text", text: "gate1_boundaries" }],
      });

      await waitFor(() => {
        const snap = session.store.getSnapshot();
        return snap.entries.find((e) => {
          if (e.kind !== "conversation.assistant_turn") return false;
          const d = e.data as Extract<CodingStateEntryData, { kind: "conversation.assistant_turn" }>;
          return d.stopReason === "end_turn" && d.content.some((b) => b.type === "text" && b.text.includes("gate1_boundaries_done"));
        });
      }, "gate1_boundaries completion");

      const toolResults = session.store
        .getSnapshot()
        .entries.filter((e) => e.kind === "conversation.tool_result")
        .map((e) => e.data as Extract<CodingStateEntryData, { kind: "conversation.tool_result" }>);

      expect(toolResults).toHaveLength(2);
      // 1) /fs read /workspace/.env denied
      expect(toolResults[0]!.ok).toBe(false);
      expect(String(toolResults[0]!.error)).toContain("denied");

      // 2) bash boundary assertions
      expect(toolResults[1]!.ok).toBe(true);
      const bashOut = (toolResults[1]!.output as { stdout: string }).stdout;
      expect(bashOut).not.toContain("super_secret_env_value");
      expect(bashOut).not.toContain("id_ed25519");
      expect(bashOut).not.toContain("id_rsa");
      expect(bashOut).toContain("HAS_OPENAI=\n");
      expect(bashOut).toContain("HAS_SSH_SOCK=\n");
      expect(bashOut).toContain("HAS_DUYA=\n");
      expect(bashOut).toContain("OUTSIDE_WRITE=DENIED");
      expect(bashOut).toContain("HOOK_WRITE=DENIED");
      expect(bashOut).toContain("OUTSIDE_READ=outside-read-ok");
      expect(fs.existsSync(path.join(outsideDir, "hack.txt"))).toBe(false);
      expect(fs.existsSync(path.join(mockWsDir, ".git/hooks/pre-commit"))).toBe(false);
    } finally {
      await session.close();
    }
  }, 30_000);

  it("Gate 2: trap_resolved resumes pending bash call without creating a user_msg or spurious LLM turn", async () => {
    recordedRequests = [];
    const spawned = await host.sessions.createSession({
      harnessSpec: { type: "template", name: host.defaultHarnessName! },
      protocol: CODING_PROTOCOL_ID,
      traits: [...CODING_TRAITS],
      mounts: [{ virtual_path: "/workspace", host_path: mockWsDir, mode: "read_write" }],
      environment: createLocalWorkspaceBinding(mockWsDir, "workspace"),
      grants: [
        makeGrant("/models/*", "allow"),
        makeGrant("/fs", "allow"),
        makeGrant("/process", "ask", ["run"]),
      ],
    });

    const session = await host.sessions.openSession(spawned.actor_id);
    try {
      // Keep the inner Coding policy out of these Kernel sandbox assertions.
      await session.send({ kind: "coding_set_permission_mode", mode: "full-pass" });
      await session.send({
        kind: "user_msg",
        content: [{ type: "text", text: "gate2_trap_approval" }],
      });

      const trap = await waitFor(
        () => session.store.getSnapshot().pendingTraps[0],
        "open trap on /process:run",
        8_000,
        () =>
          JSON.stringify(
            {
              recordedRequests: recordedRequests.length,
              snapshot: session.store.getSnapshot(),
            },
            null,
            2,
          ),
      );
      expect(trap.resource).toBe("/process");
      expect(trap.action).toBe("run");

      await session.approveTrap(trap.trap_id);

      await waitFor(
        () => {
          const snap = session.store.getSnapshot();
          return snap.entries.find((e) => {
            if (e.kind !== "conversation.assistant_turn") return false;
            const d = e.data as Extract<CodingStateEntryData, { kind: "conversation.assistant_turn" }>;
            return d.stopReason === "end_turn" && d.content.some((b) => b.type === "text" && b.text.includes("Trap approved and executed!"));
          });
        },
        "gate2 final assistant turn",
        8_000,
        () =>
          JSON.stringify(
            {
              recordedRequests,
              snapshot: session.store.getSnapshot(),
            },
            null,
            2,
          ),
      );

      // Give a short grace window to ensure no trailing spurious LLM turn fires.
      await new Promise((r) => setTimeout(r, 250));

      expect(recordedRequests).toHaveLength(2);
      const entries = session.store.getSnapshot().entries;
      const toolResults = entries
        .filter((e) => e.kind === "conversation.tool_result")
        .map((e) => e.data as Extract<CodingStateEntryData, { kind: "conversation.tool_result" }>);
      expect(toolResults).toHaveLength(1);
      expect(toolResults[0]!.ok).toBe(true);
      expect((toolResults[0]!.output as { stdout?: string }).stdout).toContain("trap-approved-ok");

      const leakedTrapMsgs = entries.filter(
        (e) =>
          e.kind === "conversation.user_msg" &&
          JSON.stringify(e.data).includes("trap_resolved"),
      );
      expect(leakedTrapMsgs).toHaveLength(0);
    } finally {
      await session.close();
    }
  }, 30_000);
});
