import { defineCapability } from "../capability.js";
import type { InferenceOptions, UsageCheckpoint } from "../governance.js";
import type { DecisionChoice, DecisionProbability } from "./protocol.js";

export type DecisionJson = null | boolean | number | string | readonly DecisionJson[]
  | { readonly [key: string]: DecisionJson };
export type DecisionState =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "json"; readonly value: DecisionJson };

type QuestionBase = { readonly id: string; readonly instructions: string };
export type DecisionQuestion = QuestionBase & (
  | { readonly kind: "choice"; readonly choices: readonly DecisionChoice[] }
  | { readonly kind: "predicate" }
  | { readonly kind: "score"; readonly levels: readonly string[] }
);

export interface DecisionBatchRequest {
  readonly state: DecisionState;
  readonly questions: readonly DecisionQuestion[];
}

export type DecisionAnswer =
  | { readonly kind: "choice"; readonly value: string; readonly confidence?: number;
      readonly probabilities: readonly DecisionProbability[] }
  | { readonly kind: "predicate"; readonly probabilityTrue: number }
  | { readonly kind: "score"; readonly value: number; readonly confidence?: number;
      readonly probabilities: readonly DecisionProbability[] }
  | { readonly kind: "unknown"; readonly reason: "refused" | "invalid_response" | "missing" | "truncated" };

export interface DecisionBatchResult {
  /** One answer per requested ID; results are observations, never permissions. */
  readonly answers: readonly { readonly id: string; readonly answer: DecisionAnswer }[];
  readonly usage?: UsageCheckpoint;
}

export interface DecisionFeatures {
  readonly stateKinds: readonly DecisionState["kind"][];
  readonly questionKinds: readonly DecisionQuestion["kind"][];
  readonly maxQuestions: number;
  readonly maxChoices: number;
  readonly maxScoreLevels: number;
}

export interface DecisionBatchService {
  readonly features: DecisionFeatures;
  decideBatch(request: DecisionBatchRequest, options?: InferenceOptions): Promise<DecisionBatchResult>;
}

export const DecisionBatch = defineCapability<DecisionBatchService>("duya.decision@2");
