import type {
  RegionRect,
  SessionScope,
} from "../protocol/index.js";

export type ExecutionTier =
  | "observe"
  | "semantic"
  | "motor"
  | "sensitive"
  | "delegate_coding";

export interface GoalEnvelope {
  readonly goalId: string;
  readonly goalVersion: number;
  readonly summary: string;
  readonly createdAtMs: number;
}

export interface MicroTaskSpec {
  readonly taskId: string;
  readonly tier: ExecutionTier;
  readonly instruction: string;
  readonly targetAppId?: string;
  readonly targetRegion?: RegionRect;
  readonly maxSteps: number;
}

export interface ControlSessionState {
  readonly sessionId: string;
  readonly controlGen: number;
  readonly expiresAtMs: number;
  readonly scope: SessionScope;
}

/** Compact JSON-serializable state persisted in Kernel `control_state` (< 4 KiB). */
export interface LiveControlState {
  readonly goalVersion: number;
  readonly activeGoalId: string | null;
  readonly activeSessionId: string | null;
  readonly lastFrameSeq: number;
  readonly lastObservedAtMs: number;
}

export function createInitialControlState(): LiveControlState {
  return {
    goalVersion: 0,
    activeGoalId: null,
    activeSessionId: null,
    lastFrameSeq: 0,
    lastObservedAtMs: 0,
  };
}
