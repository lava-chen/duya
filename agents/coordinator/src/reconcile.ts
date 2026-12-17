/**
 * @deprecated Retired wave-scheduler reconciliation module kept only for legacy tests.
 */
import {
  queryUnresolvedEffects,
  recoverEffect,
  type HarnessConnection,
  type VirtualFsClient,
} from "@duya-ai/harness-sdk";
import type { EffectIntentRecord, JsonValue } from "@duya-ai/protocol";
import {
  COORDINATOR_CONTEXT_PATH,
  COORDINATOR_DECISIONS_PATH,
  COORDINATOR_PLAN_PATH,
  COORDINATOR_STATUS_PATH,
  actionOpName,
  effectKey,
  sha256Hex,
  type CoordinatorProjectionFile,
  type ProjectControlState,
  type WorkerTaskAssignment,
} from "./protocol.js";
import { buildProjectionTargets } from "./projection.js";

export interface ReconcileConflict {
  idempotency_key: string;
  kind: "hash_conflict" | "digest_conflict" | "unmatched_unknown_effect";
  target: string;
  expected?: string;
  actual?: string;
  detail?: JsonValue;
}

export interface WorkerReconcileReport {
  settledActionIndexes: Set<number>;
  settledOutputs: Record<number, JsonValue>;
  reconciledEffects: Array<{
    idempotency_key: string;
    resolution: "confirmed_settled" | "confirmed_not_executed" | "abandoned";
    evidence: JsonValue;
  }>;
  conflict: ReconcileConflict | null;
}

const PROJECTION_PATH_BY_FILE: Record<CoordinatorProjectionFile, string> = {
  "plan.md": COORDINATOR_PLAN_PATH,
  "status.md": COORDINATOR_STATUS_PATH,
  "context.md": COORDINATOR_CONTEXT_PATH,
  "decisions.md": COORDINATOR_DECISIONS_PATH,
};

function parseProjectionFileFromKey(key: string): CoordinatorProjectionFile | null {
  const parts = key.split(":");
  if ((parts.length !== 4 && parts.length !== 5) || parts[0] !== "proj") return null;
  const file = parts[2];
  if (file === "plan.md" || file === "status.md" || file === "context.md" || file === "decisions.md") {
    return file;
  }
  return null;
}

/**
 * Reconciles UNKNOWN effects owned by the Coordinator itself (e.g., workspace
 * markdown projections interrupted by SIGKILL) so restart never stalls.
 */
export async function reconcileCoordinatorEffects(
  kernel: Pick<HarnessConnection, "bootstrap" | "resolveEffect">,
  fs: Pick<VirtualFsClient, "stat" | "readText">,
  state: ProjectControlState | null,
  preloaded?: EffectIntentRecord[],
): Promise<Array<{ idempotency_key: string; resolution: string }>> {
  const unresolved = (preloaded ?? (await queryUnresolvedEffects(kernel))).filter(
    (e) => e.status === "UNKNOWN",
  );
  const resolved: Array<{ idempotency_key: string; resolution: string }> = [];

  const expectedByFile = new Map<string, string>();
  if (state) {
    for (const target of buildProjectionTargets(state)) {
      expectedByFile.set(target.file, sha256Hex(target.content));
    }
  }

  for (const eff of unresolved) {
    const projFile = parseProjectionFileFromKey(eff.idempotency_key);
    if (eff.resource === "/fs" && eff.action === "write" && projFile) {
      const path = PROJECTION_PATH_BY_FILE[projFile];
      const stat = await fs.stat(path, false);
      if (!stat.exists) {
        await recoverEffect(kernel, {
          idempotencyKey: eff.idempotency_key,
          resolution: "confirmed_not_executed",
          evidence: { path, exists: false, scope: "coordinator_projection" },
        });
        resolved.push({ idempotency_key: eff.idempotency_key, resolution: "confirmed_not_executed" });
        continue;
      }
      const actualText = await fs.readText(path);
      const actualSha = actualText !== null ? sha256Hex(actualText) : null;
      const expectedSha = expectedByFile.get(projFile) ?? null;
      if (actualSha !== null && expectedSha !== null && actualSha === expectedSha) {
        await recoverEffect(kernel, {
          idempotencyKey: eff.idempotency_key,
          resolution: "confirmed_settled",
          evidence: { path, sha256: actualSha, scope: "coordinator_projection" },
        });
        resolved.push({ idempotency_key: eff.idempotency_key, resolution: "confirmed_settled" });
      } else {
        // Derived markdown views are safe to re-project from committed checkpoint state.
        await recoverEffect(kernel, {
          idempotencyKey: eff.idempotency_key,
          resolution: "confirmed_not_executed",
          evidence: {
            path,
            actual_sha256: actualSha,
            expected_sha256: expectedSha,
            reason: "derived_projection_safe_rewrite",
          },
        });
        resolved.push({ idempotency_key: eff.idempotency_key, resolution: "confirmed_not_executed" });
      }
      continue;
    }

    await recoverEffect(kernel, {
      idempotencyKey: eff.idempotency_key,
      resolution: "abandoned",
      evidence: {
        reason: "unknown_coordinator_effect_abandoned",
        resource: eff.resource,
        action: eff.action,
      },
    });
    resolved.push({ idempotency_key: eff.idempotency_key, resolution: "abandoned" });
  }

  return resolved;
}

function extractRecordPresence(output: JsonValue): { found: boolean; digest?: string } {
  if (typeof output === "object" && output !== null && !Array.isArray(output)) {
    const rec = output as Record<string, unknown>;
    const found = rec.found === true || rec.exists === true;
    const digest = typeof rec.digest === "string"
      ? rec.digest
      : typeof rec.sha256 === "string"
        ? rec.sha256
        : undefined;
    return { found, digest };
  }
  return { found: false };
}

/**
 * Reconciles UNKNOWN effects owned by a Worker after a crash.
 * Inspects external state read-only and fails closed on any hash/digest mismatch.
 */
export async function reconcileWorkerEffects(
  kernel: Pick<HarnessConnection, "bootstrap" | "resolveEffect" | "invoke">,
  fs: Pick<VirtualFsClient, "stat" | "readText">,
  assignment: WorkerTaskAssignment,
  preloaded?: EffectIntentRecord[],
): Promise<WorkerReconcileReport> {
  const unresolved = (preloaded ?? (await queryUnresolvedEffects(kernel))).filter(
    (e) => e.status === "UNKNOWN",
  );
  const settledActionIndexes = new Set<number>();
  const settledOutputs: Record<number, JsonValue> = {};
  const reconciledEffects: WorkerReconcileReport["reconciledEffects"] = [];

  const actionByKey = new Map<string, { index: number; action: WorkerTaskAssignment["actions"][number] }>();
  assignment.actions.forEach((action, index) => {
    const key = effectKey(
      assignment.project_id,
      assignment.task_id,
      assignment.attempt,
      actionOpName(action, index),
    );
    actionByKey.set(key, { index, action });
  });

  for (const eff of unresolved) {
    const matched = actionByKey.get(eff.idempotency_key);
    if (!matched) {
      const evidence: JsonValue = {
        kind: "unmatched_unknown_effect",
        idempotency_key: eff.idempotency_key,
        resource: eff.resource,
        action: eff.action,
      };
      await recoverEffect(kernel, {
        idempotencyKey: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      reconciledEffects.push({
        idempotency_key: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      return {
        settledActionIndexes,
        settledOutputs,
        reconciledEffects,
        conflict: {
          idempotency_key: eff.idempotency_key,
          kind: "unmatched_unknown_effect",
          target: `${eff.resource}:${eff.action}`,
          detail: evidence,
        },
      };
    }

    const { index, action } = matched;
    if (action.kind === "write_file") {
      const expectedSha = sha256Hex(action.content);
      const stat = await fs.stat(action.path, false);
      if (!stat.exists) {
        const evidence: JsonValue = { path: action.path, exists: false };
        await recoverEffect(kernel, {
          idempotencyKey: eff.idempotency_key,
          resolution: "confirmed_not_executed",
          evidence,
        });
        reconciledEffects.push({
          idempotency_key: eff.idempotency_key,
          resolution: "confirmed_not_executed",
          evidence,
        });
        continue;
      }
      const actualContent = await fs.readText(action.path);
      const actualSha = sha256Hex(actualContent ?? "");
      if (actualSha === expectedSha) {
        const evidence: JsonValue = {
          path: action.path,
          sha256: actualSha,
          verified: "bytes_match_expected",
        };
        await recoverEffect(kernel, {
          idempotencyKey: eff.idempotency_key,
          resolution: "confirmed_settled",
          evidence,
          result: { path: action.path, sha256: actualSha },
        });
        settledActionIndexes.add(index);
        settledOutputs[index] = { path: action.path, sha256: actualSha };
        reconciledEffects.push({
          idempotency_key: eff.idempotency_key,
          resolution: "confirmed_settled",
          evidence,
        });
        continue;
      }

      // Fail-closed: file exists with unexpected bytes — never overwrite.
      const evidence: JsonValue = {
        kind: "hash_conflict",
        path: action.path,
        expected_sha256: expectedSha,
        actual_sha256: actualSha,
      };
      await recoverEffect(kernel, {
        idempotencyKey: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      reconciledEffects.push({
        idempotency_key: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      return {
        settledActionIndexes,
        settledOutputs,
        reconciledEffects,
        conflict: {
          idempotency_key: eff.idempotency_key,
          kind: "hash_conflict",
          target: action.path,
          expected: expectedSha,
          actual: actualSha,
          detail: evidence,
        },
      };
    }

    if (action.kind === "run_cli") {
      const evidence: JsonValue = {
        kind: "unmatched_unknown_effect",
        reason: "cli_process_side_effect_requires_human_reconcile",
        program: action.program,
        args: action.args,
      };
      await recoverEffect(kernel, {
        idempotencyKey: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      reconciledEffects.push({
        idempotency_key: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      return {
        settledActionIndexes,
        settledOutputs,
        reconciledEffects,
        conflict: {
          idempotency_key: eff.idempotency_key,
          kind: "unmatched_unknown_effect",
          target: `cli:${action.program}`,
          detail: evidence,
        },
      };
    }

    // invoke_provider reconciliation via read-only inspection endpoint
    if (!action.reconcile) {
      const evidence: JsonValue = {
        kind: "unmatched_unknown_effect",
        reason: "provider_action_missing_reconcile_probe",
        resource: action.resource,
        action: action.action,
      };
      await recoverEffect(kernel, {
        idempotencyKey: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      reconciledEffects.push({
        idempotency_key: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      return {
        settledActionIndexes,
        settledOutputs,
        reconciledEffects,
        conflict: {
          idempotency_key: eff.idempotency_key,
          kind: "unmatched_unknown_effect",
          target: `${action.resource}:${action.action}`,
          detail: evidence,
        },
      };
    }

    const probe = await kernel.invoke(
      action.reconcile.resource,
      action.reconcile.action,
      action.reconcile.args,
      {
        idempotencyKey: `reconcile:${eff.idempotency_key}`,
        sideEffect: false,
      },
    );
    const presence = extractRecordPresence(probe.output);
    if (!presence.found) {
      const evidence: JsonValue = {
        resource: action.reconcile.resource,
        action: action.reconcile.action,
        found: false,
      };
      await recoverEffect(kernel, {
        idempotencyKey: eff.idempotency_key,
        resolution: "confirmed_not_executed",
        evidence,
      });
      reconciledEffects.push({
        idempotency_key: eff.idempotency_key,
        resolution: "confirmed_not_executed",
        evidence,
      });
      continue;
    }

    if (
      action.reconcile.expected_digest !== undefined &&
      presence.digest !== undefined &&
      presence.digest !== action.reconcile.expected_digest
    ) {
      const evidence: JsonValue = {
        kind: "digest_conflict",
        resource: action.reconcile.resource,
        expected_digest: action.reconcile.expected_digest,
        actual_digest: presence.digest,
      };
      await recoverEffect(kernel, {
        idempotencyKey: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      reconciledEffects.push({
        idempotency_key: eff.idempotency_key,
        resolution: "abandoned",
        evidence,
      });
      return {
        settledActionIndexes,
        settledOutputs,
        reconciledEffects,
        conflict: {
          idempotency_key: eff.idempotency_key,
          kind: "digest_conflict",
          target: `${action.resource}:${action.action}`,
          expected: action.reconcile.expected_digest,
          actual: presence.digest,
          detail: evidence,
        },
      };
    }

    const evidence: JsonValue = {
      resource: action.reconcile.resource,
      action: action.reconcile.action,
      found: true,
      digest: presence.digest ?? null,
    };
    await recoverEffect(kernel, {
      idempotencyKey: eff.idempotency_key,
      resolution: "confirmed_settled",
      evidence,
      result: probe.output,
    });
    settledActionIndexes.add(index);
    settledOutputs[index] = probe.output;
    reconciledEffects.push({
      idempotency_key: eff.idempotency_key,
      resolution: "confirmed_settled",
      evidence,
    });
  }

  return {
    settledActionIndexes,
    settledOutputs,
    reconciledEffects,
    conflict: null,
  };
}
