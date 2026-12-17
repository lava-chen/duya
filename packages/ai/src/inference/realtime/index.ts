import type { RealtimeOpenOptions, RealtimeSession } from "./protocol.js";
import type { InferenceOptions, ProviderStateRef, UsageCheckpoint } from "../governance.js";
import { defineCapability } from "../capability.js";

export interface RealtimeInferenceSession extends RealtimeSession {
  readonly state?: ProviderStateRef;
  /** Non-terminal interruption is optional and must not implicitly close a session. */
  interrupt?(): Promise<void>;
  /** Best observed usage after disconnection; missing provider usage is not reconstructed. */
  usage(): UsageCheckpoint | undefined;
}

export interface RealtimeService<ProviderOptions = never> {
  open(request: Omit<RealtimeOpenOptions, "modelId" | "signal">,
       options?: InferenceOptions<ProviderOptions>): Promise<RealtimeInferenceSession>;
}

export const Realtime = defineCapability<RealtimeService>("duya.realtime@1");
