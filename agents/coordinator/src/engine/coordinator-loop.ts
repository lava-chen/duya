import {
  connectHarness,
  createVirtualFsClient,
  type HarnessConnection,
} from "@duya/harness-sdk";
import type {
  ChannelMessage,
  JsonValue,
  SyscallSpawnRequest,
} from "@duya/protocol";
import { LlmPolicy } from "../policy/llm.js";
import { ScriptedPolicy } from "../policy/scripted.js";
import type { CoordinatorPolicy, PolicyAction } from "../policy/types.js";
import { projectWorkspace } from "../projection.js";
import {
  COORDINATOR_CONTEXT_PATH,
  parseCoordinatorInboundMessage,
  parseProjectControlState,
  type ProjectControlState,
  type TaskRecord,
} from "../protocol.js";
import { reconcileCoordinatorEffects } from "../reconcile.js";
import {
  addTasksToState,
  advanceWaveAfterWait,
  appendConversationTurn,
  applyHumanResolution,
  applyTaskQuestion,
  applyTaskReceipt,
  applyVerificationOutcome,
  attachChildActorId,
  computeProjectPhase,
  createProjectControlState,
  ensureActiveWait,
  findReadyTasks,
  handleUnexpectedChildTermination,
  markTaskSpawning,
} from "../state.js";
import { runVerificationGate } from "../verify.js";
import {
  getWorkerAdapter,
  normalizeWorkerReceiptMessage,
} from "../workers/adapter.js";
import {
  applyWorktreeChangesToMain,
  cleanupTaskWorktree,
  ensureTaskWorktree,
  inspectWorktreeDiff,
  readWorktreeFullDiff,
} from "../worktree.js";

async function selectCoordinatorPolicy(conn: HarnessConnection): Promise<CoordinatorPolicy> {
  const mode = (process.env.DUYA_COORDINATOR_POLICY ?? "auto").trim().toLowerCase();
  if (mode === "scripted") {
    return new ScriptedPolicy();
  }
  const modelProfile = process.env.DUYA_MODEL_PROFILE ?? "default";
  if (mode === "llm") {
    return new LlmPolicy({ kernel: conn, modelProfile });
  }
  try {
    const grants = await conn.actors.capabilities();
    const hasModelGrant = grants.some(
      (g) =>
        g.revoked_at_ms == null &&
        g.policy !== "deny" &&
        (g.resource_pattern === "*" ||
          g.resource_pattern === "/models/*" ||
          g.resource_pattern.startsWith("/models/")),
    );
    if (hasModelGrant) {
      return new LlmPolicy({ kernel: conn, modelProfile });
    }
  } catch {
    // Fall back to ScriptedPolicy if capabilities query is unavailable.
  }
  return new ScriptedPolicy();
}

function applyPolicyActions(
  current: ProjectControlState | null,
  actions: readonly PolicyAction[],
): {
  state: ProjectControlState | null;
  cancelTaskIds: string[];
  replies: string[];
  questions: Array<{ question: string; options?: string[] }>;
} {
  let state = current;
  const cancelTaskIds: string[] = [];
  const replies: string[] = [];
  const questions: Array<{ question: string; options?: string[] }> = [];

  for (const action of actions) {
    switch (action.kind) {
      case "init_project": {
        state = createProjectControlState(
          action.project_id,
          action.goal,
          action.tasks,
          action.memory_notes ?? [],
        );
        break;
      }
      case "add_tasks": {
        if (!state) break;
        state = addTasksToState(state, action.tasks);
        break;
      }
      case "cancel_tasks": {
        cancelTaskIds.push(...action.task_ids);
        if (state) {
          const next = structuredClone(state);
          for (const taskId of action.task_ids) {
            const task = next.tasks[taskId];
            if (task && task.status !== "done") {
              task.status = "blocked";
              task.last_error = "Cancelled by human instruction";
            }
          }
          next.projection_version += 1;
          next.phase = computeProjectPhase(next);
          state = next;
        }
        break;
      }
      case "resolve_task": {
        if (!state) break;
        state = applyHumanResolution(state, {
          kind: "project.resolve",
          task_id: action.task_id,
          decision: action.decision,
          note: action.note,
          updated_actions: action.updated_actions,
          updated_verify_rules: action.updated_verify_rules,
        });
        break;
      }
      case "update_memory": {
        if (!state) break;
        const next = structuredClone(state);
        next.memory_notes.push(...action.notes);
        next.projection_version += 1;
        state = next;
        break;
      }
      case "ask_human": {
        questions.push({ question: action.question, options: action.options });
        if (state) {
          const next = structuredClone(state);
          next.pending_human_question = { question: action.question, options: action.options };
          next.phase = computeProjectPhase(next);
          state = appendConversationTurn(next, "coordinator", `Question: ${action.question}`);
        }
        break;
      }
      case "reply_user": {
        replies.push(action.message);
        if (state) {
          state = appendConversationTurn(state, "coordinator", action.message);
        }
        break;
      }
    }
  }
  return { state, cancelTaskIds, replies, questions };
}

export interface RunCoordinatorOptions {
  kernel?: HarnessConnection;
  policy?: CoordinatorPolicy;
}

export async function runCoordinator(options: RunCoordinatorOptions = {}): Promise<void> {
  const conn = options.kernel ?? (await connectHarness());
  const fs = createVirtualFsClient(conn);

  try {
    const boot = await conn.bootstrap();
    const policy = options.policy ?? (await selectCoordinatorPolicy(conn));
    let cpSeq = boot.checkpoint?.cp_seq ?? 0;
    let state = parseProjectControlState(boot.checkpoint?.control_state);

    // Emit startup event with real OS PID for observability and deterministic supervision.
    {
      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        events: [
          {
            event_type: "coordinator.started",
            payload: {
              pid: process.pid,
              project_id: state?.project_id ?? null,
              phase: state?.phase ?? "idle",
              wave: state?.wave ?? 0,
              active_wait: state?.active_wait?.correlation_id ?? null,
            },
          },
        ],
      });
      cpSeq = committed.cp_seq;
    }

    // Reconcile any UNKNOWN Coordinator projection writes before resuming work.
    const reconciled = await reconcileCoordinatorEffects(
      conn,
      fs,
      state,
      boot.unresolved_effects,
    );
    if (reconciled.length > 0) {
      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        events: [
          {
            event_type: "coordinator.reconciled",
            payload: { pid: process.pid, reconciled },
          },
        ],
      });
      cpSeq = committed.cp_seq;
    }

    const pendingMessages: ChannelMessage[] = [];

    const readMemory = async (): Promise<string> => {
      try {
        return (await fs.readText(COORDINATOR_CONTEXT_PATH)) ?? "";
      } catch {
        return "";
      }
    };

    const processMessage = async (msg: ChannelMessage): Promise<void> => {
      if (msg.sender.kind === "system") {
        const committed = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          ackedSeqs: [msg.seq],
          events: [
            {
              event_type: "coordinator.system_message",
              payload: {
                idempotency_key: msg.idempotency_key,
                payload: msg.payload,
              },
            },
          ],
        });
        cpSeq = committed.cp_seq;
        return;
      }

      const normalizedReceipt = state ? normalizeWorkerReceiptMessage(msg, state) : null;
      const parsed = normalizedReceipt ?? parseCoordinatorInboundMessage(msg.payload);
      const events: Array<{ event_type: string; payload: JsonValue }> = [];
      let verifyTaskId: string | undefined;

      if (
        parsed.kind === "project.start" ||
        parsed.kind === "project.message" ||
        parsed.kind === "project.resolve"
      ) {
        if (state && (parsed.kind === "project.message" || parsed.kind === "project.resolve")) {
          const cleared = structuredClone(state);
          cleared.pending_human_question = null;
          state = cleared;
          if (parsed.kind === "project.message" && parsed.text) {
            state = appendConversationTurn(state, "human", parsed.text);
          }
        }
        const memory = await readMemory();
        const actions = await policy.decide(state, memory, parsed);
        const applied = applyPolicyActions(state, actions);
        state = applied.state;
        if (state && parsed.kind === "project.start") {
          state = appendConversationTurn(state, "human", parsed.goal);
        }
        for (const taskId of applied.cancelTaskIds) {
          const childId = state?.tasks[taskId]?.child_actor_id;
          if (childId) {
            await conn.actors.cancel({ child_actor_id: childId, reason: "cancelled_by_coordinator" });
          }
        }
        for (const reply of applied.replies) {
          events.push({
            event_type: "coordinator.reply",
            payload: { message: reply, project_id: state?.project_id ?? null },
          });
        }
        for (const q of applied.questions) {
          events.push({
            event_type: "coordinator.question",
            payload: {
              question: q.question,
              options: q.options ?? [],
              project_id: state?.project_id ?? null,
            },
          });
        }
      } else if (parsed.kind === "project.worktree") {
        if (state) {
          const task = state.tasks[parsed.task_id];
          if (!task || !task.worktree_path) {
            events.push({
              event_type: "coordinator.reply",
              payload: {
                message: `Task ${parsed.task_id} has no isolated worktree.`,
                project_id: state.project_id,
              },
            });
          } else if (parsed.action === "diff") {
            const patch = await readWorktreeFullDiff(
              conn,
              fs,
              task.worktree_path,
              state.project_id,
              task.id,
              task.active_attempt,
            );
            events.push({
              event_type: "coordinator.reply",
              payload: {
                message: `Worktree diff for ${task.id} (${task.worktree_path}):\n${patch}`,
                project_id: state.project_id,
              },
            });
          } else if (parsed.action === "apply") {
            try {
              const { applied_files } = await applyWorktreeChangesToMain(
                conn,
                fs,
                task.worktree_path,
                state.project_id,
                task.id,
                task.active_attempt,
              );
              const next = structuredClone(state);
              next.tasks[task.id].worktree_applied = true;
              next.projection_version += 1;
              state = next;
              events.push({
                event_type: "coordinator.reply",
                payload: {
                  message: `Applied ${applied_files.length} file(s) from ${task.id} worktree to main workspace: ${applied_files.join(", ")}`,
                  project_id: state.project_id,
                },
              });
            } catch (err) {
              events.push({
                event_type: "coordinator.reply",
                payload: {
                  message: `Failed to apply worktree for ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
                  project_id: state.project_id,
                },
              });
            }
          } else if (parsed.action === "cleanup") {
            await cleanupTaskWorktree(conn, state.project_id, task.id, task.active_attempt);
            const next = structuredClone(state);
            next.tasks[task.id].worktree_cleaned = true;
            next.projection_version += 1;
            state = next;
            events.push({
              event_type: "coordinator.reply",
              payload: {
                message: `Cleaned up worktree for ${task.id} (${task.worktree_path}).`,
                project_id: state.project_id,
              },
            });
          }
        }
      } else if (parsed.kind === "task.progress") {
        events.push({
          event_type: "coordinator.task.progress",
          payload: parsed as unknown as JsonValue,
        });
      } else if (parsed.kind === "task.question") {
        if (state) {
          const applied = applyTaskQuestion(state, parsed);
          state = applied.state;
          events.push({
            event_type: applied.ignored ? "coordinator.fenced_ignored" : "coordinator.task.question",
            payload: parsed as unknown as JsonValue,
          });
        }
      } else if (parsed.kind === "task.result") {
        if (state) {
          const applied = applyTaskReceipt(state, parsed);
          state = applied.state;
          verifyTaskId = applied.needsVerification;
          events.push({
            event_type: applied.ignored ? "coordinator.fenced_ignored" : "coordinator.task.receipt",
            payload: {
              task_id: parsed.task_id,
              attempt: parsed.attempt,
              status: parsed.status,
              ignored: applied.ignored,
              reason: applied.reason ?? null,
            },
          });
        }
      }

      // If an active_wait was interrupted by a state-advancing event, advance wave now.
      if (state?.active_wait && parsed.kind !== "task.progress") {
        state = advanceWaveAfterWait(state);
      }

      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: (state ?? undefined) as JsonValue | undefined,
        ackedSeqs: [msg.seq],
        events,
      });
      cpSeq = committed.cp_seq;

      if (state && verifyTaskId) {
        const task = state.tasks[verifyTaskId];
        let diffSummary: TaskRecord["diff_summary"] | undefined;
        let modifiedPaths = task.last_receipt?.modified_paths ?? [];
        if (task.worktree_path) {
          diffSummary = await inspectWorktreeDiff(
            conn,
            task.worktree_path,
            state.project_id,
            task.id,
            task.active_attempt,
          );
          if (modifiedPaths.length === 0 && diffSummary.changed_files.length > 0) {
            modifiedPaths = diffSummary.changed_files.map((f) => `/workspace/${f}`);
          }
        }
        const verification = await runVerificationGate(fs, task, modifiedPaths, conn);
        state = applyVerificationOutcome(state, verifyTaskId, {
          ok: verification.ok,
          failures: verification.failures,
          diffSummary: verification.ok ? diffSummary : undefined,
          summaryNote: verification.ok
            ? `[done:${task.id}] ${task.title}: ${task.last_receipt?.summary ?? "verified"}`
            : undefined,
        });
        const verifyCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
          events: [
            {
              event_type: "coordinator.task.verified",
              payload: {
                project_id: state.project_id,
                task_id: verifyTaskId,
                ok: verification.ok,
                failures: verification.failures,
                evidence: verification.evidence,
                next_status: state.tasks[verifyTaskId].status,
                ...(diffSummary ? { worktree_path: diffSummary.worktree_path, changed_files: diffSummary.changed_files } : {}),
              },
            },
          ],
        });
        cpSeq = verifyCommit.cp_seq;

        // Let policy (e.g. LlmPolicy) summarize task completion and distill repo memory.
        if (parsed.kind === "task.result") {
          const memory = await readMemory();
          const postActions = await policy.decide(state, memory, parsed);
          if (postActions.length > 0) {
            const postApplied = applyPolicyActions(state, postActions);
            state = postApplied.state ?? state;
            const postEvents: Array<{ event_type: string; payload: JsonValue }> = [
              ...postApplied.replies.map((message) => ({
                event_type: "coordinator.reply",
                payload: { message, project_id: state?.project_id ?? null } as JsonValue,
              })),
              ...postApplied.questions.map((q) => ({
                event_type: "coordinator.question",
                payload: {
                  question: q.question,
                  options: q.options ?? [],
                  project_id: state?.project_id ?? null,
                } as JsonValue,
              })),
            ];
            const postCommit = await conn.commit({
              expectedCheckpointSeq: cpSeq,
              controlState: state as unknown as JsonValue,
              events: postEvents,
            });
            cpSeq = postCommit.cp_seq;
          }
        }
      }

      if (state) {
        await projectWorkspace(fs, state);
      }
    };

    const spawnPendingAndRecoverInflight = async (): Promise<void> => {
      if (!state) return;

      // 1. Recover any task that crashed between persisting spawn_args_snapshot and child_actor_id.
      const incompleteSpawns = Object.values(state.tasks).filter(
        (t) => t.status === "running" && !t.child_actor_id && t.spawn_args_snapshot !== undefined,
      );
      const ready = findReadyTasks(state);
      if (incompleteSpawns.length === 0 && ready.length === 0) return;

      // Ensure coordinator/memory/ exists on disk before spawning any child that mounts it read-only.
      await projectWorkspace(fs, state);
      for (const task of incompleteSpawns) {
        const reply = await conn.actors.spawn(
          task.spawn_args_snapshot as unknown as SyscallSpawnRequest,
          { maxAttempts: 3 },
        );
        state = attachChildActorId(state, task.id, reply.child_actor_id);
        const committed = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
          events: [
            {
              event_type: "coordinator.task.spawned",
              payload: {
                project_id: state.project_id,
                task_id: task.id,
                attempt: task.active_attempt,
                child_actor_id: reply.child_actor_id,
                recovered_spawn: true,
              },
            },
          ],
        });
        cpSeq = committed.cp_seq;
      }

      // 2. Spawn all newly-ready pending tasks.
      const parentGrants = ready.length > 0 ? await conn.actors.capabilities() : [];
      for (const task of ready) {
        const adapter = getWorkerAdapter(task.worker_template);
        const needsWorktree = adapter.requiresWorktree || task.isolate_worktree === true;
        const worktreePath = needsWorktree
          ? await ensureTaskWorktree(conn, fs, state.project_id, task.id, task.active_attempt)
          : undefined;
        const req = adapter.buildSpawnRequest({
          coordinatorActorId: conn.actorId,
          projectId: state.project_id,
          task,
          worktreePath,
          parentGrants,
        });
        state = markTaskSpawning(state, task.id, req as unknown as JsonValue, worktreePath);
        const preCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
        });
        cpSeq = preCommit.cp_seq;

        const reply = await conn.actors.spawn(req, { maxAttempts: 3 });
        state = attachChildActorId(state, task.id, reply.child_actor_id);
        const postCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
          events: [
            {
              event_type: "coordinator.task.spawned",
              payload: {
                project_id: state.project_id,
                task_id: task.id,
                attempt: task.active_attempt,
                child_actor_id: reply.child_actor_id,
                worker_template: task.worker_template,
                worktree_path: worktreePath ?? null,
                recovered_spawn: false,
              },
            },
          ],
        });
        cpSeq = postCommit.cp_seq;
      }

      if (incompleteSpawns.length > 0 || ready.length > 0) {
        await projectWorkspace(fs, state);
      }
    };

    while (true) {
      if (pendingMessages.length > 0) {
        const next = pendingMessages.shift() as ChannelMessage;
        await processMessage(next);
        continue;
      }

      if (!state) {
        const msg = await conn.receive({ timeoutMs: 30_000 });
        if (!msg) {
          const parked = await conn.park({
            expectedCheckpointSeq: cpSeq,
            reason: "awaiting_project_start",
          });
          cpSeq = parked.cp_seq;
          if (parked.parked) return;
          if (parked.next_messages?.length) {
            pendingMessages.push(...parked.next_messages);
          }
          continue;
        }
        pendingMessages.push(msg);
        continue;
      }

      await spawnPendingAndRecoverInflight();

      const { state: withWait, wait } = ensureActiveWait(state);
      state = withWait;

      if (wait) {
        // Persist active_wait and emit waiting event BEFORE entering actors.wait
        // so crashes during wait reuse the exact same correlationId on restart.
        const preWaitCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
          events: [
            {
              event_type: "coordinator.waiting",
              payload: {
                pid: process.pid,
                project_id: state.project_id,
                wave: state.wave,
                correlation_id: wait.correlation_id,
                child_actor_ids: wait.child_actor_ids,
              },
            },
          ],
        });
        cpSeq = preWaitCommit.cp_seq;

        const waitReply = await conn.actors.wait({
          childActorIds: wait.child_actor_ids,
          mode: "any",
          correlationId: wait.correlation_id,
          messageCorrelations: wait.message_correlations,
          park: {
            expectedCheckpointSeq: cpSeq,
            controlState: state as unknown as JsonValue,
            reason: `waiting_workers:${wait.correlation_id}`,
          },
        });

        cpSeq = waitReply.cp_seq;
        if (waitReply.status === "parked") {
          return;
        }
        if (waitReply.status === "interrupted") {
          pendingMessages.push(...waitReply.next_messages);
          continue;
        }

        // status === "ready": one or more waited children reached a terminal state or matched receipt.
        // First drain any pending receipt messages from the inbox before treating terminal children as missing receipts.
        const maybeMsg = await conn.receive({ timeoutMs: 200 });
        if (maybeMsg) {
          pendingMessages.push(maybeMsg);
          continue;
        }

        state = advanceWaveAfterWait(state);
        for (const child of waitReply.results) {
          if (child.status === "TERMINATED" || child.status === "FAILED") {
            state = handleUnexpectedChildTermination(state, child.child_actor_id, child.status);
          }
        }
        const readyCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
        });
        cpSeq = readyCommit.cp_seq;
        await projectWorkspace(fs, state);
        continue;
      }

      // No running tasks and no ready tasks: project settles into idle or waiting_human.
      state.phase = computeProjectPhase(state);
      await projectWorkspace(fs, state);

      const settleCommit = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        events: [
          {
            event_type: "coordinator.phase",
            payload: {
              pid: process.pid,
              project_id: state.project_id,
              phase: state.phase,
              wave: state.wave,
            },
          },
        ],
      });
      cpSeq = settleCommit.cp_seq;

      const parked = await conn.park({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        reason: state.phase === "waiting_human" ? "waiting_human" : "idle",
      });
      cpSeq = parked.cp_seq;
      if (parked.parked) {
        return;
      }
      if (parked.next_messages?.length) {
        pendingMessages.push(...parked.next_messages);
      }
    }
  } finally {
    if (!options.kernel) {
      await conn.close();
    }
  }
}
