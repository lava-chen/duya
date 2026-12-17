import type { DecisionService } from "../../inference/decision/index.js";

/** Independent contract witness, not a provider registration in product code. */
export const independentDecision: DecisionService = {
  async decide(request) {
    const choices = request.question.choices.map(item => item.value);
    if (!choices.includes(request.input)) return { type: "unknown", reason: "refused" };
    return { type: "choice", choice: request.input, confidence: 1,
      probabilities: choices.map(value => ({ value, probability: Number(value === request.input) })) };
  },
};
