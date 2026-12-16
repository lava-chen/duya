/**
 * @deprecated Retired wave-scheduler worker loop kept only for legacy tests.
 */
import {
  connectHarness,
  createVirtualFsClient,
  type HarnessConnection,
} from "@duya-ai/harness-sdk";
import type { JsonValue } from "@duya-ai/protocol";
import {
  actionOpName,
  effectKey,
  parseWorkerTaskAssignment,
  receiptKey,
  sha256Hex,
  type TaskResultPayload,
  type WorkerControlState,
  type WorkerTaskAssignment,
} from "../protocol.js";
import { reconcileWorkerEffects } from "../reconcile.js";

function extractSavedAssignment(raw: JsonValue | null | undefined): WorkerTaskAssignment | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.assignment) return null;
  return parseWorkerTaskAssignment(obj.assignment);
}

async function sendReceiptAndExit(
  kernel: HarnessConnection,
  cpSeq: number,
  assignment: WorkerTaskAssignment,
  receipt: TaskResultPayload,
): Promise<void> {
  await kernel.actors.send(
    {
      target_actor_id: assignment.parent_actor_id,
      idempotency_key: receiptKey(assignment.project_id, assignment.task_id, assignment.attempt),
      correlation_id: assignment.correlation_id,
      priority: "normal",
      payload: receipt as unknown as JsonValue,
    },
    { maxAttempts: 3 },
  );
  const committed = await kernel.commit({
    expectedCheckpointSeq: cpSeq,
    events: [
      {
        event_type: "coordinator.worker.finished",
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
  await kernel.exit({
    expectedCheckpointSeq: committed.cp_seq,
    reason: "completed",
  });
}

export async function runCoordinatorWorker(kernel?: HarnessConnection): Promise<void> {
  const conn = kernel ?? (await connectHarness());
  const fs = createVirtualFsClient(conn);

  try {
    const boot = await conn.bootstrap();
    let cpSeq = boot.checkpoint?.cp_seq ?? 0;
    let assignment = extractSavedAssignment(boot.checkpoint?.control_state);
    const isRestart = assignment !== null;

    if (!assignment) {
      const msg = await conn.receive({ timeoutMs: 30_000 });
      if (!msg) {
        throw new Error("Worker timed out waiting for initial task.assign message");
      }
      assignment = parseWorkerTaskAssignment(msg.payload);
      const state: WorkerControlState = { assignment };
      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        controlState: state as unknown as JsonValue,
        ackedSeqs: [msg.seq],
        events: [
          {
            event_type: "coordinator.worker.started",
            payload: {
              pid: process.pid,
              project_id: assignment.project_id,
              task_id: assignment.task_id,
              attempt: assignment.attempt,
              restarted: false,
            },
          },
        ],
      });
      cpSeq = committed.cp_seq;
    } else {
      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        events: [
          {
            event_type: "coordinator.worker.started",
            payload: {
              pid: process.pid,
              project_id: assignment.project_id,
              task_id: assignment.task_id,
              attempt: assignment.attempt,
              restarted: true,
              unresolved_effects: boot.unresolved_effects.filter((e) => e.status === "UNKNOWN").length,
            },
          },
        ],
      });
      cpSeq = committed.cp_seq;
    }

    // Mandatory startup reconciliation for any UNKNOWN effects before executing actions.
    const reconcileReport = await reconcileWorkerEffects(
      conn,
      fs,
      assignment,
      boot.unresolved_effects,
    );

    if (reconcileReport.reconciledEffects.length > 0) {
      const committed = await conn.commit({
        expectedCheckpointSeq: cpSeq,
        events: [
          {
            event_type: "coordinator.worker.reconciled",
            payload: {
              pid: process.pid,
              project_id: assignment.project_id,
              task_id: assignment.task_id,
              attempt: assignment.attempt,
              restarted: isRestart,
              reconciled: reconcileReport.reconciledEffects,
              conflict: reconcileReport.conflict as unknown as JsonValue,
            },
          },
        ],
      });
      cpSeq = committed.cp_seq;
    }

    if (reconcileReport.conflict) {
      const receipt: TaskResultPayload = {
        kind: "task.result",
        project_id: assignment.project_id,
        task_id: assignment.task_id,
        attempt: assignment.attempt,
        status: "needs_human_reconcile",
        summary: `Reconciliation conflict (${reconcileReport.conflict.kind}) on ${reconcileReport.conflict.target}`,
        evidence: reconcileReport.conflict as unknown as JsonValue,
        error: `Fail-closed on ${reconcileReport.conflict.kind}: ${reconcileReport.conflict.target}`,
      };
      await sendReceiptAndExit(conn, cpSeq, assignment, receipt);
      return;
    }

    const outputs: Record<string, JsonValue> = {};
    const modifiedPaths: string[] = [];

    for (let i = 0; i < assignment.actions.length; i += 1) {
      const action = assignment.actions[i];
      const op = actionOpName(action, i);
      const idempotencyKey = effectKey(
        assignment.project_id,
        assignment.task_id,
        assignment.attempt,
        op,
      );

      if (reconcileReport.settledActionIndexes.has(i)) {
        outputs[op] = reconcileReport.settledOutputs[i] ?? { settled_by_reconcile: true };
        if (action.kind === "write_file") {
          modifiedPaths.push(action.path);
        }
        continue;
      }

      if (action.kind === "write_file") {
        const targetSha = sha256Hex(action.content);
        if (action.fail_if_exists_mismatch || action.expected_base_sha256 !== undefined) {
          const stat = await fs.stat(action.path, false);
          if (stat.exists) {
            const actualContent = (await fs.readText(action.path)) ?? "";
            const actualSha = sha256Hex(actualContent);
            const matchesTarget = actualSha === targetSha;
            const matchesExpectedBase =
              action.expected_base_sha256 !== undefined &&
              actualSha === action.expected_base_sha256;
            if (!matchesTarget && !matchesExpectedBase) {
              const evidence: JsonValue = {
                kind: "hash_conflict",
                path: action.path,
                expected_base_sha256: action.expected_base_sha256 ?? null,
                expected_sha256: targetSha,
                actual_sha256: actualSha,
              };
              const receipt: TaskResultPayload = {
                kind: "task.result",
                project_id: assignment.project_id,
                task_id: assignment.task_id,
                attempt: assignment.attempt,
                status: "needs_human_reconcile",
                summary: `Target file ${action.path} was modified externally (hash conflict)`,
                evidence,
                error: `Fail-closed hash conflict on ${action.path}`,
              };
              await sendReceiptAndExit(conn, cpSeq, assignment, receipt);
              return;
            }
          }
        }

        const writeResult = await fs.write(action.path, action.content, {
          idempotencyKey,
          createParents: action.create_parents ?? true,
        });
        modifiedPaths.push(action.path);
        outputs[op] = {
          path: action.path,
          bytes_written: writeResult.bytesWritten,
          etag: writeResult.etag,
          sha256: targetSha,
        };
      } else if (action.kind === "invoke_provider") {
        const invokeResult = await conn.invoke(
          action.resource,
          action.action,
          action.args,
          {
            idempotencyKey,
            sideEffect: action.side_effect,
          },
        );
        outputs[op] = invokeResult.output;
      }
    }

    const receipt: TaskResultPayload = {
      kind: "task.result",
      project_id: assignment.project_id,
      task_id: assignment.task_id,
      attempt: assignment.attempt,
      status: "completed",
      summary: `Completed ${assignment.actions.length} action(s) for task ${assignment.task_id}`,
      outputs,
      modified_paths: modifiedPaths,
      evidence:
        reconcileReport.reconciledEffects.length > 0
          ? { reconciled_effects: reconcileReport.reconciledEffects }
          : undefined,
    };
    await sendReceiptAndExit(conn, cpSeq, assignment, receipt);
  } finally {
    if (!kernel) {
      await conn.close();
    }
  }
}
