import type { PlatformCapabilities } from "../../protocol/index.js";
import type { SafetyClassification } from "../safety.js";
import type { ExecutionTier } from "../state.js";

export interface RouteIntentInput {
  readonly safety: SafetyClassification;
  readonly capabilities: PlatformCapabilities;
  readonly hasVerifiedElement: boolean;
  readonly requiresCodeEdit?: boolean;
}

/**
 * Routes an intent to the appropriate execution tier using observed platform
 * capabilities and deterministic safety classification.
 */
export function routeIntentToTier(input: RouteIntentInput): ExecutionTier {
  if (input.requiresCodeEdit) {
    return "delegate_coding";
  }
  if (input.safety.level === "forbidden" || input.safety.level === "confirm") {
    return "sensitive";
  }
  if (input.hasVerifiedElement && input.capabilities.can_read_ui_tree) {
    return "semantic";
  }
  if (input.capabilities.can_capture_screen) {
    return "motor";
  }
  return "observe";
}
