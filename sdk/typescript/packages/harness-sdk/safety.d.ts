import type {
  BootstrapReply,
  ChannelMessage,
  EffectIntentRecord,
  JsonValue,
} from "@duya-ai/protocol";
import type {
  CommitInput,
  CommitResult,
  HarnessConnection,
  ParkInput,
  ParkResult,
} from "./index.js";

export interface TurnTracker {
  readonly checkpointSeq: number;
  readonly ackedSeqs: number[];
  ack(messageOrSeq: number | Pick<ChannelMessage, "seq">): void;
  commit(
    conn: Pick<HarnessConnection, "commit">,
    input?: Omit<CommitInput, "expectedCheckpointSeq">,
  ): Promise<CommitResult>;
  park(
    conn: Pick<HarnessConnection, "park">,
    input?: Omit<ParkInput, "expectedCheckpointSeq">,
  ): Promise<ParkResult>;
  resetAcks(): void;
}

export interface ReconcileBootstrapResult<T> {
  bootstrap: BootstrapReply;
  reconciledCount: number;
  results: T[];
}

export declare function isLeaseLostError(err: unknown): boolean;

export declare function createDeterministicIdempotencyKey(
  resource: string,
  action: string,
  args: JsonValue | Record<string, unknown> | undefined,
  scope?: string,
): string;

export declare function createTurnTracker(initialCheckpointSeq?: number): TurnTracker;

export declare function reconcileOnBootstrap<
  T = void,
  C extends Pick<HarnessConnection, "bootstrap"> = HarnessConnection,
>(
  conn: C,
  handler: (effect: EffectIntentRecord, conn: C) => T | Promise<T>,
): Promise<ReconcileBootstrapResult<Awaited<T>>>;
