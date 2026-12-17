import { isProjectConstraintCommand } from "../engine/project-constraints.js";
import type { ActorRecord, JournalEvent, TrapRecord } from "@duya-ai/protocol";
import type {
  ChildPeekRequest,
  TuiExtension,
  TuiProtocolAttachContext,
  TuiProtocolCommandContext,
  TuiProtocolExtension,
  TuiProtocolKeyEvent,
  TuiProtocolRenderLayout,
  TuiProtocolSession,
} from "@duya/tui";
import {
  COORDINATOR_WIDE_MIN_COLS,
  renderCoordinatorActionPill,
  renderCoordinatorHeader,
  renderCoordinatorLayoutMain,
  renderCoordinatorLayoutSidePanel,
} from "./layout.js";
import {
  COORDINATOR_PROTOCOL_ID,
  createInitialCoordinatorViewState,
  reduceCoordinatorViewState,
  resolveCoordinatorKeyIntent,
  type CoordinatorViewAction,
  type CoordinatorViewState,
  type CoordinatorWorkspaceFilesInput,
} from "./view-model.js";

export * from "./view-model.js";
export * from "./layout.js";

function makeIdempotencyKey(prefix: string): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${rand}`;
}

async function readOptionalWorkspaceFile(
  host: TuiProtocolAttachContext["host"],
  actorId: string,
  relPath: string,
): Promise<string | null> {
  if (!host.readWorkspaceFile) return null;
  try {
    return await host.readWorkspaceFile(actorId, relPath);
  } catch {
    return null;
  }
}

async function readCoordinatorWorkspaceFiles(
  host: TuiProtocolAttachContext["host"],
  actorId: string,
): Promise<CoordinatorWorkspaceFilesInput> {
  const [planMd, statusMd, contextMd, decisionsMd] = await Promise.all([
    readOptionalWorkspaceFile(host, actorId, "coordinator/plan.md"),
    readOptionalWorkspaceFile(host, actorId, "coordinator/status.md"),
    readOptionalWorkspaceFile(host, actorId, "coordinator/memory/context.md"),
    readOptionalWorkspaceFile(host, actorId, "coordinator/memory/decisions.md"),
  ]);
  return { planMd, statusMd, contextMd, decisionsMd };
}

export function createCoordinatorProtocolExtension(): TuiProtocolExtension<CoordinatorViewState> {
  let activeHost: TuiProtocolAttachContext["host"] | null = null;

  const submitGuarded = async (
    ctx: TuiProtocolCommandContext<CoordinatorViewState>,
    submitId: string,
    work: () => Promise<void>,
  ): Promise<void> => {
    const current = ctx.getState();
    if (current.submittingIds.includes(submitId)) {
      ctx.showNotice("Submission already in progress; waiting for Kernel confirmation.");
      return;
    }
    ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "begin_submit", id: submitId }));
    try {
      await work();
      ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "end_submit", id: submitId }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.setState((prev) =>
        reduceCoordinatorViewState(prev, { type: "end_submit", id: submitId, error: msg }),
      );
      ctx.showNotice(msg);
    }
  };

  const openDiffForTask = async (
    ctx: TuiProtocolCommandContext<CoordinatorViewState>,
    taskId: string,
  ): Promise<void> => {
    const st = ctx.getState();
    const task = st.tasks[taskId];
    if (!task) {
      ctx.showNotice(`Unknown task: ${taskId}`);
      return;
    }
    const cachedPatch = st.worktreePatches[taskId] ?? task.diffSummary ?? "";
    const initialPatchLines = cachedPatch ? cachedPatch.split("\n") : [];
    const initialFiles = task.changedFiles.map((f) => ({
      path: f,
      status: "modified",
      additions: null,
      removals: null,
    }));

    ctx.setState((prev) =>
      reduceCoordinatorViewState(prev, {
        type: "open_diff",
        state: {
          taskId,
          worktreePath: task.worktreePath,
          verification: task.verification,
          files: initialFiles,
          patchLines: initialPatchLines,
          scrollOffset: 0,
          loading: Boolean(activeHost && task.childActorId && initialPatchLines.length === 0),
        },
      }),
    );

    if (activeHost && task.childActorId && activeHost.listWorkspaceReview && activeHost.readWorkspaceReview) {
      try {
        const reviewList = await activeHost.listWorkspaceReview(task.childActorId);
        const patches: string[] = [];
        for (const file of reviewList.files.slice(0, 12)) {
          const patchRes = await activeHost.readWorkspaceReview(task.childActorId, file.path);
          if (patchRes.patch) patches.push(patchRes.patch.trimEnd());
        }
        const combined = patches.join("\n\n");
        const patchLines = combined
          ? combined.split("\n")
          : initialPatchLines;
        ctx.setState((prev) =>
          prev.diffViewer?.taskId === taskId
            ? reduceCoordinatorViewState(prev, {
                type: "open_diff",
                state: {
                  ...prev.diffViewer,
                  files: reviewList.files.length > 0 ? reviewList.files : prev.diffViewer.files,
                  patchLines,
                  loading: false,
                },
              })
            : prev,
        );
        return;
      } catch {
        // Fall through to cached summary or coordinator project.worktree diff
      }
    }

    if (activeHost && task.worktreePath && initialPatchLines.length === 0) {
      try {
        await activeHost.sendChannel({
          actor_id: ctx.actorId,
          payload: { kind: "project.worktree", task_id: taskId, action: "diff" },
          priority: "normal",
          idempotency_key: makeIdempotencyKey(`diff:${taskId}`),
        });
      } catch {
        // Ignore
      }
    }

    ctx.setState((prev) =>
      prev.diffViewer?.taskId === taskId
        ? reduceCoordinatorViewState(prev, {
            type: "open_diff",
            state: { ...prev.diffViewer, loading: false },
          })
        : prev,
    );
  };

  const openPeekForTask = async (
    ctx: TuiProtocolCommandContext<CoordinatorViewState>,
    taskId: string,
  ): Promise<void> => {
    const task = ctx.getState().tasks[taskId];
    if (!task) {
      ctx.showNotice(`Unknown task: ${taskId}`);
      return;
    }
    if (!task.childActorId) {
      ctx.showNotice(`Task "${taskId}" has not spawned a child actor yet.`);
      return;
    }
    const req: ChildPeekRequest = {
      actorId: task.childActorId,
      taskId: task.id,
      title: task.title,
      workerTemplate: task.workerTemplate,
    };
    ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "set_child_peek", target: req }));
    await ctx.openChildPeek(req);
  };

  return {
    protocol: COORDINATOR_PROTOCOL_ID,
    id: "builtin.protocol.coordinator",
    order: 10,
    slashCommands: [
      { id: "constraint", argument: "<set|remove|list>", description: "Manage temporary constraints for future assignments" },
      { id: "tasks", description: "Switch right inspector to Tasks tab" },
      { id: "outputs", description: "Show Agents or legacy workflow outputs" },
      { id: "memory", description: "Show project documents or legacy context" },
      { id: "peek", argument: "<agent_id>", description: "Open the selected Agent’s transcript" },
      { id: "agents", description: "List project Agents" },
      { id: "tell", argument: "<agent_id> <message>", description: "Message a project Agent" },
      { id: "steer", argument: "<agent_id> <message>", description: "Live-steer an active project Worker" },
      { id: "stop", argument: "<agent_id>", description: "Soft-stop an active project Agent" },
      { id: "constraints", description: "Show active project constraints" },
      { id: "documents", description: "List project documents" },
      { id: "doc", argument: "<path>", description: "View a project document" },
      { id: "diff", argument: "<id>", description: "Inspect worktree diff for an Agent or legacy task" },
      {
        id: "resolve",
        argument: "<task_id> <accept_existing|retry|abort> [note]",
        description: "Legacy: resolve a conflict or blocked workflow task",
      },
      { id: "cancel", argument: "[task_id]", description: "Cancel a task or active turn" },
      { id: "verbose", argument: "[on|off]", description: "Toggle Simplified / Verbose timeline details" },
      { id: "apply", argument: "<id>", description: "Apply reviewed worktree changes to main" },
      { id: "cleanup", argument: "<id>", description: "Clean up a worktree" },
      { id: "approve", argument: "[trap_id]", description: "Approve pending trap" },
      { id: "deny", argument: "[trap_id]", description: "Deny pending trap" },
    ],

    async attach(
      ctx: TuiProtocolAttachContext<CoordinatorViewState>,
    ): Promise<TuiProtocolSession<CoordinatorViewState>> {
      activeHost = ctx.host;
      let state = createInitialCoordinatorViewState(ctx.actorId);
      const listeners = new Set<() => void>();
      let closed = false;
      let watchHandle: { unwatch(): Promise<void> } | null = null;
      let unsubConn: (() => void) | undefined;
      let journalCursor = 0;

      const emit = () => {
        for (const l of listeners) l();
        ctx.invalidate();
      };

      const dispatch = (action: CoordinatorViewAction) => {
        const next = reduceCoordinatorViewState(state, action);
        if (next !== state) {
          state = next;
          emit();
        }
      };

      const fetchSnapshotInputs = async (): Promise<{
        actor: ActorRecord;
        childActors: ActorRecord[];
        traps: TrapRecord[];
        workspaceFiles: CoordinatorWorkspaceFilesInput;
      }> => {
        const [{ actor }, childrenReply, rootTrapsReply, workspaceFiles] = await Promise.all([
          ctx.host.getActor(ctx.actorId),
          ctx.host.listActors({ parent_actor_id: ctx.actorId, limit: 256 }).catch(() => ({ actors: [] })),
          ctx.host.listTraps(ctx.actorId, "OPEN").catch(() => ({ traps: [] })),
          readCoordinatorWorkspaceFiles(ctx.host, ctx.actorId),
        ]);
        const childIds = new Set<string>(childrenReply.actors.map((child) => child.actor_id));
        for (const task of Object.values(state.tasks)) {
          if (task.childActorId) childIds.add(task.childActorId);
        }
        const childTrapReplies = await Promise.all(
          [...childIds].map((childId) =>
            ctx.host.listTraps(childId, "OPEN").catch(() => ({ traps: [] as TrapRecord[] })),
          ),
        );
        const allTraps = new Map<string, TrapRecord>();
        for (const t of [...rootTrapsReply.traps, ...childTrapReplies.flatMap((r) => r.traps)]) {
          allTraps.set(t.trap_id, t);
        }
        return {
          actor,
          childActors: childrenReply.actors,
          traps: [...allTraps.values()],
          workspaceFiles,
        };
      };

      const hydrate = async (replayEvents = false) => {
        try {
          const snap = await fetchSnapshotInputs();
          if (closed) return;
          journalCursor = Math.max(journalCursor, snap.actor.last_journal_seq);
          dispatch({
            type: "hydrate",
            actor: snap.actor,
            childActors: snap.childActors,
            traps: snap.traps,
            workspaceFiles: snap.workspaceFiles,
            events: replayEvents ? [] : undefined,
          });
        } catch (err) {
          if (closed) return;
          dispatch({
            type: "set_connection_state",
            state: "reconnecting",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };

      const syncSnapshotIncremental = async () => {
        try {
          const snap = await fetchSnapshotInputs();
          if (closed) return;
          dispatch({ type: "actor_synced", actor: snap.actor });
          dispatch({ type: "traps_synced", traps: snap.traps, childActors: snap.childActors });
          dispatch({ type: "workspace_synced", files: snap.workspaceFiles });
        } catch {
          // Transient sync errors will recover on next event or reconnect
        }
      };

      const startWatch = async () => {
        await watchHandle?.unwatch().catch(() => {});
        watchHandle = await ctx.host.watchJournal(
          {
            actor_id: ctx.actorId,
            from_seq: 0,
            include_ephemeral: true,
            include_children: true,
          },
          {
            onEvent: (event: JournalEvent) => {
              if (closed) return;
              if (event.actor_id === ctx.actorId) {
                journalCursor = Math.max(journalCursor, event.seq);
              }
              dispatch({ type: "journal_event", event });
              if (
                event.event_type === "CHECKPOINT_COMMITTED" ||
                event.event_type === "ACTOR_PARKED" ||
                event.event_type === "ACTOR_TERMINATED" ||
                event.event_type === "TRAP_RAISED" ||
                event.event_type === "TRAP_RESOLVED" ||
                event.event_type === "coordinator.task.verified" ||
                event.event_type === "coordinator.task.spawned" ||
                event.event_type === "coordinator.cli_worker.awaiting_trap" ||
                event.event_type === "coordinator.worktree.diff"
              ) {
                void syncSnapshotIncremental();
              }
            },
          },
        );
      };

      unsubConn = ctx.host.onConnectionStateChange?.((connState) => {
        if (closed) return;
        dispatch({ type: "set_connection_state", state: connState });
      });

      await hydrate(false);
      if (!closed) {
        await startWatch().catch(() => {});
      }

      return {
        getState: () => state,
        setState: (updater) => {
          const next = typeof updater === "function" ? updater(state) : updater;
          if (next !== state) {
            state = next;
            emit();
          }
        },
        subscribe: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onWheel: (direction) => {
          dispatch({ type: "scroll_timeline", delta: direction === "up" ? 4 : -4 });
        },
        onReconnect: async () => {
          dispatch({ type: "set_connection_state", state: "reconnecting" });
          await hydrate(true);
          await startWatch();
          dispatch({ type: "set_connection_state", state: "connected", error: null });
        },
        handlesKey: (key: TuiProtocolKeyEvent) => Boolean(key.ctrl && key.name === "g"),
        dispose: async () => {
          closed = true;
          activeHost = null;
          listeners.clear();
          unsubConn?.();
          await watchHandle?.unwatch().catch(() => {});
          watchHandle = null;
        },
      };
    },

    renderHeader(state, layout): ReturnType<typeof renderCoordinatorHeader> {
      return renderCoordinatorHeader(state, layout);
    },

    renderMain(state, layout): ReturnType<typeof renderCoordinatorLayoutMain> {
      return renderCoordinatorLayoutMain(state, layout);
    },

    renderSidePanel(state, layout): ReturnType<typeof renderCoordinatorLayoutSidePanel> {
      return renderCoordinatorLayoutSidePanel(state, layout);
    },

    renderActionPill(state, layout): ReturnType<typeof renderCoordinatorActionPill> {
      return renderCoordinatorActionPill(state, layout);
    },

    async handleInput(
      state: CoordinatorViewState,
      text: string,
      ctx: TuiProtocolCommandContext<CoordinatorViewState>,
    ): Promise<boolean> {
      if (ctx.readonlyMode) {
        ctx.showNotice("Read-only mode: input disabled.");
        return true;
      }
      const trimmed = text.trim();
      if (!trimmed) return true;

      const narrow = ctx.width < COORDINATOR_WIDE_MIN_COLS;
      if (trimmed === "/agents" || trimmed === "/documents" || trimmed.startsWith("/doc ")) {
        if (!state.native) { ctx.showNotice("Available in native Coordinator projects."); return true; }
        if (trimmed.startsWith("/doc ")) {
          const path = trimmed.slice(5).trim();
          if (!Object.hasOwn(state.documents, path)) { ctx.showNotice("Unknown project document."); return true; }
          ctx.setState(prev => reduceCoordinatorViewState(prev, { type: "select_document", path, openDrawer: narrow }));
        } else {
          ctx.setState(prev => reduceCoordinatorViewState({ ...prev, selectedDocument: undefined }, {
            type: "set_tab", tab: trimmed === "/agents" ? "outputs" : "memory", openDrawer: narrow,
          }));
        }
        return true;
      }
      if (trimmed === "/tell" || trimmed.startsWith("/tell ")) {
        const [, id, text] = /^\/tell\s+(\S+)\s+([\s\S]+)$/u.exec(trimmed) ?? [];
        if (!id || !text || !Object.hasOwn(state.agents, id)) { ctx.showNotice("Usage: /tell <project_agent_id> <message>"); return true; }
        await submitGuarded(ctx, `agent:${id}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          await activeHost.sendChannel({
            actor_id: ctx.actorId, payload: { kind: "project.agent.send", actor_id: id, text },
            priority: "normal", idempotency_key: makeIdempotencyKey(`agent:${id}`),
          });
        });
        return true;
      }
      if (trimmed === "/steer" || trimmed.startsWith("/steer ")) {
        const [, id, msgText] = /^\/steer\s+(\S+)\s+([\s\S]+)$/u.exec(trimmed) ?? [];
        if (!id || !msgText || !Object.hasOwn(state.agents, id)) { ctx.showNotice("Usage: /steer <project_agent_id> <message>"); return true; }
        await submitGuarded(ctx, `steer:${id}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          await activeHost.sendChannel({
            actor_id: ctx.actorId, payload: { kind: "project.agent.steer", actor_id: id, text: msgText },
            priority: "normal", idempotency_key: makeIdempotencyKey(`steer:${id}`),
          });
        });
        return true;
      }
      if (trimmed === "/stop" || trimmed.startsWith("/stop ")) {
        const id = trimmed.slice("/stop".length).trim();
        if (!id || !Object.hasOwn(state.agents, id)) { ctx.showNotice("Usage: /stop <project_agent_id>"); return true; }
        await submitGuarded(ctx, `stop:${id}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          await activeHost.sendChannel({
            actor_id: ctx.actorId, payload: { kind: "project.agent.stop", actor_id: id },
            priority: "normal", idempotency_key: makeIdempotencyKey(`stop:${id}`),
          });
        });
        return true;
      }
      if (trimmed === "/constraints") {
        if (!state.constraints.length) {
          ctx.showNotice("No active project constraints. Use /constraint set ... to add one.");
        } else {
          ctx.showNotice(state.constraints.map(c => `${c.scope} · ${c.key}: ${c.text}`).join(" | "));
        }
        return true;
      }
      if (state.native && /^(?:\/resolve|\/cancel\s+\S)(?:\s|$)/u.test(trimmed)) {
        ctx.showNotice("This command applies to legacy scheduled tasks. Use /stop <agent_id> or project tools instead.");
        return true;
      }
      if (trimmed === "/tasks" || trimmed === "/outputs" || trimmed === "/memory") {
        const tab = trimmed.slice(1) as "tasks" | "outputs" | "memory";
        ctx.setState((prev) =>
          reduceCoordinatorViewState(prev, {
            type: "set_tab",
            tab,
            ...(narrow ? { openDrawer: true } : {}),
          }),
        );
        return true;
      }

      if (trimmed === "/verbose" || trimmed.startsWith("/verbose ")) {
        const arg = trimmed.slice("/verbose".length).trim().toLowerCase();
        const explicit = arg === "on" ? true : arg === "off" ? false : undefined;
        ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "toggle_verbose", verbose: explicit }));
        const nextVerbose = ctx.getState().verbose;
        ctx.showNotice(`Coordinator timeline: ${nextVerbose ? "Verbose" : "Simplified"}`);
        return true;
      }

      if (trimmed === "/peek" || trimmed.startsWith("/peek ")) {
        if (state.native) {
          const id = trimmed.slice("/peek".length).trim();
          const agent = Object.hasOwn(state.agents, id) ? state.agents[id] : undefined;
          if (!agent) { ctx.showNotice("Usage: /peek <project_agent_id>"); return true; }
          await ctx.openChildPeek({ actorId: agent.id, title: agent.label, workerTemplate: agent.harness });
          return true;
        }
        const taskId = trimmed.slice("/peek".length).trim() || state.selectedTaskId || "";
        if (!taskId) {
          ctx.showNotice("Usage: /peek <task_id>");
          return true;
        }
        await openPeekForTask(ctx, taskId);
        return true;
      }

      if (trimmed.startsWith("/diff")) {
        const targetId = trimmed.slice("/diff".length).trim() || state.selectedTaskId || "";
        if (state.native) {
          const agent = Object.hasOwn(state.agents, targetId)
            ? state.agents[targetId]
            : Object.values(state.agents).find((a) => a.worktree && !a.worktreeCleaned);
          if (!agent) { ctx.showNotice("Usage: /diff <agent_id>"); return true; }
          const cached = state.agentWorktreeDiffs[agent.id];
          ctx.setState((prev) => reduceCoordinatorViewState(prev, {
            type: "open_diff",
            state: {
              taskId: agent.id,
              worktreePath: cached?.worktreePath ?? agent.worktree,
              files: (cached?.changedFiles ?? agent.changedFiles ?? []).map((f) => ({ path: f, status: "modified", additions: null, removals: null })),
              patchLines: cached?.patch ? cached.patch.split("\n") : [],
              scrollOffset: 0,
              loading: !cached,
            },
          }));
          if (activeHost) {
            await activeHost.sendChannel({
              actor_id: ctx.actorId,
              payload: { kind: "project.agent.worktree", actor_id: agent.id, action: "diff" },
              priority: "normal",
              idempotency_key: makeIdempotencyKey(`wt:diff:${agent.id}`),
            }).catch(() => {});
          }
          return true;
        }
        if (!targetId) {
          ctx.showNotice("Usage: /diff <task_id>");
          return true;
        }
        await openDiffForTask(ctx, targetId);
        return true;
      }

      if (trimmed.startsWith("/resolve ")) {
        const parts = trimmed.slice("/resolve ".length).trim().split(/\s+/);
        const [taskId, decision, ...noteParts] = parts;
        if (!taskId || (decision !== "accept_existing" && decision !== "retry" && decision !== "abort")) {
          ctx.showNotice("Usage: /resolve <task_id> <accept_existing|retry|abort> [note]");
          return true;
        }
        const note = noteParts.join(" ").trim();
        await submitGuarded(ctx, `resolve:${taskId}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          await activeHost.sendChannel({
            actor_id: ctx.actorId,
            payload: {
              kind: "project.resolve",
              task_id: taskId,
              decision,
              ...(note ? { note } : {}),
            },
            priority: "normal",
            idempotency_key: makeIdempotencyKey(`resolve:${taskId}`),
          });
          ctx.showNotice(`Submitted resolution '${decision}' for ${taskId}`);
        });
        return true;
      }

      if (trimmed === "/cancel" || trimmed.startsWith("/cancel ")) {
        const taskId = trimmed.slice("/cancel".length).trim();
        await submitGuarded(ctx, `cancel:${taskId || "actor"}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          if (taskId) {
            await activeHost.sendChannel({
              actor_id: ctx.actorId,
              payload: { kind: "project.message", cancel_task_ids: [taskId] },
              priority: "normal",
              idempotency_key: makeIdempotencyKey(`cancel:${taskId}`),
            });
            ctx.showNotice(`Cancellation requested for task ${taskId}`);
          } else {
            await activeHost.signalActor(ctx.actorId, "CANCEL", "user_cancelled");
            ctx.showNotice("Cancel signal sent to Coordinator");
          }
        });
        return true;
      }

      if (trimmed.startsWith("/apply ") || trimmed.startsWith("/cleanup ")) {
        const [cmd, taskId] = trimmed.split(/\s+/);
        const action = cmd!.slice(1) as "apply" | "cleanup";
        if (!taskId) {
          ctx.showNotice(`Usage: /${action} <${state.native ? "agent_id" : "task_id"}>`);
          return true;
        }
        await submitGuarded(ctx, `worktree:${taskId}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          await activeHost.sendChannel({
            actor_id: ctx.actorId,
            payload: state.native
              ? { kind: "project.agent.worktree", actor_id: taskId, action }
              : { kind: "project.worktree", task_id: taskId, action },
            priority: "normal",
            idempotency_key: makeIdempotencyKey(`wt:${action}:${taskId}`),
          });
          ctx.showNotice(`Requested worktree ${action} for ${taskId}`);
        });
        return true;
      }

      if (trimmed === "/approve" || trimmed.startsWith("/approve ") || trimmed === "/deny" || trimmed.startsWith("/deny ")) {
        const [cmd, explicitId] = trimmed.split(/\s+/);
        const decision = cmd === "/approve" ? "approve" : "deny";
        const trapId = explicitId || state.openTraps[0]?.trapId;
        if (!trapId) {
          ctx.showNotice("No pending trap to resolve.");
          return true;
        }
        await submitGuarded(ctx, `trap:${trapId}`, async () => {
          if (!activeHost) throw new Error("Coordinator host disconnected");
          await activeHost.resolveTrap({
            trap_id: trapId,
            decision,
            payload: null,
            idempotency_key: makeIdempotencyKey(`trap:${decision}:${trapId}`),
          });
          ctx.showNotice(`Trap ${trapId.slice(0, 12)} ${decision === "approve" ? "approved" : "denied"}`);
        });
        return true;
      }

      if (trimmed.startsWith("/") && !isProjectConstraintCommand(trimmed)) {
        return false;
      }

      const initialized = Boolean(state.projectId || Object.keys(state.tasks).length > 0 || state.timeline.length > 0);
      await submitGuarded(ctx, `msg:${Date.now()}`, async () => {
        if (!activeHost) throw new Error("Coordinator host disconnected");
        const payload = initialized
          ? { kind: "project.message", text: trimmed }
          : {
              kind: "project.start",
              project_id: state.projectId ?? `project-${ctx.actorId.slice(0, 8)}`,
              goal: trimmed,
              tasks: [],
            };
        await activeHost.sendChannel({
          actor_id: ctx.actorId,
          payload,
          priority: "normal",
          idempotency_key: makeIdempotencyKey("coord-msg"),
        });
      });
      return true;
    },

    async handleKey(
      state: CoordinatorViewState,
      key: TuiProtocolKeyEvent,
      ctx: TuiProtocolCommandContext<CoordinatorViewState>,
    ): Promise<boolean> {
      const narrow = ctx.width < COORDINATOR_WIDE_MIN_COLS;
      // Note: pageup/pagedown/end scroll timeline cleanly when diffViewer isn't open
      if (!state.diffViewer) {
        if (key.name === "pageup") {
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "scroll_timeline", delta: 6 }));
          return true;
        }
        if (key.name === "pagedown") {
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "scroll_timeline", delta: -6 }));
          return true;
        }
        if (key.name === "end" && state.scrollOffset > 0) {
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "jump_timeline_bottom" }));
          return true;
        }
      }

      const intent = resolveCoordinatorKeyIntent(state, key, {
        narrow,
        composerEmpty: ctx.composerEmpty,
      });
      if (!intent) return false;

      switch (intent.type) {
        case "noop_safety_guard":
          ctx.showNotice(intent.reason);
          return true;
        case "jump_next_action":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "jump_next_action" }));
          return true;
        case "focus_composer":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "set_focus", area: "composer" }));
          return true;
        case "focus_tasks":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "set_focus", area: "tasks" }));
          return true;
        case "toggle_drawer":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "toggle_drawer" }));
          return true;
        case "toggle_verbose":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "toggle_verbose" }));
          ctx.showNotice(`Timeline: ${ctx.getState().verbose ? "Verbose" : "Simplified"}`);
          return true;
        case "set_tab":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "set_tab", tab: intent.tab }));
          return true;
        case "select_task_delta":
          ctx.setState((prev) =>
            reduceCoordinatorViewState(prev, { type: "select_task_delta", delta: intent.delta }),
          );
          return true;
        case "open_child_peek":
          await openPeekForTask(ctx, intent.taskId);
          return true;
        case "close_child_peek":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "set_child_peek", target: null }));
          ctx.closeChildPeek();
          return true;
        case "prefill_task":
          ctx.setState((prev) => {
            let next = reduceCoordinatorViewState(prev, { type: "close_diff" });
            next = reduceCoordinatorViewState(next, { type: "set_child_peek", target: null });
            next = reduceCoordinatorViewState(next, { type: "set_focus", area: "composer" });
            return next;
          });
          ctx.closeChildPeek();
          ctx.prefillComposer(`@${intent.taskId} `);
          return true;
        case "open_diff":
          if (state.native) {
            const agent = state.agents[intent.taskId];
            const cached = state.agentWorktreeDiffs[intent.taskId];
            ctx.setState((prev) => reduceCoordinatorViewState(prev, {
              type: "open_diff",
              state: {
                taskId: intent.taskId,
                worktreePath: cached?.worktreePath ?? agent?.worktree,
                files: (cached?.changedFiles ?? agent?.changedFiles ?? []).map((f) => ({ path: f, status: "modified", additions: null, removals: null })),
                patchLines: cached?.patch ? cached.patch.split("\n") : [],
                scrollOffset: 0,
                loading: !cached,
              },
            }));
            if (activeHost) {
              await activeHost.sendChannel({
                actor_id: ctx.actorId,
                payload: { kind: "project.agent.worktree", actor_id: intent.taskId, action: "diff" },
                priority: "normal",
                idempotency_key: makeIdempotencyKey(`wt:diff:${intent.taskId}`),
              }).catch(() => {});
            }
          } else {
            await openDiffForTask(ctx, intent.taskId);
          }
          return true;
        case "close_diff":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "close_diff" }));
          return true;
        case "scroll_diff":
          ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "scroll_diff", delta: intent.delta }));
          return true;
        case "resolve_trap":
          await submitGuarded(ctx, `trap:${intent.trapId}`, async () => {
            if (!activeHost) throw new Error("Coordinator host disconnected");
            await activeHost.resolveTrap({
              trap_id: intent.trapId,
              decision: intent.decision,
              payload: null,
              idempotency_key: makeIdempotencyKey(`trap:${intent.decision}:${intent.trapId}`),
            });
            ctx.showNotice(`Trap ${intent.decision === "approve" ? "approved" : "denied"}.`);
          });
          return true;
        case "resolve_reconcile":
          await submitGuarded(ctx, `resolve:${intent.taskId}`, async () => {
            if (!activeHost) throw new Error("Coordinator host disconnected");
            await activeHost.sendChannel({
              actor_id: ctx.actorId,
              payload: {
                kind: "project.resolve",
                task_id: intent.taskId,
                decision: intent.decision,
              },
              priority: "normal",
              idempotency_key: makeIdempotencyKey(`resolve:${intent.taskId}`),
            });
            ctx.showNotice(`Submitted '${intent.decision}' for ${intent.taskId}.`);
          });
          return true;
        case "answer_question":
          await submitGuarded(ctx, `question:${intent.taskId ?? "project"}`, async () => {
            if (!activeHost) throw new Error("Coordinator host disconnected");
            await activeHost.sendChannel({
              actor_id: ctx.actorId,
              payload: { kind: "project.message", text: intent.answer },
              priority: "normal",
              idempotency_key: makeIdempotencyKey("answer"),
            });
            ctx.setState((prev) => reduceCoordinatorViewState(prev, { type: "set_focus", area: "composer" }));
          });
          return true;
        case "worktree_action":
          await submitGuarded(ctx, `worktree:${intent.taskId}`, async () => {
            if (!activeHost) throw new Error("Coordinator host disconnected");
            await activeHost.sendChannel({
              actor_id: ctx.actorId,
              payload: state.native
                ? { kind: "project.agent.worktree", actor_id: intent.taskId, action: intent.action }
                : { kind: "project.worktree", task_id: intent.taskId, action: intent.action },
              priority: "normal",
              idempotency_key: makeIdempotencyKey(`wt:${intent.action}:${intent.taskId}`),
            });
            ctx.showNotice(`Requested worktree ${intent.action} for ${intent.taskId}.`);
          });
          return true;
      }
    },
  };
}

export function createCoordinatorTuiExtension(): TuiExtension {
  return {
    name: "builtin.protocol.coordinator",
    order: 10,
    register(api) {
      api.registerProtocolExtension?.(createCoordinatorProtocolExtension());
    },
  };
}

export default createCoordinatorTuiExtension;
