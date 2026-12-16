import type { ModelCompleteRequest, ModelCompleteResponse, ModelStreamDelta } from "../../core/schema.js";
import type { InferenceOptions, ProviderStateRef, UsageCheckpoint } from "../governance.js";
import { defineCapability } from "../capability.js";

export type GenerationRequest = Omit<ModelCompleteRequest, "providerOptions">;
export type GenerationResult = ModelCompleteResponse & { readonly state?: ProviderStateRef };
export type GenerationEvent =
  | { readonly type: "delta"; readonly delta: ModelStreamDelta }
  | { readonly type: "result"; readonly result: GenerationResult }
  | { readonly type: "cancelled"; readonly usage?: UsageCheckpoint };
export type GenerationOutcome = Extract<GenerationEvent, { type: "result" | "cancelled" }>;

export interface GenerationService<ProviderOptions = never> {
  generate(request: GenerationRequest, options?: InferenceOptions<ProviderOptions>): Promise<GenerationOutcome>;
  /** A single request. Breaking iteration cancels it; no duplicate request to aggregate a result. */
  stream(request: GenerationRequest, options?: InferenceOptions<ProviderOptions>): AsyncIterable<GenerationEvent>;
}

export const Generation = defineCapability<GenerationService>("duya.generation@1");
