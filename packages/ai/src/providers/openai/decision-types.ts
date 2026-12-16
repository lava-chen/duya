import type { DecisionRequest } from "../../inference/decision/protocol.js";

export interface OpenAIDecisionRequest extends DecisionRequest {
  readonly model: "gpt-6-luna";
}
