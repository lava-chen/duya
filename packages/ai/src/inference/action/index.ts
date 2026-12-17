import type { InferenceOptions, ProviderStateRef, UsageCheckpoint } from "../governance.js";
import { defineCapability } from "../capability.js";

export interface ActionObservation {
  readonly frameId: number;
  readonly capturedAtMs: number;
  readonly image?: Uint8Array;
  readonly state?: readonly number[];
}

export type ActionStep = readonly number[];

export interface ActionPrediction<Step = ActionStep> {
  readonly episodeId: string;
  readonly readFrameId: number;
  readonly firstFrameId: number;
  readonly steps: readonly Step[];
  readonly state?: ProviderStateRef;
}

export interface ActionSession<Observation = ActionObservation, Step = ActionStep> {
  submitObservation(observation: Observation, options?: { readonly signal?: AbortSignal }): Promise<void>;
  /** Single consumer. Old episodes and superseded frames must never yield new predictions. */
  results(): AsyncIterable<ActionPrediction<Step>>;
  /** Starts a new episode and invalidates pending predictions; not guaranteed to stop upstream compute. */
  reset(): Promise<void>;
  close(): Promise<void>;
  usage(): UsageCheckpoint | undefined;
}

export interface ActionService<Observation = ActionObservation, Step = ActionStep, ProviderOptions = never> {
  /** Prediction only. The interface has no screen capture or input execution authority. */
  open(request: { readonly instructions: string }, options?: InferenceOptions<ProviderOptions>):
    Promise<ActionSession<Observation, Step>>;
}

export const Action = defineCapability<ActionService>("duya.action@1");
