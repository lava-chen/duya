import type {
  CompletionPredicate,
  MotorExecutionResult,
  WorldStateSnapshot,
} from "../../protocol/index.js";
import type { ExecutionTier } from "../state.js";

export interface PlanStep {
  readonly stepId: string;
  readonly tier: ExecutionTier;
  readonly instruction: string;
  readonly expectedPredicate?: CompletionPredicate;
}

export interface DesktopPlanner {
  planNextStep(goal: string, snapshot: WorldStateSnapshot): Promise<PlanStep | null>;
}

/**
 * Verifies post-action world state independently via `/ext/desktop/observe`.
 * Specifically ensures `input_emitted_unverified` is never treated as proof of success.
 */
export function verifyObservationAgainstPredicate(
  predicate: CompletionPredicate,
  motorResult: MotorExecutionResult,
  observed: WorldStateSnapshot,
): boolean {
  if (
    motorResult.outcome === "preempted_by_human" ||
    motorResult.outcome === "cancelled_by_kernel" ||
    motorResult.outcome === "stale_session_fence" ||
    motorResult.outcome === "session_required" ||
    motorResult.outcome === "scope_violation" ||
    motorResult.outcome === "escalate_sensitive_required" ||
    motorResult.outcome === "ambiguous_mutation_error"
  ) {
    return false;
  }

  switch (predicate.kind) {
    case "window_focus_changed":
      return predicate.expected_app_id
        ? observed.active_app_id === predicate.expected_app_id
        : Boolean(observed.active_app_id);
    case "ui_state_equals": {
      const node = observed.elements.find((e) => e.element_id === predicate.element_id);
      if (!node) return false;
      return node.states.includes(predicate.state) === predicate.value;
    }
    case "input_emitted_unverified":
      // Must be verified externally; input emission alone does not prove success.
      return false;
    case "pixel_region_changed":
    case "engine_status_complete":
      return motorResult.outcome === "predicate_matched" || motorResult.outcome === "engine_complete";
  }
}
