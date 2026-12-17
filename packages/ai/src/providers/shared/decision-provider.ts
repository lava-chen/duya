import type { DecisionRequest, DecisionResult } from "../../inference/decision/protocol.js";
import type { DecisionBatchRequest, DecisionBatchResult, DecisionFeatures } from "../../inference/decision/batch.js";
import type { DecisionHttpOptions } from "./decision-http.js";

/** Provider metadata is trusted composition, not supplied in a model invocation. */
export interface DecisionProviderDefinition {
  readonly endpoint: string;
  readonly single?: {
    supportsModel(modelId: string): boolean;
    decide(modelId: string, request: DecisionRequest, options: DecisionHttpOptions): Promise<DecisionResult>;
  };
  readonly batch?: {
    features(modelId: string): DecisionFeatures | undefined;
    decide(modelId: string, request: DecisionBatchRequest, options: DecisionHttpOptions): Promise<DecisionBatchResult>;
  };
}
