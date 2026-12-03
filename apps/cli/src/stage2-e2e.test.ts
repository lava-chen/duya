import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { getAgentCommands, isSessionRunning } from "@duya/client";
import type { ConversationStateEntryData } from "@duya/harness/traits/conversation";
import { bindCliAgentClientAction, resolveCliDistribution } from "./distribution.js";
import { runJsonMode } from "./modes/json.js";
import { runPrintMode } from "./modes/print.js";
import { TuiController } from "./tui/shells/session/controller.js";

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

describe.skipIf(!kerneldExists)("Stage 2 Cross-Process CLI/TUI E2E", () => {
  let tmpDir: string;
  let workspaceDir: string;
  let dataDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let releaseCancelHold: (() => void) | null = null;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "duya-stage2-e2e-"));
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
        tools?: unknown[];
      };

      const messages = body.messages;
      const textOf = (content: typeof messages[number]["content"]) => typeof content === "string" ? content
        : (content ?? []).map((part) => part.type === "text" ? part.text ?? "" : "").join("\n");
      // Runtime notices can append another user message after a tool result.
      // Match the test scenario rather than assuming the final user message is the prompt.
      const scenarios = ["run_bash_trap", "steer_during_tool", "my_steer_note", "after_fork_prompt", "slow_cancel_turn"];
      const lastUserIdx = messages.findLastIndex((m) => m.role === "user" && scenarios.some((scenario) => textOf(m.content).includes(scenario)));
      const lastUserText = lastUserIdx >= 0 ? textOf(messages[lastUserIdx]!.content) : "";
      // Compaction snapshots pin earlier user text; the newest scenario appears last.
      const lastUser = scenarios.filter((scenario) => lastUserText.includes(scenario))
        .sort((a, b) => lastUserText.lastIndexOf(b) - lastUserText.lastIndexOf(a))[0] ?? "";
      const toolsAfterUser =
        lastUserIdx >= 0
          ? messages.slice(lastUserIdx + 1).filter((m) => m.role === "tool").length
          : 0;

      if (!body.tools?.length) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: "gpt-4o", choices: [{ message: { role: "assistant", content: "Coding session handoff summary." }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 6 } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const sendChunk = (obj: unknown) => {
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
      };

      if (lastUser.includes("run_bash_trap")) {
        if (toolsAfterUser === 0) {
          sendChunk({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_bash_1",
                      function: {
                        name: "bash",
                        arguments: JSON.stringify({ command: "echo trap-ok > trap.txt" }),
                      },
                    },
                  ],
                },
              },
            ],
          });
          sendChunk({
            choices: [{ finish_reason: "tool_calls", delta: {} }],
            usage: { prompt_tokens: 40, completion_tokens: 15 },
          });
        } else {
          sendChunk({ choices: [{ delta: { content: "Bash approved and completed!" } }] });
          sendChunk({
            choices: [{ finish_reason: "stop", delta: {} }],
            usage: { prompt_tokens: 60, completion_tokens: 10 },
          });
        }
      } else if (lastUser.includes("steer_during_tool")) {
        await new Promise((r) => setTimeout(r, 80));
        sendChunk({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_w_steer",
                    function: {
                      name: "write",
                      arguments: JSON.stringify({ path: "/workspace/s.txt", data: "s" }),
                    },
                  },
                ],
              },
            },
          ],
        });
        sendChunk({
          choices: [{ finish_reason: "tool_calls", delta: {} }],
          usage: { prompt_tokens: 40, completion_tokens: 12 },
        });
      } else if (lastUser.includes("my_steer_note")) {
        sendChunk({ choices: [{ delta: { content: "Saw your steer!" } }] });
        sendChunk({
          choices: [{ finish_reason: "stop", delta: {} }],
          usage: { prompt_tokens: 50, completion_tokens: 6 },
        });
      } else if (lastUser.includes("after_fork_prompt")) {
        sendChunk({ choices: [{ delta: { content: "Forked branch reply!" } }] });
        sendChunk({
          choices: [{ finish_reason: "stop", delta: {} }],
          usage: { prompt_tokens: 50, completion_tokens: 6 },
        });
      } else if (lastUser.includes("slow_cancel_turn")) {
        sendChunk({ choices: [{ delta: { content: "Working..." } }] });
        await new Promise<void>((resolve) => {
          releaseCancelHold = resolve;
          req.on("close", resolve);
        });
        return;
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
    releaseCancelHold?.();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function startHost(dist: ReturnType<typeof resolveCliDistribution>) {
    const harnesses = dist.harnesses.map((h) => ({
      ...h,
      spec: { ...h.spec, args: [...h.spec.args, "--idle-ms", "1500"] },
    }));
    return ensureLocalHost({
      dataDir,
      ephemeral: true,
      harnesses,
      defaultHarnessName: dist.defaultHarnessName,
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
  }

  it("exercises Trap approval, /fork branching, mid-turn Steer, and Esc Cancel via TuiController", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const controller = new TuiController({
      sessions: host.sessions,
      harnessName: host.defaultHarnessName!,
      defaultProtocol: dist.defaultProtocol,
      defaultTraits: dist.defaultTraits,
      cwd: workspaceDir,
      grants: dist.grants,
      agentClientCommands: dist.agentClientCommands,
      runAgentClientAction: bindCliAgentClientAction(host),
    });

    try {
      await controller.init();
      const parentActorId = controller.getActiveProjection().actorId;
      controller.insertText("/permission");
      await controller.handleKey({ name: "return" });
      expect(controller.getSlashMenu()?.items.map((item) => item.id)).toEqual(["ask", "auto-approve"]);
      await controller.handleKey({ name: "return" });
      expect(controller.getUiState().notice).toBe("Permissions set to ask");

      // 1. Trap approval on /process (policy: "ask")
      await controller.handleInputLine("run_bash_trap");
      const openTrap = await waitFor(
        () => controller.getActiveProjection().pendingTraps[0],
        "open /process trap",
      );
      expect(openTrap.resource).toBe("/process");

      await controller.handleKey({ sequence: "y" });
      await waitFor(() => {
        const entries = controller.getActiveProjection().entries;
        return entries.find((e) => {
          if (e.kind !== "conversation.assistant_turn") return false;
          const d = e.data as Extract<ConversationStateEntryData, { kind: "conversation.assistant_turn" }>;
          return d.content.some(
            (b) => b.type === "text" && b.text.includes("Bash approved and completed!"),
          );
        });
      }, "bash trap approved completion");
      expect(fs.readFileSync(path.join(workspaceDir, "trap.txt"), "utf8").trim()).toBe("trap-ok");

      // Use the live Agent command catalog to switch the same actor.
      expect(getAgentCommands(controller.getActiveProjection()).find((command) => command.name === "permission"))
        .toMatchObject({ clientAction: "coding-permission" });
      controller.insertText("/permission");
      await controller.handleKey({ name: "return" });
      expect(controller.getSlashMenu()).toMatchObject({ path: ["permission"] });
      expect(controller.getSlashMenu()?.items.map((item) => item.id)).toEqual(["ask", "auto-approve"]);
      await controller.handleKey({ name: "down" });
      await controller.handleKey({ name: "return" });
      expect(controller.getUiState().notice).toBe("Permissions set to auto-approve");
      expect(controller.getActiveProjection().actorId).toBe(parentActorId);

      let { grants } = await host.client.resources.grants(parentActorId);
      const processGrant = grants.find((grant) => grant.resource_pattern === "/process")!;
      expect(processGrant.policy).toBe("allow");
      await expect(host.client.resources.setGrantPolicies(parentActorId, {
        [processGrant.grant_id]: "ask",
        zz_missing_grant: "ask",
      })).rejects.toThrow("not active");
      ({ grants } = await host.client.resources.grants(parentActorId));
      expect(grants.find((grant) => grant.grant_id === processGrant.grant_id)?.policy).toBe("allow");

      const previousEntries = controller.getActiveProjection().entries.length;
      await controller.handleInputLine("run_bash_trap");
      await waitFor(() => controller.getActiveProjection().entries.slice(previousEntries).find((entry) =>
        entry.kind === "conversation.tool_result" &&
        (entry.data as { toolName?: string; ok?: boolean }).toolName === "bash" &&
        (entry.data as { ok?: boolean }).ok === true
      ), "command executed without a new approval");
      expect(controller.getActiveProjection().pendingTraps).toHaveLength(0);
      await controller.handleInputLine("/permission ask");
      expect(controller.getUiState().notice).toBe("Permissions set to ask");
      ({ grants } = await host.client.resources.grants(parentActorId));
      expect(grants.filter((grant) => ["/process", "/ext/mcp/*"].includes(grant.resource_pattern))
        .map((grant) => grant.policy)).toEqual(["ask", "ask"]);

      // Harness-owned command discovery and execution through the real Kernel channel.
      expect(getAgentCommands(controller.getActiveProjection()).map((c) => c.name)).toContain("compact");
      const userCount = controller.getActiveProjection().entries.filter((e) => e.kind === "conversation.user_msg").length;
      await controller.handleInputLine("/compact");
      await waitFor(() => controller.getActiveProjection().entries.find((e) => e.kind === "common.command_result"), "compact command result");
      const compactEntries = controller.getActiveProjection().entries;
      expect(compactEntries.find((e) => e.kind === "common.command_result")?.data).toMatchObject({ command: "compact", ok: true });
      expect(compactEntries.find((e) => e.kind === "conversation.compaction")?.data).toMatchObject({ summary: "Coding session handoff summary." });
      expect(compactEntries.filter((e) => e.kind === "conversation.user_msg")).toHaveLength(userCount);

      // 2. /fork creates child session inheriting parent history & commits independently
      await controller.handleInputLine("/fork");
      const childActorId = controller.getActiveProjection().actorId;
      expect(childActorId).not.toBe(parentActorId);
      const inheritedCount = controller.getActiveProjection().entries.length;
      expect(inheritedCount).toBeGreaterThanOrEqual(4);

      await controller.handleInputLine("after_fork_prompt");
      await waitFor(() => {
        const entries = controller.getActiveProjection().entries;
        return entries.find((e) => {
          if (e.kind !== "conversation.assistant_turn") return false;
          const d = e.data as Extract<ConversationStateEntryData, { kind: "conversation.assistant_turn" }>;
          return d.content.some(
            (b) => b.type === "text" && b.text.includes("Forked branch reply!"),
          );
        });
      }, "forked child reply");

      // Parent did not receive the child's post-fork entries.
      const parentEntries = await host.client.actors.entries({ actor_id: parentActorId });
      expect(parentEntries.entries.length).toBe(inheritedCount);

      // 3. Mid-turn Steer while running
      await controller.handleInputLine("steer_during_tool");
      await waitFor(
        () => isSessionRunning(controller.getActiveProjection()),
        "running state during tool turn",
      );
      await controller.handleInputLine("my_steer_note");
      await waitFor(() => {
        const entries = controller.getActiveProjection().entries;
        return entries.find((e) => {
          if (e.kind !== "conversation.assistant_turn") return false;
          const d = e.data as Extract<ConversationStateEntryData, { kind: "conversation.assistant_turn" }>;
          return d.content.some(
            (b) => b.type === "text" && b.text.includes("Saw your steer!"),
          );
        });
      }, "steer processed on next model step");
      expect(
        controller.getActiveProjection().entries.some(
          (e) =>
            e.kind === "conversation.user_msg" &&
            (e.data as Extract<ConversationStateEntryData, { kind: "conversation.user_msg" }>).isSteer === true,
        ),
      ).toBe(true);

      // 4. Esc Cancel mid-stream clears ephemeralByCallId and commits common.system_note(cancelled)
      await controller.handleInputLine("slow_cancel_turn");
      await waitFor(
        () => Object.keys(controller.getActiveProjection().ephemeralByCallId).length > 0,
        "streaming delta before cancel",
      );
      await controller.handleKey({ name: "escape" });
      await waitFor(() => {
        const snap = controller.getActiveProjection();
        return snap.entries.find(
          (e) =>
            e.kind === "common.system_note" &&
            (e.data as { reason?: string }).reason === "cancelled",
        );
      }, "cancelled system_note committed");
      expect(controller.getActiveProjection().ephemeralByCallId).toEqual({});
      await controller.handleInputLine(`/root ${workspaceDir}/extra`);
      await controller.handleInputLine("/new read_only");
      const current = controller.getActiveSession();
      expect(current?.environment?.profile).toBe("read_only");
      expect(current?.environment?.workspace.roots.map((root) => root.path)).toEqual([
        workspaceDir,
        `${workspaceDir}/extra`,
      ]);
    } finally {
      await controller.dispose();
      await host.dispose();
    }
  }, 35_000);

  it("reports required approval in ask mode and completes the same command in auto-approve", async () => {
    const ask = resolveCliDistribution();
    const fullAccess = resolveCliDistribution("auto-approve");
    const host = await startHost(ask);
    const cwd = fs.mkdtempSync(path.join(tmpDir, "permissions-"));
    const base = {
      host,
      cwd,
      prompt: "run_bash_trap",
      harnessName: ask.defaultHarnessName,
      protocol: ask.defaultProtocol,
      traits: ask.defaultTraits,
    };

    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await expect(runPrintMode({ ...base, grants: ask.grants }))
        .rejects.toThrow(/Approval required for \/process:run.*--actor/);
      await runJsonMode({ ...base, grants: ask.grants });
      const askEvents = output.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(askEvents.at(-1)).toMatchObject({ type: "approval_required", resource: "/process", action: "run" });
      expect(fs.existsSync(path.join(cwd, "trap.txt"))).toBe(false);

      output.mockClear();
      await runJsonMode({ ...base, grants: fullAccess.grants });
      const fullEvents = output.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(fullEvents.at(-1)).toMatchObject({ type: "done" });
      expect(fullEvents.some((event) => event.type === "approval_required")).toBe(false);
      expect(fs.readFileSync(path.join(cwd, "trap.txt"), "utf8").trim()).toBe("trap-ok");
    } finally {
      output.mockRestore();
      await host.dispose();
    }
  });
});
