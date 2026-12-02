import type { EffectIntentRecord } from "@duya/protocol";
import type {
  DraftEntryInput,
  ExecutionStrategy,
  RuntimeHandle,
} from "../extensions/types.js";
import type { CommonControlState, CommonSystemNoteEntry } from "../protocol.js";

/**
 * Reconciles unresolved side-effect intents (`EFFECT_UNKNOWN`) reported at bootstrap.
 * Delegates to `strategy.onUnresolvedEffects` when provided; otherwise conservatively
 * marks each intent `NOT_EXECUTED` and logs a `common.system_note` audit entry.
 */
export async function reconcileUnresolvedEffects<TControl extends CommonControlState>(
  effects: EffectIntentRecord[],
  rt: RuntimeHandle<TControl>,
  strategy: ExecutionStrategy<TControl>,
): Promise<void> {
  if (effects.length === 0) return;

  if (strategy.onUnresolvedEffects) {
    await strategy.onUnresolvedEffects(effects, rt);
    return;
  }

  const notes: DraftEntryInput[] = [];
  for (const eff of effects) {
    await rt.kernel.resolveEffect({
      idempotencyKey: eff.idempotency_key,
      resolution: "NOT_EXECUTED",
      evidence: { reason: "harness_restart_reconcile" },
    });
    notes.push({
      kind: "common.system_note",
      data: {
        kind: "common.system_note",
        reason: "unknown_effect",
        detail: {
          idempotencyKey: eff.idempotency_key,
          resource: eff.resource,
          action: eff.action,
        },
      } satisfies CommonSystemNoteEntry,
    });
  }

  if (notes.length > 0) {
    await rt.commitTurn({ appendEntries: notes });
  }
}
