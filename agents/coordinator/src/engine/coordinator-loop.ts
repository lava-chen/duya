import {
  connectHarness,
  createVirtualFsClient,
  type HarnessConnection,
} from "@duya-ai/harness-sdk";
import {
  readConsumerBindingPlanFromEnv,
  type ConsumerBindingPlan,
} from "@duya/plugin";
import type {
  ChannelMessage,
  JsonValue,
  SyscallSpawnRequest,
} from "@duya-ai/protocol";
import { LlmPolicy } from "../policy/llm.js";
import { ScriptedPolicy } from "../policy/scripted.js";
import type { CoordinatorPolicy, PolicyAction } from "../policy/types.js";
import { projectWorkspace } from "../projection.js";
import {
  COORDINATOR_CONTEXT_PATH,
  COORDINATOR_DECISIONS_PATH,
  COORDINATOR_PLAN_PATH,
  COORDINATOR_STATUS_PATH,
  parseCoordinatorInboundMessage,
  parseProjectControlState,
  type CoordinatorInboundMessage,
  type DelegationContext,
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
  memoryUpdates: string[];
  tasksChanged: boolean;
} {
  let state = current;
  const cancelTaskIds: string[] = [];
  const replies: string[] = [];
  const questions: Array<{ question: string; options?: string[] }> = [];
  const memoryUpdates: string[] = [];
  let tasksChanged = false;

  for (const action of actions) {
    switch (action.kind) {
      case "init_project": {
        state = createProjectControlState(
          action.project_id,
          action.goal,
          action.tasks,
          action.memory_notes ?? [],
        );
        tasksChanged = true;
        break;
      }
      case "add_tasks": {
        if (!state) break;
        state = addTasksToState(state, action.tasks);
        tasksChanged = true;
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
          tasksChanged = true;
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
        tasksChanged = true;
        break;
      }
      case "update_memory": {
        if (!state) break;
        const next = structuredClone(state);
        next.memory_notes.push(...action.notes);
        next.projection_version += 1;
        state = next;
        memoryUpdates.push(...action.notes);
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
  return { state, cancelTaskIds, replies, questions, memoryUpdates, tasksChanged };
}

export interface RunCoordinatorOptions {
  kernel?: HarnessConnection;
  policy?: CoordinatorPolicy;
  /** Resolved consumer contract binding plan (defaults to reading `AGENT_CONTRACT_BINDINGS`). */
  contractPlan?: ConsumerBindingPlan | null;
}

function extractDelegatedUserMessage(
  msg: ChannelMessage,
  existingState: ProjectControlState | null,
): { inbound: CoordinatorInboundMessage; delegation: DelegationContext } | null {
  if (msg.sender.kind !== "actor" || !msg.sender.id) return null;
  if (!msg.payload || typeof msg.payload !== "object" || Array.isArray(msg.payload)) return null;
  const payload = msg.payload as Record<string, unknown>;
  if (payload.kind !== "user_msg") return null;

  const rawDelegation =
    payload.delegation && typeof payload.delegation === "object" && !Array.isArray(payload.delegation)
      ? (payload.delegation as Record<string, unknown>)
      : null;
  const taskId =
    typeof rawDelegation?.task_id === "string" && rawDelegation.task_id.trim()
      ? rawDelegation.task_id.trim()
      : msg.correlation_id ?? `delegated-${msg.seq}`;
  const mode: "one_shot" | "reusable" =
    rawDelegation?.mode === "reusable" ? "reusable" : "one_shot";

  const content = Array.isArray(payload.content) ? payload.content : [];
  const textParts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && !Array.isArray(part)) {
      const rec = part as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
        textParts.push(rec.text.trim());
      }
    }
  }
  const text = textParts.join("\n\n").trim();
  const delegation: DelegationContext = {
    parent_actor_id: msg.sender.id,
    task_id: taskId,
    mode,
    reported: false,
  };

  // Allow structured JSON `project.start` / `project.message` inside a delegated prompt
  // for deterministic scripted orchestration alongside natural-language LlmPolicy prompts.
  if (text.startsWith("{")) {
    try {
      const candidate = JSON.parse(text) as unknown;
      const parsed = parseCoordinatorInboundMessage(candidate);
      if (parsed.kind === "project.start" || parsed.kind === "project.message") {
        return { inbound: parsed, delegation };
      }
    } catch {
      // Fall through to natural-language goal / message handling.
    }
  }

  if (!existingState) {
    return {
      inbound: {
        kind: "project.start",
        project_id: taskId,
        goal: text || "Complete delegated project goal",
        tasks: [],
      },
      delegation,
    };
  }
  return {
    inbound: {
      kind: "project.message",
      text: text || "Continue delegated project goal",
    },
    delegation,
  };
}

function buildDelegatedSubagentResult(state: ProjectControlState, taskId: string): JsonValue {
  const tasks = Object.values(state.tasks);
  const failedTasks = tasks.filter(
    (t) => t.status === "blocked" || t.status === "needs_human_reconcile",
  );
  const status = failedTasks.length === 0 && !state.pending_human_question ? "completed" : "failed";

  const changedFiles = new Set<string>();
  const verification: string[] = [];
  const openQuestions: string[] = [];

  for (const task of tasks) {
    for (const f of task.last_receipt?.modified_paths ?? []) {
      changedFiles.add(f);
    }
    for (const f of task.diff_summary?.changed_files ?? []) {
      changedFiles.add(f);
    }
    verification.push(
      `${task.id} (${task.title}): ${task.status}${task.last_receipt?.summary ? ` — ${task.last_receipt.summary}` : ""}`,
    );
    if (task.last_error) {
      openQuestions.push(`${task.id}: ${task.last_error}`);
    }
  }
  if (state.pending_human_question) {
    openQuestions.push(state.pending_human_question.question);
  }

  const lastCoordinatorTurn = [...(state.recent_turns ?? [])]
    .reverse()
    .find((t) => t.role === "coordinator");
  const doneCount = tasks.filter((t) => t.status === "done").length;
  const summary =
    lastCoordinatorTurn?.text ??
    (tasks.length > 0
      ? `Coordinator finished project ${state.project_id}: ${doneCount}/${tasks.length} task(s) done.`
      : `Coordinator processed delegated goal for ${state.project_id}.`);

  return {
    kind: "coding.subagent_result",
    task_id: taskId,
    status,
    summary,
    changed_files: [...changedFiles].sort((a, b) => a.localeCompare(b)),
    verification,
    artifacts: [COORDINATOR_PLAN_PATH, COORDINATOR_STATUS_PATH],
    open_questions: openQuestions,
  };
}

export async function runCoordinator(options: RunCoordinatorOptions = {}): Promise<void> {
  const conn = options.kernel ?? (await connectHarness());
  const fs = createVirtualFsClient(conn);
  const contractPlan =
    options.contractPlan !== undefined ? options.contractPlan : readConsumerBindingPlanFromEnv();

  try {
    const boot = await conn.bootstrap();
    const trustedContractSlots = conn.contracts?.list?.() ?? {};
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
              contract_slots: contractPlan ? Object.keys(contractPlan.slots).sort() : [],
              trusted_contract_slots: Object.keys(trustedContractSlots).sort(),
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
      const readOpt = async (p: string) => {
        try {
          return (await fs.readText(p)) ?? "";
        } catch {
          return "";
        }
      };
      const [ctxText, decText] = await Promise.all([
        readOpt(COORDINATOR_CONTEXT_PATH),
        readOpt(COORDINATOR_DECISIONS_PATH),
      ]);
      return [ctxText.trim(), decText.trim()].filter(Boolean).join("\n\n");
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
      const delegated = normalizedReceipt ? null : extractDelegatedUserMessage(msg, state);
      const parsed =
        normalizedReceipt ?? delegated?.inbound ?? parseCoordinatorInboundMessage(msg.payload);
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
            events.push({
              event_type: "coordinator.user_message",
              payload: { message: parsed.text, project_id: state.project_id },
            });
          }
        }
        const memory = await readMemory();
        const actions = await policy.decide(state, memory, parsed);
        const applied = applyPolicyActions(state, actions);
        state = applied.state;
        if (!state && delegated) {
          state = createProjectControlState(
            delegated.delegation.task_id,
            parsed.kind === "project.start" ? parsed.goal : (parsed.kind === "project.message" ? (parsed.text ?? "Delegated task") : "Delegated task"),
            [],
            [],
          );
          for (const reply of applied.replies) {
            state = appendConversationTurn(state, "coordinator", reply);
          }
        }
        if (state && delegated) {
          const withDelegation = structuredClone(state);
          withDelegation.delegation = delegated.delegation;
          state = withDelegation;
        }
        if (state && parsed.kind === "project.start") {
          state = appendConversationTurn(state, "human", parsed.goal);
          if (parsed.decision_notes && parsed.decision_notes.length > 0) {
            const withDec = structuredClone(state);
            withDec.decision_notes = [...(withDec.decision_notes ?? []), ...parsed.decision_notes];
            state = withDec;
          }
          events.push({
            event_type: "coordinator.user_message",
            payload: { message: parsed.goal, project_id: state.project_id, kind: "project.start" },
          });
        }
        if (state && parsed.kind === "project.message" && parsed.add_decision_notes && parsed.add_decision_notes.length > 0) {
          const withDec = structuredClone(state);
          withDec.decision_notes = [...(withDec.decision_notes ?? []), ...parsed.add_decision_notes];
          withDec.projection_version += 1;
          state = withDec;
          events.push({
            event_type: "coordinator.memory.updated",
            payload: {
              project_id: state.project_id,
              partition: "decisions",
              notes: parsed.add_decision_notes,
            },
          });
        }
        if (state && applied.memoryUpdates.length > 0) {
          events.push({
            event_type: "coordinator.memory.updated",
            payload: {
              project_id: state.project_id,
              partition: "context",
              notes: applied.memoryUpdates,
            },
          });
        }
        if (state && parsed.kind === "project.resolve") {
          events.push({
            event_type: "coordinator.task.resolved",
            payload: {
              project_id: state.project_id,
              task_id: parsed.task_id,
              decision: parsed.decision,
              note: parsed.note ?? null,
            },
          });
        }
        if (state && applied.tasksChanged) {
          events.push({
            event_type: "coordinator.tasks.updated",
            payload: {
              project_id: state.project_id,
              goal: state.goal,
              tasks: Object.values(state.tasks).map((t) => ({
                id: t.id,
                title: t.title,
                worker_template: t.worker_template,
                status: t.status,
                depends_on: t.depends_on,
                active_attempt: t.active_attempt,
                max_attempts: t.max_attempts,
                worktree_path: t.worktree_path ?? null,
                child_actor_id: t.child_actor_id ?? null,
                last_error: t.last_error ?? null,
              })),
            },
          });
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
            events.push(
              {
                event_type: "coordinator.worktree.diff",
                payload: {
                  project_id: state.project_id,
                  task_id: task.id,
                  worktree_path: task.worktree_path,
                  patch,
                },
              },
              {
                event_type: "coordinator.reply",
                payload: {
                  message: `Worktree diff for ${task.id} (${task.worktree_path}):\n${patch}`,
                  project_id: state.project_id,
                },
              },
            );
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
              events.push(
                {
                  event_type: "coordinator.worktree.applied",
                  payload: {
                    project_id: state.project_id,
                    task_id: task.id,
                    applied_files,
                  },
                },
                {
                  event_type: "coordinator.reply",
                  payload: {
                    message: `Applied ${applied_files.length} file(s) from ${task.id} worktree to main workspace: ${applied_files.join(", ")}`,
                    project_id: state.project_id,
                  },
                },
              );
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
            events.push(
              {
                event_type: "coordinator.worktree.cleaned",
                payload: {
                  project_id: state.project_id,
                  task_id: task.id,
                  worktree_path: task.worktree_path,
                },
              },
              {
                event_type: "coordinator.reply",
                payload: {
                  message: `Cleaned up worktree for ${task.id} (${task.worktree_path}).`,
                  project_id: state.project_id,
                },
              },
            );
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
              summary: parsed.summary,
              evidence: parsed.evidence ?? null,
              error: parsed.error ?? null,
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
        const summaryNote = verification.ok
          ? `[done:${task.id}] ${task.title}: ${task.last_receipt?.summary ?? "verified"}`
          : undefined;
        state = applyVerificationOutcome(state, verifyTaskId, {
          ok: verification.ok,
          failures: verification.failures,
          diffSummary: verification.ok ? diffSummary : undefined,
          summaryNote,
        });
        const verifyEvents: Array<{ event_type: string; payload: JsonValue }> = [
          {
            event_type: "coordinator.task.verified",
            payload: {
              project_id: state.project_id,
              task_id: verifyTaskId,
              ok: verification.ok,
              failures: verification.failures,
              evidence: verification.evidence,
              next_status: state.tasks[verifyTaskId].status,
              ...(diffSummary
                ? {
                    worktree_path: diffSummary.worktree_path,
                    changed_files: diffSummary.changed_files,
                    diff_stat: diffSummary.diff_stat,
                    diff_summary: diffSummary.diff_summary,
                  }
                : {}),
            },
          },
        ];
        if (summaryNote) {
          verifyEvents.push({
            event_type: "coordinator.memory.updated",
            payload: {
              project_id: state.project_id,
              partition: "context",
              notes: [summaryNote],
            },
          });
        }
        const verifyCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
          events: verifyEvents,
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
              ...(postApplied.memoryUpdates.length > 0
                ? [{
                    event_type: "coordinator.memory.updated",
                    payload: {
                      project_id: state?.project_id ?? null,
                      partition: "context",
                      notes: postApplied.memoryUpdates,
                    } as JsonValue,
                  }]
                : []),
              ...(postApplied.tasksChanged && state
                ? [{
                    event_type: "coordinator.tasks.updated",
                    payload: {
                      project_id: state.project_id,
                      goal: state.goal,
                      tasks: Object.values(state.tasks).map((t) => ({
                        id: t.id,
                        title: t.title,
                        worker_template: t.worker_template,
                        status: t.status,
                        depends_on: t.depends_on,
                        active_attempt: t.active_attempt,
                        max_attempts: t.max_attempts,
                        worktree_path: t.worktree_path ?? null,
                        child_actor_id: t.child_actor_id ?? null,
                        last_error: t.last_error ?? null,
                      })),
                    } as JsonValue,
                  }]
                : []),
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
          trustedContractSlots,
          contractPlan,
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

        // When invoked as a delegated subagent (e.g. from duya-coding's spawn_agent),
        // stay ACTIVE while waiting on child workers so the supervising parent does not
        // observe an intermediate PARKED state before `coding.subagent_result` is committed.
        const isDelegatedInProgress = Boolean(state.delegation && !state.delegation.reported);
        if (isDelegatedInProgress) {
          const msg = await conn.receive({ timeoutMs: 30_000 });
          if (msg) {
            pendingMessages.push(msg);
            continue;
          }
          const listed = await conn.actors.list({ limit: 256 });
          let progressed = false;
          for (const childId of wait.child_actor_ids) {
            const found = listed.find((c) => c.child_actor_id === childId);
            if (found && (found.status === "TERMINATED" || found.status === "FAILED")) {
              state = handleUnexpectedChildTermination(state, childId, found.status);
              progressed = true;
            }
          }
          if (progressed) {
            state = advanceWaveAfterWait(state);
            const readyCommit = await conn.commit({
              expectedCheckpointSeq: cpSeq,
              controlState: state as unknown as JsonValue,
            });
            cpSeq = readyCommit.cp_seq;
            await projectWorkspace(fs, state);
          }
          continue;
        }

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

      const pendingDelegation =
        state.delegation && !state.delegation.reported ? state.delegation : null;
      const delegatedResult = pendingDelegation
        ? buildDelegatedSubagentResult(state, pendingDelegation.task_id)
        : null;
      if (pendingDelegation) {
        const next = structuredClone(state);
        next.delegation = { ...pendingDelegation, reported: true };
        state = next;
      }

      const settleCommit = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        ...(pendingDelegation && delegatedResult
          ? {
              headEntryId: `subagent-result:${pendingDelegation.task_id}`,
              appendEntries: [
                {
                  entry_id: `subagent-result:${pendingDelegation.task_id}`,
                  parent_id: null,
                  kind: "coding.subagent_result",
                  data: delegatedResult,
                },
              ],
            }
          : {}),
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

      if (pendingDelegation && delegatedResult) {
        await conn.actors.send({
          target_actor_id: pendingDelegation.parent_actor_id,
          idempotency_key: `subagent-result:${pendingDelegation.task_id}`,
          correlation_id: pendingDelegation.task_id,
          payload: {
            kind: "coding.subagent_result",
            result: delegatedResult,
          },
        });
      }

      const parked = await conn.park({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        reason: pendingDelegation
          ? "delegation_completed"
          : state.phase === "waiting_human"
            ? "waiting_human"
            : "idle",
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
