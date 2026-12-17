import type { DecisionBatchRequest, DecisionBatchResult, DecisionFeatures } from "../../inference/decision/batch.js";
import { DecisionError } from "../../inference/decision/protocol.js";
import type { DecisionHttpOptions } from "../shared/decision-http.js";
import { decideOpenAI, OPENAI_DECISION_MODEL } from "./decision.js";

const features: DecisionFeatures = Object.freeze({
  stateKinds: Object.freeze(["text"] as const),
  questionKinds: Object.freeze(["choice"] as const),
  maxQuestions: 1, maxChoices: 16, maxScoreLevels: 0,
});

export function openAIDecisionBatchFeatures(model: string): DecisionFeatures | undefined {
  return model === OPENAI_DECISION_MODEL ? features : undefined;
}

/** v2 view of the verified v1 shape: never split a batch or fabricate other question kinds. */
export async function decideOpenAIBatch(model: string, request: DecisionBatchRequest, options: DecisionHttpOptions):
  Promise<DecisionBatchResult> {
  const item = request?.questions?.[0];
  if (model !== OPENAI_DECISION_MODEL || !request || Object.hasOwn(request, "model")
    || request.state?.kind !== "text" || !Array.isArray(request.questions) || request.questions.length !== 1
    || item?.kind !== "choice") throw new DecisionError("invalid_request");
  const result = await decideOpenAI({ model, input: request.state.text, question: {
    name: item.id, instructions: item.instructions, choices: item.choices,
  } }, options);
  const answer = result.type === "unknown" ? { kind: "unknown" as const, reason: result.reason } :
    { kind: "choice" as const, value: result.choice, confidence: result.confidence, probabilities: result.probabilities };
  return { answers: [{ id: item.id, answer }] };
}
