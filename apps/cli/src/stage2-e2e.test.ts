import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { UiSessionHub } from "@duya/client";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensureLocalHost, resolveKerneldBinary } from "@duya/client/host";
import { encodeCodingInput, getAgentCommands, isSessionRunning } from "@duya/agent-coding/presentation";
import { codingGrantPolicyChanges } from "../../../agents/coding/src/permissions.js";
import type { ConversationStateEntryData } from "../../../agents/coding/src/protocol.js";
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
  let releaseBackgroundHold: (() => void) | undefined;
  let releasePermissionHold: (() => void) | undefined;
  let releaseCancelHold: (() => void) | null = null;
  const explorerToolNames: string[][] = [];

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
        tools?: Array<{ function?: { name?: string } }>;
      };

      const messages = body.messages;
      const textOf = (content: typeof messages[number]["content"]) => typeof content === "string" ? content
        : (content ?? []).map((part) => part.type === "text" ? part.text ?? "" : "").join("\n");
      // Runtime notices can append another user message after a tool result.
      // Match the test scenario rather than assuming the final user message is the prompt.
      const scenarios = ["hold_background_turn", "ask_coding_question", "run_bash_trap", "live_permission_tool", "steer_during_tool", "my_steer_note", "after_fork_prompt", "slow_cancel_turn", "multi_parent", "multi_child", "multi_reusable", "multi_second", "multi_cancel", "multi_budget_parent", "multi_approval_parent", "multi_approval_child", "multi_any"];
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

      if (lastUser === "multi_any") {
        const toolMessages = messages.slice(lastUserIdx + 1).filter((message) => message.role === "tool");
        const tool = (index: number, id: string, name: string, args: unknown) => ({
          index, id, function: { name, arguments: JSON.stringify(args) },
        });
        if (toolMessages.length === 0) {
          sendChunk({ choices: [{ delta: { tool_calls: [
            tool(0, "any_fast", "spawn_agent", { prompt: "multi_second", role: "explorer", mode: "one_shot" }),
            tool(1, "any_slow", "spawn_agent", { prompt: "multi_child", role: "explorer", mode: "one_shot" }),
          ] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else if (toolMessages.length === 2) {
          const children = toolMessages.map((message) => JSON.parse(textOf(message.content)));
          sendChunk({ choices: [{ delta: { tool_calls: [tool(0, "any_wait", "wait_agent", { mode: "any",
            targets: children.map((child) => ({ child_actor_id: child.child_actor_id, task_id: child.task_id })) })] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else {
          sendChunk({ choices: [{ delta: { content: "First child returned." }, finish_reason: "stop" }] });
        }
      } else if (lastUser === "multi_approval_child") {
        if (toolsAfterUser === 0) {
          sendChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "child_bash", function: {
            name: "bash", arguments: JSON.stringify({ command: "printf approved-child" }),
          } }] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else sendChunk({ choices: [{ delta: { content: "Child approval completed." }, finish_reason: "stop" }] });
      } else if (lastUser === "multi_second") {
        sendChunk({ choices: [{ delta: { content: "Reusable second task complete." }, finish_reason: "stop" }] });
      } else if (lastUser === "multi_reusable" || lastUser === "multi_cancel") {
        const toolMessages = messages.slice(lastUserIdx + 1).filter((message) => message.role === "tool");
        const call = (id: string, name: string, args: unknown) => {
          sendChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        };
        if (toolMessages.length === 0) {
          call("reuse_spawn", "spawn_agent", { prompt: "multi_child", role: "explorer", mode: "reusable" });
        } else {
          const spawned = JSON.parse(textOf(toolMessages[0]!.content));
          if (toolMessages.length === 1) call("reuse_wait_1", "wait_agent", { mode: "all", targets: [{
            child_actor_id: spawned.child_actor_id, task_id: spawned.task_id,
          }] });
          else if (toolMessages.length === 2 && lastUser === "multi_cancel") {
            sendChunk({ choices: [{ delta: { content: "Waiting for cancellation." } }] });
            await new Promise<void>((resolve) => { releaseCancelHold = resolve; req.on("close", resolve); });
            return;
          } else if (toolMessages.length === 2) call("reuse_send", "send_input", {
            child_actor_id: spawned.child_actor_id, prompt: "multi_second",
          });
          else if (toolMessages.length === 3) {
            const followup = JSON.parse(textOf(toolMessages[2]!.content));
            call("reuse_wait_2", "wait_agent", { mode: "all", targets: [{
              child_actor_id: spawned.child_actor_id, task_id: followup.task_id,
            }] });
          } else if (toolMessages.length === 4) call("reuse_kill", "cancel_agent", {
            child_actor_id: spawned.child_actor_id, force: true,
          });
          else sendChunk({ choices: [{ delta: { content: "Reusable tasks integrated." }, finish_reason: "stop" }] });
        }
      } else if (lastUser === "multi_child") {
        explorerToolNames.push((body.tools ?? []).flatMap(tool => tool.function?.name ? [tool.function.name] : []));
        await new Promise((resolve) => setTimeout(resolve, 900));
        sendChunk({ choices: [{ delta: { content: JSON.stringify({
          summary: "Child result integrated.", changed_files: [], verification: ["Read-only fixture"],
          artifacts: [], open_questions: ["None"],
        }) }, finish_reason: "stop" }] });
      } else if (lastUser === "multi_parent" || lastUser === "multi_budget_parent" || lastUser === "multi_approval_parent") {
        const toolMessages = messages.slice(lastUserIdx + 1).filter((message) => message.role === "tool");
        if (toolMessages.length === 0) {
          sendChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "spawn_call", function: {
            name: "spawn_agent", arguments: JSON.stringify({ prompt: lastUser === "multi_approval_parent" ? "multi_approval_child" : "multi_child",
              role: lastUser === "multi_approval_parent" ? "worker" : "explorer", mode: "one_shot",
              ...(lastUser === "multi_budget_parent" ? { budget_ratio: 0.02 } : {}) }),
          } }] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else if (toolMessages.length === 1) {
          const spawned = JSON.parse(textOf(toolMessages[0]!.content));
          sendChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "wait_call", function: {
            name: "wait_agent", arguments: JSON.stringify({ mode: "all", targets: [{
              child_actor_id: spawned.child_actor_id, task_id: spawned.task_id,
            }] }),
          } }] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else {
          sendChunk({ choices: [{ delta: { content: "Parent integrated child result." }, finish_reason: "stop" }] });
        }
      } else if (lastUser.includes("hold_background_turn")) {
        sendChunk({ choices: [{ delta: { content: "Background " } }] });
        await new Promise<void>(resolve => { releaseBackgroundHold = resolve; });
        sendChunk({ choices: [{ delta: { content: "finished." }, finish_reason: "stop" }] });
      } else if (lastUser.includes("ask_coding_question")) {
        if (toolsAfterUser === 0) {
          sendChunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: "question_1", function: {
            name: "ask_user", arguments: JSON.stringify({ questions: [{ id: "continue", question: "Continue?" }] }),
          } }] } }] });
          sendChunk({ choices: [{ finish_reason: "tool_calls", delta: {} }] });
        } else {
          sendChunk({ choices: [{ delta: { content: "Answer received." } }] });
          sendChunk({ choices: [{ finish_reason: "stop", delta: {} }] });
        }
      } else if (lastUser === "run_bash_trap" || lastUser === "live_permission_tool") {
        if (toolsAfterUser === 0) {
          if (lastUser === "live_permission_tool") {
            const hold = new Promise<void>(resolve => { releasePermissionHold = resolve; });
            sendChunk({ choices: [{ delta: { content: "Waiting to issue the tool." } }] });
            await hold;
          }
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
      sessions: host.sessions.withPresentation(dist.presentation),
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

  it("applies live session permissions without resolving an open approval", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const hub = new UiSessionHub({ client: host.sessions.withPresentation(dist.presentation) });
    const cwd = fs.mkdtempSync(path.join(tmpDir, "live-permissions-"));
    const output = path.join(cwd, "trap.txt");
    try {
      const actorId = await hub.createAndFocus({
        harnessSpec: { type: "template", name: dist.defaultHarnessName },
        protocol: dist.defaultProtocol, traits: [...dist.defaultTraits], grants: dist.grants,
        mounts: [{ virtual_path: "/workspace", host_path: cwd, mode: "read_write" }],
      });
      const session = hub.getActive()!;
      const changePolicy = async (mode: "ask" | "auto-approve") => {
        const { grants } = await session.readGrantPolicies!();
        expect(await session.setGrantPolicies!(codingGrantPolicyChanges(grants, mode))).toEqual({ updated: true });
      };
      const beginHeldTurn = async () => {
        releasePermissionHold = undefined;
        await session.send(encodeCodingInput("live_permission_tool"));
        await waitFor(() => releasePermissionHold && Object.values(session.store.getSnapshot().ephemeralByCallId)
          .some(call => call.text.includes("Waiting to issue the tool.")), "held model stream");
        expect(isSessionRunning(session.store.getSnapshot())).toBe(true);
        return releasePermissionHold!;
      };
      let resume = await beginHeldTurn();
      await changePolicy("auto-approve");
      expect(isSessionRunning(session.store.getSnapshot())).toBe(true);
      resume();
      await waitFor(() => fs.existsSync(output) && !isSessionRunning(session.store.getSnapshot()), "auto-approved command and completed turn");
      expect(session.store.getSnapshot().pendingTraps).toHaveLength(0);

      fs.unlinkSync(output);
      resume = await beginHeldTurn();
      await changePolicy("ask");
      resume();
      const trap = await waitFor(() => session.store.getSnapshot().pendingTraps[0], "new command gated by the ask policy");
      await changePolicy("auto-approve");
      expect(fs.existsSync(output)).toBe(false);
      expect(session.store.getSnapshot().pendingTraps.map(row => row.trap_id)).toContain(trap.trap_id);
      await session.denyTrap(trap.trap_id);
      await waitFor(() => !session.store.getSnapshot().pendingTraps.length && !isSessionRunning(session.store.getSnapshot()),
        "explicit denial and completed turn");
      expect(fs.existsSync(output)).toBe(false);
      expect(hub.getActive()?.actorId).toBe(actorId);
    } finally {
      releasePermissionHold?.();
      await hub.dispose();
      await host.dispose();
    }
  });

  it("keeps a streaming Coding actor subscribed when another session takes focus", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const hub = new UiSessionHub({
      client: host.sessions.withPresentation(dist.presentation),
      keepAlive: dist.presentation.keepAlive,
      maxIdleHandles: 0,
    });
    const input = {
      harnessSpec: { type: "template" as const, name: dist.defaultHarnessName },
      protocol: dist.defaultProtocol, traits: [...dist.defaultTraits], grants: dist.grants,
      mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" as const }],
    };
    try {
      const firstId = await hub.createAndFocus(input);
      const first = hub.getActive()!;
      await first.send(encodeCodingInput("hold_background_turn"));
      await waitFor(() => Object.values(first.store.getSnapshot().ephemeralByCallId)
        .some(call => call.text.includes("Background")), "first stream");
      const secondId = await hub.createAndFocus(input);
      expect(hub.getSnapshot().activeActorId).toBe(secondId);
      expect(hub.getHandle(firstId)).toBe(first);
      releaseBackgroundHold?.();
      await waitFor(() => first.store.getSnapshot().entries.find(entry =>
        entry.kind === "conversation.assistant_turn" && JSON.stringify(entry.data).includes("Background finished.")),
        "background completion");
      expect(first.store.getSnapshot().ephemeralByCallId).toEqual({});
    } finally {
      releaseBackgroundHold?.();
      await hub.dispose();
      await host.dispose();
    }
  });

  it("runs the built CLI in --print and JSON modes and exits after the final assistant turn", async () => {
    const run = promisify(execFile);
    const cli = path.resolve(import.meta.dirname, "../dist/index.js");
    if (!fs.existsSync(cli)) await run("npm", ["run", "-w", "@duya/cli", "build"]);
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    fs.writeFileSync(path.join(dataDir, "models.json"), JSON.stringify({ profiles: host.profiles }));
    const options = { env: { ...process.env, DUYA_DATA_DIR: dataDir }, timeout: 7_000 };
    try {
      const text = await run(process.execPath, [cli, "--print", "--prompt", "hello", "--cwd", workspaceDir], options);
      expect(text.stdout).toBe("ok\n");
      const json = await run(process.execPath, [cli, "run", "--json", "--prompt", "hello", "--cwd", workspaceDir], options);
      const events = json.stdout.trim().split("\n").map(line => JSON.parse(line));
      expect(events.some(event => event.type === "entry" && event.entry.kind === "conversation.assistant_turn")).toBe(true);
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    } finally {
      await host.dispose();
    }
  });

  it("waits for a real delegated child in both CLI output modes", async () => {
    explorerToolNames.length = 0;
    const run = promisify(execFile);
    const cli = path.resolve(import.meta.dirname, "../dist/index.js");
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    fs.writeFileSync(path.join(dataDir, "models.json"), JSON.stringify({ profiles: host.profiles }));
    const options = { env: { ...process.env, DUYA_DATA_DIR: dataDir }, timeout: 15_000 };
    try {
      const before = new Set((await host.sessions.listSessions()).map(actor => actor.actor_id));
      const printing = run(process.execPath, [cli, "--print", "--prompt", "multi_parent", "--cwd", workspaceDir], options);
      await vi.waitFor(async () => {
        const roots = (await host.sessions.listSessions()).filter(actor => !before.has(actor.actor_id) && !actor.parent_actor_id);
        const root = roots.find(actor => actor.status === "PARKED");
        expect(root).toBeDefined();
        const children = await host.sessions.listSessions({ parentActorId: root!.actor_id });
        expect(children.some(child => child.status === "ACTIVE" || child.status === "STARTING")).toBe(true);
      }, { timeout: 8_000, interval: 20 });
      const text = await printing;
      expect(text.stdout).toContain("Parent integrated child result.");
      const json = await run(process.execPath, [cli, "run", "--json", "--prompt", "multi_parent", "--cwd", workspaceDir], options);
      const events = json.stdout.trim().split("\n").map(line => JSON.parse(line));
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
      expect(JSON.stringify(events)).toContain("Parent integrated child result.");
      expect(JSON.stringify(events)).toContain("Child result integrated.");
      expect(JSON.stringify(events)).toContain("waiting_for_actors");
      expect(JSON.stringify(events)).toContain('"verification":["Read-only fixture"]');
      expect(explorerToolNames).toHaveLength(2);
      for (const exposed of explorerToolNames) {
        expect(exposed).toContain("read");
        expect(exposed.filter(name => ["bash", "write", "edit", "spawn_agent"].includes(name))).toEqual([]);
      }
    } finally {
      await host.dispose();
    }
  }, 40_000);

  it("keeps the built JSON CLI attached while a child awaits external approval", async () => {
    const cli = path.resolve(import.meta.dirname, "../dist/index.js");
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const sessions = host.sessions.withPresentation(dist.presentation);
    fs.writeFileSync(path.join(dataDir, "models.json"), JSON.stringify({ profiles: host.profiles }));
    const before = new Set((await sessions.listSessions()).map(actor => actor.actor_id));
    let stdout = "";
    const child = execFile(process.execPath, [cli, "run", "--json", "--prompt", "multi_approval_parent", "--cwd", workspaceDir],
      { env: { ...process.env, DUYA_DATA_DIR: dataDir }, timeout: 20_000 });
    const finished = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    let parentSession: Awaited<ReturnType<typeof sessions.openSession>> | undefined;
    try {
      const request = await waitFor(() => {
        for (const line of stdout.split("\n")) {
          try {
            const item = JSON.parse(line);
            if (item.type === "approval_required" && item.approvalActorId) return item as { actorId: string; trapId: string; approvalActorId: string };
          } catch { /* wait for the rest of the line */ }
        }
      }, "JSON child approval event");
      expect(before.has(request.actorId)).toBe(false);
      expect(request.approvalActorId).not.toBe(request.actorId);
      expect(child.exitCode).toBeNull();
      parentSession = await sessions.openSession(request.actorId);
      await parentSession.approveTrap(request.trapId);
      expect(await finished).toBe(0);
      const events = stdout.trim().split("\n").map(line => JSON.parse(line));
      expect(events.filter(item => item.type === "approval_required")).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
      expect(stdout).toContain("Child approval completed.");
    } finally {
      if (child.exitCode === null) child.kill();
      await finished.catch(() => {});
      await parentSession?.close();
      await host.dispose();
    }
  }, 35_000);

  it("completes two tasks on a reusable child and kills it", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runJsonMode({ host: { ...host, sessions: host.sessions.withPresentation(dist.presentation) },
        codec: dist.codec, cwd: workspaceDir, prompt: "multi_reusable", harnessName: dist.defaultHarnessName,
        protocol: dist.defaultProtocol, traits: dist.defaultTraits, grants: dist.grants });
      const events = output.mock.calls.map(([line]) => JSON.parse(String(line)));
      const serialized = JSON.stringify(events);
      expect(serialized).toContain("Child result integrated.");
      expect(serialized).toContain("Reusable second task complete.");
      expect(serialized).toContain("Reusable tasks integrated.");
      const kill = events.find((event) => event.type === "entry" && event.entry?.kind === "conversation.tool_result" &&
        event.entry.data?.toolName === "cancel_agent");
      expect(kill?.entry.data).toMatchObject({ ok: true, output: { status: "TERMINATED" } });
      expect(events.at(-1)).toMatchObject({ type: "done" });
    } finally {
      output.mockRestore();
      await host.dispose();
    }
  }, 30_000);

  it("reclaims an idle reusable child when its parent turn is cancelled", async () => {
    releaseCancelHold = null;
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const sessions = host.sessions.withPresentation(dist.presentation);
    try {
      const { actor_id } = await sessions.createSession({ harnessSpec: { type: "template", name: dist.defaultHarnessName },
        protocol: dist.defaultProtocol, traits: [...dist.defaultTraits], grants: dist.grants,
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }] });
      const session = await sessions.openSession(actor_id);
      try {
        await session.send(encodeCodingInput("multi_cancel"));
        const spawn = await waitFor(() => session.store.getSnapshot().entries.find(entry =>
          entry.kind === "conversation.tool_result" && (entry.data as { toolName?: string }).toolName === "spawn_agent"), "spawn result");
        const childId = (spawn.data as { output: { child_actor_id: string } }).output.child_actor_id;
        await vi.waitFor(() => {
          expect(session.store.getSnapshot().actorTree?.nodes[childId]?.actor.status).toBe("PARKED");
          expect(releaseCancelHold).toBeTypeOf("function");
        }, { timeout: 10_000 });
        await session.cancel("test turn cancellation");
        await vi.waitFor(() => {
          expect(session.store.getSnapshot().turnStatus).toBe("cancelled");
          expect(session.store.getSnapshot().actorTree?.nodes[childId]?.actor.status).toBe("TERMINATED");
        }, { timeout: 10_000 });
      } finally {
        releaseCancelHold?.();
        releaseCancelHold = null;
        await session.close();
      }
    } finally { await host.dispose(); }
  }, 30_000);

  it("recovers a budget-exhausted child through authorized bounded entries", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const sessions = host.sessions.withPresentation(dist.presentation);
    try {
      const { actor_id } = await sessions.createSession({ harnessSpec: { type: "template", name: dist.defaultHarnessName },
        protocol: dist.defaultProtocol, traits: [...dist.defaultTraits], grants: dist.grants, budget: { max_steps: 100 },
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }] });
      const session = await sessions.openSession(actor_id);
      try {
        await session.send(encodeCodingInput("multi_budget_parent"));
        const result = await waitFor(() => session.store.getSnapshot().entries.find(entry =>
          entry.kind === "conversation.tool_result" && (entry.data as { toolName?: string }).toolName === "wait_agent"), "child failure result");
        expect(result.data).toMatchObject({ ok: true, output: { results: [expect.objectContaining({
          status: "budget_exhausted", usage: expect.objectContaining({ input_tokens: expect.any(Number) }),
        })] } });
      } finally { await session.close(); }
    } finally { await host.dispose(); }
  }, 30_000);

  it("approves a child trap from the parent session and resumes the child", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const sessions = host.sessions.withPresentation(dist.presentation);
    try {
      const { actor_id } = await sessions.createSession({ harnessSpec: { type: "template", name: dist.defaultHarnessName },
        protocol: dist.defaultProtocol, traits: [...dist.defaultTraits], grants: dist.grants,
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }] });
      const session = await sessions.openSession(actor_id);
      try {
        await session.send(encodeCodingInput("multi_approval_parent"));
        const trap = await waitFor(() => session.store.getSnapshot().actorTree?.pendingTraps.find(item => item.actor_id !== actor_id), "child trap");
        await session.approveTrap(trap.trap_id);
        const result = await waitFor(() => session.store.getSnapshot().entries.find(entry =>
          entry.kind === "conversation.tool_result" && (entry.data as { toolName?: string }).toolName === "wait_agent"), "approved child result", 6_000)
          .catch(error => { throw new Error(`${error.message}: ${JSON.stringify(session.store.getSnapshot())}`); });
        expect(JSON.stringify(result.data)).toContain("Child approval completed.");
      } finally { await session.close(); }
    } finally { await host.dispose(); }
  }, 30_000);

  it("returns wait(any) when the first of two child tasks completes", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await runJsonMode({ host: { ...host, sessions: host.sessions.withPresentation(dist.presentation) },
        codec: dist.codec, cwd: workspaceDir, prompt: "multi_any", harnessName: dist.defaultHarnessName,
        protocol: dist.defaultProtocol, traits: dist.defaultTraits, grants: dist.grants });
      const events = output.mock.calls.map(([line]) => JSON.parse(String(line)));
      const result = events.find((event) => event.type === "entry" && event.entry?.kind === "conversation.tool_result" &&
        event.entry.data?.toolName === "wait_agent");
      expect(result?.entry.data.output.results).toHaveLength(1);
      expect(result?.entry.data.output.results[0].summary).toBe("Reusable second task complete.");
      expect(events.at(-1)).toMatchObject({ type: "done" });
    } finally { output.mockRestore(); await host.dispose(); }
  }, 30_000);

  it("reopens a pending question, sends its answer, and completes the original turn", async () => {
    const dist = resolveCliDistribution();
    const host = await startHost(dist);
    const sessions = host.sessions.withPresentation(dist.presentation);
    try {
      const { actor_id } = await sessions.createSession({
        harnessSpec: { type: "template", name: dist.defaultHarnessName },
        protocol: dist.defaultProtocol, traits: [...dist.defaultTraits], grants: dist.grants,
        mounts: [{ virtual_path: "/workspace", host_path: workspaceDir, mode: "read_write" }],
      });
      const first = await sessions.openSession(actor_id);
      await first.send(encodeCodingInput("ask_coding_question"));
      await vi.waitFor(() => expect(first.store.getSnapshot().entries.map(entry => entry.data))
        .toContainEqual(expect.objectContaining({ kind: "interaction.requested", toolCallId: "question_1" })), { timeout: 3000 });
      const question = first.store.getSnapshot().pendingInteraction;
      expect(question).toMatchObject({ toolCallId: "question_1" });
      await first.close();

      const next = await sessions.openSession(actor_id);
      try {
        expect(next.store.getSnapshot().pendingInteraction).toEqual(question);
        expect(next.store.getSnapshot().turnStatus).toBe("waiting_for_interaction");
        expect(isSessionRunning(next.store.getSnapshot())).toBe(true);
        await next.respondInteraction(question!.id, { answers: { continue: "Yes" } });
        await waitFor(() => next.store.getSnapshot().entries.find(entry =>
          entry.kind === "conversation.assistant_turn" && JSON.stringify(entry.data).includes("Answer received.")),
          "assistant consumed the recovered answer");
        expect(next.store.getSnapshot().pendingInteraction).toBeNull();
      } finally {
        await next.close();
      }
    } finally {
      await host.dispose();
    }
  });

  it("reports required approval in ask mode and completes the same command in auto-approve", async () => {
    const ask = resolveCliDistribution();
    const fullAccess = resolveCliDistribution("auto-approve");
    const host = await startHost(ask);
    const cwd = fs.mkdtempSync(path.join(tmpDir, "permissions-"));
    const base = {
      host: { ...host, sessions: host.sessions.withPresentation(ask.presentation) },
      codec: ask.codec,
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
