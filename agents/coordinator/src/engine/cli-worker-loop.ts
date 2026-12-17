/**
 * @deprecated Retired wave-scheduler CLI worker loop kept only for legacy tests.
 */
import {
  connectHarness,
  createTrapBarrier,
  createVirtualFsClient,
  parkForTraps,
  type HarnessConnection,
} from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import {
  actionOpName,
  effectKey,
  parseWorkerTaskAssignment,
  receiptKey,
  type TaskResultPayload,
  type WorkerTaskAssignment,
} from "../protocol.js";
import { reconcileWorkerEffects } from "../reconcile.js";

interface PendingTrapState {
  trap_id: string;
  action_index: number;
  idempotency_key: string;
  program: string;
  args: string[];
  cwd: string;
  side_effect: boolean;
}

interface CliWorkerControlState {
  assignment: WorkerTaskAssignment;
  completed_index: number;
  outputs: Record<string, JsonValue>;
  pending_trap: PendingTrapState | null;
}

function readSavedState(raw: JsonValue | null | undefined): CliWorkerControlState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!rec.assignment) return null;
  return {
    assignment: parseWorkerTaskAssignment(rec.assignment),
    completed_index: typeof rec.completed_index === "number" ? rec.completed_index : -1,
    outputs:
      rec.outputs && typeof rec.outputs === "object" && !Array.isArray(rec.outputs)
        ? (rec.outputs as Record<string, JsonValue>)
        : {},
    pending_trap:
      rec.pending_trap && typeof rec.pending_trap === "object" && !Array.isArray(rec.pending_trap)
        ? (rec.pending_trap as unknown as PendingTrapState)
        : null,
  };
}

async function sendReceiptAndExit(
  conn: HarnessConnection,
  cpSeq: number,
  assignment: WorkerTaskAssignment,
  receipt: TaskResultPayload,
): Promise<void> {
  await conn.actors.send(
    {
      target_actor_id: assignment.parent_actor_id,
      idempotency_key: receiptKey(assignment.project_id, assignment.task_id, assignment.attempt),
      correlation_id: assignment.correlation_id,
      priority: "normal",
      payload: receipt as unknown as JsonValue,
    },
    { maxAttempts: 3 },
  );
  const committed = await conn.commit({
    expectedCheckpointSeq: cpSeq,
    events: [
      {
        event_type: "coordinator.cli_worker.finished",
        payload: {
          pid: process.pid,
          project_id: assignment.project_id,
          task_id: assignment.task_id,
          attempt: assignment.attempt,
          status: receipt.status,
          summary: receipt.summary,
        },
      },
    ],
    terminal: true,
    terminalResult: receipt as unknown as JsonValue,
  });
  await conn.exit({ expectedCheckpointSeq: committed.cp_seq, reason: "completed" });
}

/**
 * Non-invasive external CLI worker (`duya-cli-worker`) for driving Claude Code,
 * Codex, OpenCode, ACP, or arbitrary local CLI tools inside an isolated Worktree.
 * High-risk `/process` commands with `policy: "ask"` trigger Kernel `AWAITING_TRAP`
 * and park cleanly until human approval.
 */
export async function runCliWorker(kernel?: HarnessConnection): Promise<void> {
  const conn = kernel ?? (await connectHarness());
  const fs = createVirtualFsClient(conn);

  try {
    const boot = await conn.bootstrap();
    let cpSeq = boot.checkpoint?.cp_seq ?? 0;
    let state = readSavedState(boot.checkpoint?.control_state);

    if (!state) {
      const msg = await conn.receive({ timeoutMs: 30_000 });
      if (!msg) throw new Error("CLI worker timed out waiting for task.assign");
      const assignment = parseWorkerTaskAssignment(msg.payload);
      state = {
        assignment,
        completed_index: -1,
        outputs: {},
        pending_trap: null,
      };
      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        ackedSeqs: [msg.seq],
        events: [
          {
            event_type: "coordinator.cli_worker.started",
            payload: {
              pid: process.pid,
              project_id: assignment.project_id,
              task_id: assignment.task_id,
              attempt: assignment.attempt,
            },
          },
        ],
      });
      cpSeq = committed.cp_seq;
    }

    const { assignment } = state;

    // Handle wake-up after AWAITING_TRAP human decision
    if (state.pending_trap) {
      const trap = state.pending_trap;
      const msg = await conn.receive({ timeoutMs: 30_000 });
      if (!msg) throw new Error("CLI worker woke without trap_resolved message");
      const payload =
        msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload)
          ? (msg.payload as Record<string, unknown>)
          : {};
      const ackCommit = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        ackedSeqs: [msg.seq],
      });
      cpSeq = ackCommit.cp_seq;

      if (payload.kind === "trap_resolved" && payload.decision === "deny") {
        await sendReceiptAndExit(conn, cpSeq, assignment, {
          kind: "task.result",
          project_id: assignment.project_id,
          task_id: assignment.task_id,
          attempt: assignment.attempt,
          status: "failed",
          summary: `Human operator denied trap ${trap.trap_id} for ${trap.program}`,
          error: `Trap ${trap.trap_id} denied`,
        });
        return;
      }

      // Approved: replay exact idempotency_key to execute once
      const reply = await conn.invoke(
        "/process",
        "run",
        { program: trap.program, args: trap.args, cwd: trap.cwd },
        { idempotencyKey: trap.idempotency_key, sideEffect: trap.side_effect },
      );
      const out =
        reply.output && typeof reply.output === "object" && !Array.isArray(reply.output)
          ? (reply.output as Record<string, unknown>)
          : {};
      const exitCode = typeof out.exit_code === "number" ? out.exit_code : -1;
      const op = actionOpName(assignment.actions[trap.action_index]!, trap.action_index);
      state.outputs[op] = reply.output;
      state.completed_index = trap.action_index;
      state.pending_trap = null;

      const postTrapCommit = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        events: [
          {
            event_type: "coordinator.cli_worker.trap_executed",
            payload: {
              trap_id: trap.trap_id,
              task_id: assignment.task_id,
              exit_code: exitCode,
            },
          },
        ],
      });
      cpSeq = postTrapCommit.cp_seq;

      if (exitCode !== 0) {
        await sendReceiptAndExit(conn, cpSeq, assignment, {
          kind: "task.result",
          project_id: assignment.project_id,
          task_id: assignment.task_id,
          attempt: assignment.attempt,
          status: "failed",
          summary: `Approved CLI command ${trap.program} exited with code ${exitCode}`,
          outputs: state.outputs,
          error: String(out.stderr ?? out.stdout ?? `exit ${exitCode}`).slice(0, 600),
        });
        return;
      }
    }

    // Reconcile any UNKNOWN effects before continuing
    const reconcileReport = await reconcileWorkerEffects(
      conn,
      fs,
      assignment,
      boot.unresolved_effects,
    );
    if (reconcileReport.conflict) {
      await sendReceiptAndExit(conn, cpSeq, assignment, {
        kind: "task.result",
        project_id: assignment.project_id,
        task_id: assignment.task_id,
        attempt: assignment.attempt,
        status: "needs_human_reconcile",
        summary: `Reconciliation conflict on ${reconcileReport.conflict.target}`,
        evidence: reconcileReport.conflict as unknown as JsonValue,
        error: `Fail-closed on ${reconcileReport.conflict.kind}`,
      });
      return;
    }

    for (let i = state.completed_index + 1; i < assignment.actions.length; i += 1) {
      const action = assignment.actions[i]!;
      const op = actionOpName(action, i);
      const idempotencyKey = effectKey(
        assignment.project_id,
        assignment.task_id,
        assignment.attempt,
        op,
      );

      if (reconcileReport.settledActionIndexes.has(i)) {
        state.outputs[op] = reconcileReport.settledOutputs[i] ?? { settled_by_reconcile: true };
        state.completed_index = i;
        continue;
      }

      if (action.kind !== "run_cli") {
        throw new Error(`duya-cli-worker only executes run_cli actions, got ${action.kind}`);
      }

      const cwd = action.cwd ?? "/workspace";
      const sideEffect = action.side_effect ?? true;
      const reply = await conn.invoke(
        "/process",
        "run",
        { program: action.program, args: action.args, cwd },
        {
          idempotencyKey,
          sideEffect,
          onTrap: "return_pending",
        },
      );

      if (reply.effect_status === "trap_pending" && reply.trap_id) {
        state.pending_trap = {
          trap_id: reply.trap_id,
          action_index: i,
          idempotency_key: idempotencyKey,
          program: action.program,
          args: action.args,
          cwd,
          side_effect: sideEffect,
        };
        const emitCommit = await conn.commit({
          expectedCheckpointSeq: cpSeq,
          controlState: state as unknown as JsonValue,
          events: [
            {
              event_type: "coordinator.cli_worker.awaiting_trap",
              payload: {
                trap_id: reply.trap_id,
                project_id: assignment.project_id,
                task_id: assignment.task_id,
                attempt: assignment.attempt,
                program: action.program,
                args: action.args,
              },
            },
          ],
        });
        cpSeq = emitCommit.cp_seq;

        const parked = await parkForTraps(
          conn,
          {
            expectedCheckpointSeq: cpSeq,
            controlState: state as unknown as JsonValue,
            reason: "awaiting_trap",
          },
          createTrapBarrier([reply.trap_id], "all"),
        );
        if (parked.status === "parked") {
          return;
        }
        cpSeq = parked.result.cp_seq;
        continue;
      }

      const out =
        reply.output && typeof reply.output === "object" && !Array.isArray(reply.output)
          ? (reply.output as Record<string, unknown>)
          : {};
      const exitCode = typeof out.exit_code === "number" ? out.exit_code : -1;
      state.outputs[op] = reply.output;
      state.completed_index = i;

      if (exitCode !== 0) {
        await sendReceiptAndExit(conn, cpSeq, assignment, {
          kind: "task.result",
          project_id: assignment.project_id,
          task_id: assignment.task_id,
          attempt: assignment.attempt,
          status: "failed",
          summary: `CLI command ${action.program} exited with code ${exitCode}`,
          outputs: state.outputs,
          error: String(out.stderr ?? out.stdout ?? `exit ${exitCode}`).slice(0, 600),
        });
        return;
      }
    }

    await sendReceiptAndExit(conn, cpSeq, assignment, {
      kind: "task.result",
      project_id: assignment.project_id,
      task_id: assignment.task_id,
      attempt: assignment.attempt,
      status: "completed",
      summary: `Executed ${assignment.actions.length} CLI action(s) in isolated worktree`,
      outputs: state.outputs,
    });
  } finally {
    if (!kernel) {
      await conn.close();
    }
  }
}
