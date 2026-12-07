import { describe, expect, it, vi } from "vitest";
import { createCodingTuiExtension } from "@duya/agent-coding/tui-extension";
import type { ActorRecord, JournalEvent, StateEntryRecord, TrapRecord } from "@duya-ai/protocol";
import { createBuiltinTuiRegistry } from "../../extensions/builtin/index.js";
import type { TuiConnectionState, TuiProtocolHostClient } from "../../extensions/types.js";
import { ProtocolShellHost } from "./protocol-host.js";
import { COORDINATOR_PROTOCOL_ID } from "@duya/agent-coordinator/protocol";
import createCoordinatorTuiExtension from "@duya/agent-coordinator/tui-extension";

function linesToText(lines: ReadonlyArray<{ spans: ReadonlyArray<{ text: string }> }>): string {
  return lines.map((l) => l.spans.map((s) => s.text).join("")).join("\n");
}

function makeFakeCoordinatorHarness() {
  const sentPayloads: Array<{ actorId: string; payload: unknown }> = [];
  const trapResolutions: Array<{ trapId: string; decision: string }> = [];
  let watchCallbacks: Array<(ev: JournalEvent) => void> = [];
  let childDeltaCallbacks: Array<(d: { actor_id: string; call_id: string; chunk_index: number; data: unknown }) => void> = [];
  let connListener: ((s: TuiConnectionState) => void) | undefined;
  let reconnectCount = 0;

  const coordActor: ActorRecord = {
    actor_id: "act_coord_1",
    parent_actor_id: null,
    fork_source: null,
    root_correlation_id: "project:tui-demo",
    status: "ACTIVE",
    harness_spec: { type: "template", name: "duya-coordinator" },
    mounts: [{ virtual_path: "/workspace", host_path: "/tmp/ws", mode: "read_write" }],
    supervision: {
      on_parent_terminate: "cascade_kill",
      on_parent_cancel: "propagate_cancel",
      on_child_failure: "notify_parent",
    },
    metadata: { protocol: COORDINATOR_PROTOCOL_ID, project_id: "tui-demo" },
    lease_epoch: 1,
    lease_expires_at_ms: null,
    consecutive_failures: 0,
    max_consecutive_failures: 3,
    last_channel_seq: 1,
    last_journal_seq: 3,
    latest_cp_seq: 4,
    wake_at_ms: null,
    pause_requested: false,
    kill_requested: false,
    cancel_gen: 0,
    budget: {
      max_spawn_depth: 3,
      max_input_tokens: 100000,
      max_output_tokens: 50000,
      max_cost_micros_usd: 1_000_000,
      max_invocations: 50,
      max_read_bytes: null,
    },
    usage: {
      input_tokens: 2400,
      output_tokens: 600,
      cost_micros_usd: 42000,
      invocations: 4,
      read_bytes: 0,
    },
    reserved_usage: {
      input_tokens: 0,
      output_tokens: 0,
      cost_micros_usd: 0,
      invocations: 0,
      read_bytes: 0,
    },
    created_at_ms: 1000,
    updated_at_ms: 2000,
  };

  const childActor: ActorRecord = {
    ...coordActor,
    actor_id: "act_child_coding_1",
    parent_actor_id: "act_coord_1",
    metadata: {
      protocol: "duya.coding/v1",
      traits: ["duya.conversation/v1"],
    },
  };

  const childEntries: StateEntryRecord[] = [
    {
      actor_id: "act_child_coding_1",
      entry_id: "ce_1",
      entry_seq: 1,
      parent_id: null,
      kind: "conversation.assistant_turn",
      data: {
        kind: "conversation.assistant_turn",
        sourceCallId: "call_1",
        modelProfile: "default",
        stopReason: "tool_use",
        content: [
          { type: "text", text: "Updating auth middleware." },
          {
            type: "tool_use",
            id: "tu_1",
            name: "edit",
            input: { path: "src/auth.ts", oldText: "return false;", newText: "return true;" },
          },
        ],
      },
      created_at_ms: 1200,
    },
  ];

  const coordEvents: JournalEvent[] = [
    {
      actor_id: "act_coord_1",
      seq: 1,
      epoch: 1,
      event_type: "coordinator.user_message",
      correlation_id: null,
      causation_ref: null,
      payload: { message: "Implement auth and run tests" },
      created_at_ms: 1010,
    },
    {
      actor_id: "act_coord_1",
      seq: 2,
      epoch: 1,
      event_type: "coordinator.tasks.updated",
      correlation_id: null,
      causation_ref: null,
      payload: {
        project_id: "tui-demo",
        goal: "Implement auth and run tests",
        tasks: [
          {
            id: "t1",
            title: "Auth middleware",
            worker_template: "duya-coding",
            status: "done",
            depends_on: [],
            active_attempt: 1,
            max_attempts: 2,
            child_actor_id: "act_child_coding_1",
            worktree_path: "/workspace/.duya/worktrees/t1-a1",
          },
          {
            id: "t2",
            title: "Release npm package",
            worker_template: "duya-cli-worker",
            status: "running",
            depends_on: ["t1"],
            active_attempt: 1,
            max_attempts: 2,
            child_actor_id: "act_cli_1",
          },
        ],
      },
      created_at_ms: 1020,
    },
    {
      actor_id: "act_coord_1",
      seq: 3,
      epoch: 1,
      event_type: "coordinator.task.verified",
      correlation_id: null,
      causation_ref: null,
      payload: {
        project_id: "tui-demo",
        task_id: "t1",
        ok: true,
        failures: [],
        evidence: { rule_0: { kind: "command_exit_zero", program: "vitest", exit_code: 0 } },
        next_status: "done",
        worktree_path: "/workspace/.duya/worktrees/t1-a1",
        changed_files: ["src/auth.ts"],
        diff_stat: "src/auth.ts | 2 +-",
        diff_summary: "@@ -1 +1 @@\n-return false;\n+return true;",
      },
      created_at_ms: 1100,
    },
  ];

  const cliChildActor: ActorRecord = {
    ...coordActor,
    actor_id: "act_cli_1",
    parent_actor_id: "act_coord_1",
    metadata: { protocol: "duya.cli-worker/v1" },
  };

  const openTraps: TrapRecord[] = [
    {
      trap_id: "trap_cli_1",
      actor_id: "act_cli_1",
      epoch: 1,
      effect_key: "eff_cli_1",
      request_hash: "cafe1234beef5678",
      kind: "policy:ask",
      resource: "/process",
      action: "run",
      prompt: { program: "npm", args: ["test"] },
      status: "OPEN",
      decision: null,
      resolved_by: null,
      created_at_ms: 1150,
      resolved_at_ms: null,
      consumed_at_ms: null,
    },
  ];

  let resolveTrapDeferred: (() => void) | null = null;

  const host: TuiProtocolHostClient = {
    async getActor(actorId) {
      if (actorId === "act_child_coding_1") return { actor: childActor };
      if (actorId === "act_cli_1") return { actor: cliChildActor };
      return { actor: coordActor };
    },
    async getEntries({ actor_id }) {
      if (actor_id === "act_child_coding_1") {
        return {
          actor_id,
          cp_seq: 1,
          head_entry_id: "ce_1",
          base_entry_id: null,
          actor_last_entry_seq: 1,
          entries: childEntries,
        };
      }
      return {
        actor_id,
        cp_seq: 4,
        head_entry_id: null,
        base_entry_id: null,
        actor_last_entry_seq: 0,
        entries: [],
      };
    },
    async listActors() {
      return { actors: [childActor, cliChildActor] };
    },
    async listTraps(actorId) {
      if (actorId === "act_cli_1") return { traps: openTraps };
      return { traps: [] };
    },
    async resolveTrap(req) {
      trapResolutions.push({ trapId: req.trap_id, decision: req.decision });
      if (resolveTrapDeferred) {
        await new Promise<void>((res) => {
          const prev = resolveTrapDeferred!;
          resolveTrapDeferred = () => {
            prev();
            res();
          };
        });
      }
      return { trap_status: req.decision === "approve" ? "APPROVED" : "DENIED" };
    },
    async sendChannel(req) {
      sentPayloads.push({ actorId: req.actor_id, payload: req.payload });
      return { seq: 10, actor_woken: true };
    },
    async signalActor() {
      return { status: "ACTIVE", cancel_gen: 1 };
    },
    async watchJournal(args, handlers) {
      if (args.actor_id === "act_coord_1") {
        for (const ev of coordEvents) handlers.onEvent?.(ev);
        if (handlers.onEvent) watchCallbacks.push(handlers.onEvent);
      } else if (args.actor_id === "act_child_coding_1") {
        if (handlers.onDelta) {
          childDeltaCallbacks.push(handlers.onDelta as never);
        }
      }
      return {
        async unwatch() {},
      };
    },
    async readWorkspaceFile(_actorId, path) {
      if (path === "coordinator/memory/decisions.md") {
        return "# Project Decisions\n\n- [ADR-1] Isolate worktrees\n";
      }
      if (path === "coordinator/memory/context.md") {
        return "# Project Memory\n\n- Run vitest after edits\n";
      }
      return "";
    },
    async listWorkspaceReview() {
      return {
        isGitRepo: true,
        branch: "HEAD",
        files: [{ path: "src/auth.ts", status: "modified", additions: 1, removals: 1 }],
      };
    },
    async readWorkspaceReview() {
      return {
        patch: "diff --git a/src/auth.ts b/src/auth.ts\n@@ -1 +1 @@\n-return false;\n+return true;",
      };
    },
    onConnectionStateChange(listener) {
      connListener = listener;
      return () => {
        connListener = undefined;
      };
    },
    async reconnect() {
      reconnectCount += 1;
      connListener?.("connected");
    },
  };

  return {
    host,
    sentPayloads,
    trapResolutions,
    emitCoordEvent: (ev: JournalEvent) => {
      for (const cb of watchCallbacks) cb(ev);
    },
    emitChildDelta: (text: string, idx: number) => {
      for (const cb of childDeltaCallbacks) {
        cb({
          actor_id: "act_child_coding_1",
          call_id: "call_stream",
          chunk_index: idx,
          data: { type: "text_delta", text },
        });
      }
    },
    triggerConnectionDrop: () => connListener?.("reconnecting"),
    getReconnectCount: () => reconnectCount,
    setTrapLock: (fn: () => void) => {
      resolveTrapDeferred = fn;
    },
    releaseTrapLock: () => {
      const fn = resolveTrapDeferred;
      resolveTrapDeferred = null;
      fn?.();
    },
  };
}

describe("duya.coordinator/v1 TUI Extension integration", () => {
  it("renders responsive wide (>=110) dual-column layout and narrow (<110) drawer layout with Memory partition & Verbose toggle", async () => {
    const registry = createBuiltinTuiRegistry([createCoordinatorTuiExtension()]);
    const ext = registry.resolveProtocolExtension(COORDINATOR_PROTOCOL_ID);
    expect(ext).not.toBeNull();
    const fake = makeFakeCoordinatorHarness();
    const markdown = registry.resolveMarkdownService();

    const shellHost = new ProtocolShellHost({
      actorId: "act_coord_1",
      protocol: COORDINATOR_PROTOCOL_ID,
      traits: ["duya.conversation/v1"],
      extension: ext!,
      host: fake.host,
      registry,
      markdown,
      cwd: "/tmp/ws",
      home: "/tmp",
      capabilities: { images: null, hyperlinks: false },
      theme: "dark",
      onInvalidate: () => {},
      onExit: () => {},
    });

    await shellHost.init();

    // Wide layout (120x30): 66%/34% side-by-side with Tasks tab visible
    const wide = linesToText(shellHost.render(120, 30, true).lines);
    expect(wide).toContain("duya project · tui-demo");
    expect(wide).toContain("[1] Tasks(2)");
    expect(wide).toContain("READY FOR REVIEW");
    expect(wide).toContain("t1 · Auth middleware");

    // Switch to Memory tab via /memory slash command -> partitioned Decisions & Context
    shellHost.insertText("/memory");
    await shellHost.handleKey({ type: "key", name: "return", sequence: "\r" });
    const memoryWide = linesToText(shellHost.render(120, 30, true).lines);
    expect(memoryWide).toContain("DECISIONS (decisions.md · append-only)");
    expect(memoryWide).toContain("[ADR-1] Isolate worktrees");
    expect(memoryWide).toContain("CONTEXT (context.md · mutable)");
    expect(memoryWide).toContain("Run vitest after edits");

    // Toggle Verbose via /verbose -> reveals worktree path & gate check details
    shellHost.insertText("/verbose");
    await shellHost.handleKey({ type: "key", name: "return", sequence: "\r" });
    const verboseWide = linesToText(shellHost.render(120, 30, true).lines);
    expect(verboseWide).toContain("Verbose");
    expect(verboseWide).toContain("pass: command_exit_zero: vitest");

    // Narrow layout (<110 cols): right panel hidden until Tab toggles drawer
    const narrowClosed = linesToText(shellHost.render(90, 28, true).lines);
    expect(narrowClosed).not.toContain("[1] Tasks(2)");
    await shellHost.handleKey({ type: "key", name: "tab", sequence: "\t" });
    const narrowOpen = linesToText(shellHost.render(90, 28, true).lines);
    expect(narrowOpen).toContain("DECISIONS (decisions.md · append-only)");

    await shellHost.dispose();
  });

  it("mounts Split View read-only Child Peek (duya.conversation/v1), streams child output, and prefills @<task_id> on 'i'", async () => {
    const registry = createBuiltinTuiRegistry([createCoordinatorTuiExtension(), createCodingTuiExtension()]);
    const ext = registry.resolveProtocolExtension(COORDINATOR_PROTOCOL_ID)!;
    const fake = makeFakeCoordinatorHarness();
    const markdown = registry.resolveMarkdownService();

    const shellHost = new ProtocolShellHost({
      actorId: "act_coord_1",
      protocol: COORDINATOR_PROTOCOL_ID,
      traits: [],
      extension: ext,
      host: fake.host,
      registry,
      markdown,
      cwd: "/tmp/ws",
      home: "/tmp",
      capabilities: { images: null, hyperlinks: false },
      theme: "dark",
      onInvalidate: () => {},
      onExit: () => {},
    });

    await shellHost.init();

    // Open Split View Child Peek via /peek t1
    shellHost.insertText("/peek t1");
    await shellHost.handleKey({ type: "key", name: "return", sequence: "\r" });

    // Emit live streaming delta on child actor
    fake.emitChildDelta("Streaming child reasoning...", 0);

    const splitText = linesToText(shellHost.render(150, 30, true).lines);
    expect(splitText).toContain("Split Peek › t1 (duya-coding · Read-Only) · [i] 传话主控台 · [Esc] 关闭");
    expect(splitText).toContain("Updating auth middleware.");
    expect(splitText).toContain("> edit src/auth.ts");
    expect(splitText).toContain("Streaming child reasoning...");
    // Readonly mode hides child composer
    expect(splitText).not.toContain("STEER >");

    // Narrow screen (< 110 cols) renders full-width read-only Child Peek
    const narrowPeek = linesToText(shellHost.render(90, 28, true).lines);
    expect(narrowPeek).toContain("Split Peek › t1 (duya-coding · Read-Only) · [i] 传话主控台 · [Esc] 关闭");
    expect(narrowPeek).toContain("Updating auth middleware.");

    // Pressing 'i' exits Split View Peek and prefills Coordinator composer with "@t1 "
    await shellHost.handleKey({ type: "key", name: "i", sequence: "i" });
    expect(shellHost.activeChildPeek).toBeNull();
    expect(shellHost.editor.text).toBe("@t1 ");

    await shellHost.dispose();
  });

  it("opens Gate Receipt & Worktree Diff modal via /diff <task_id> and supports Anti-Scroll-Hijacking, Ctrl+G non-focus-steal, and submission lock", async () => {
    const registry = createBuiltinTuiRegistry([createCoordinatorTuiExtension()]);
    const ext = registry.resolveProtocolExtension(COORDINATOR_PROTOCOL_ID)!;
    const fake = makeFakeCoordinatorHarness();
    const markdown = registry.resolveMarkdownService();

    const shellHost = new ProtocolShellHost({
      actorId: "act_coord_1",
      protocol: COORDINATOR_PROTOCOL_ID,
      traits: [],
      extension: ext,
      host: fake.host,
      registry,
      markdown,
      cwd: "/tmp/ws",
      home: "/tmp",
      capabilities: { images: null, hyperlinks: false },
      theme: "dark",
      onInvalidate: () => {},
      onExit: () => {},
    });

    await shellHost.init();

    // User types a draft in composer -> incoming blocker event must NEVER steal composer focus
    shellHost.insertText("Keep typing draft");
    fake.emitCoordEvent({
      actor_id: "act_coord_1",
      seq: 4,
      epoch: 1,
      event_type: "coordinator.question",
      correlation_id: null,
      causation_ref: null,
      payload: { question: "Pick region", options: ["us-east", "eu-west"] },
      created_at_ms: 1300,
    });
    // Continuing to type still appends to composer draft
    shellHost.insertText("!");
    expect(shellHost.editor.text).toBe("Keep typing draft!");

    // Anti-scroll-hijacking: scroll up -> new reply increments unread banner without resetting scrollOffset
    await shellHost.handleKey({ type: "key", name: "pageup", sequence: "" });
    fake.emitCoordEvent({
      actor_id: "act_coord_1",
      seq: 5,
      epoch: 1,
      event_type: "coordinator.reply",
      correlation_id: null,
      causation_ref: null,
      payload: { message: "Background update while reading history" },
      created_at_ms: 1400,
    });
    const scrolledText = linesToText(shellHost.render(120, 30, true).lines);
    expect(scrolledText).toContain("↓ 1 new update(s)");

    // Ctrl+G focuses pending trap blocker; Shift+Y triggers submission lock ("Submitting...")
    expect(shellHost.handlesKey({ type: "key", name: "g", sequence: "\x07", ctrl: true })).toBe(true);
    await shellHost.handleKey({ type: "key", name: "g", sequence: "\x07", ctrl: true });

    let release!: () => void;
    const lockPromise = new Promise<void>((r) => {
      release = r;
    });
    fake.setTrapLock(() => {
      void lockPromise;
    });

    const firstApprove = shellHost.handleKey({ type: "key", name: "y", sequence: "Y", shift: true });
    const lockedText = linesToText(shellHost.render(120, 30, true).lines);
    expect(lockedText).toContain("Submitting");
    // Second Shift+Y while in-flight is blocked by submission lock
    await shellHost.handleKey({ type: "key", name: "y", sequence: "Y", shift: true });
    expect(fake.trapResolutions).toHaveLength(1);
    fake.releaseTrapLock();
    release();
    await firstApprove;

    // Open Worktree Diff via /diff t1
    shellHost.editor.text = "";
    shellHost.editor.cursor = 0;
    shellHost.insertText("/diff t1");
    await shellHost.handleKey({ type: "key", name: "return", sequence: "\r" });
    const diffText = linesToText(shellHost.render(120, 30, true).lines);
    expect(diffText).toContain("Gate Receipt & Worktree Diff › t1");
    expect(diffText).toContain("Verification Gate: PASSED");
    expect(diffText).toContain("+return true;");

    // Crash reconnect preserves composer draft and shows Reconnecting... without clearing state
    await shellHost.handleKey({ type: "key", name: "escape", sequence: "\x1b" });
    shellHost.insertText("unsent draft");
    fake.triggerConnectionDrop();
    const reconnectingText = linesToText(shellHost.render(120, 30, true).lines);
    expect(reconnectingText).toContain("Reconnecting...");
    expect(shellHost.editor.text).toBe("unsent draft");

    await shellHost.performReconnect();
    expect(fake.getReconnectCount()).toBe(1);
    const recoveredText = linesToText(shellHost.render(120, 30, true).lines);
    expect(recoveredText).not.toContain("Reconnecting...");
    expect(shellHost.editor.text).toBe("unsent draft");

    await shellHost.dispose();
  });

  it("falls back to generic read-only event timeline for unregistered protocols", async () => {
    const registry = createBuiltinTuiRegistry([createCoordinatorTuiExtension()]);
    const fallbackExt = registry.resolveProtocolExtension("custom.unregistered/v9", []);
    expect(fallbackExt?.protocol).toBe("*");
    const fake = makeFakeCoordinatorHarness();
    const markdown = registry.resolveMarkdownService();

    const shellHost = new ProtocolShellHost({
      actorId: "act_coord_1",
      protocol: "custom.unregistered/v9",
      traits: [],
      extension: fallbackExt!,
      host: fake.host,
      registry,
      markdown,
      cwd: "/tmp/ws",
      home: "/tmp",
      capabilities: { images: null, hyperlinks: false },
      theme: "dark",
      onInvalidate: vi.fn(),
      onExit: vi.fn(),
    });

    await shellHost.init();
    const rendered = linesToText(shellHost.render(100, 24, true).lines);
    expect(rendered).toContain("Read-Only Event Timeline");
    expect(rendered).toContain("J#1 coordinator.user_message");

    await shellHost.dispose();
  });
});
