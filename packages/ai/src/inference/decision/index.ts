import type { DecisionRequest as DecisionInput, DecisionResult as DecisionOutput } from "./protocol.js";
import type { InferenceOptions, ProviderStateRef, UsageCheckpoint } from "../governance.js";
import { defineCapability } from "../capability.js";

/** Bounded finite-choice inference, not a general structured-generation or policy authority API. */
export type DecisionRequest = DecisionInput;
export type DecisionResult = DecisionOutput & { readonly state?: ProviderStateRef; readonly usage?: UsageCheckpoint };

export interface DecisionService<ProviderOptions = never> {
  decide(request: DecisionRequest, options?: InferenceOptions<ProviderOptions>): Promise<DecisionResult>;
}

export const Decision = defineCapability<DecisionService>("duya.decision@1");

export * from "./batch.js";
