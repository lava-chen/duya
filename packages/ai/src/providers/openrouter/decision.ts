import { decisionRecord as record } from "../../inference/decision/validate-batch.js";
import type {
  DecisionAnswer, DecisionBatchRequest, DecisionBatchResult, DecisionFeatures, DecisionQuestion,
} from "../../inference/decision/batch.js";
import { hasUnitMass, isProbability } from "../../inference/decision/probability.js";
import { DecisionError, type DecisionProbability } from "../../inference/decision/protocol.js";
import type { UsageCheckpoint, UsageMeasurement } from "../../inference/governance.js";
import { postDecisionJson, type DecisionHttpOptions } from "../shared/decision-http.js";

export const OPENROUTER_DECISION_ENDPOINT = "https://openrouter.ai/api/v1/decisions";
const utf8 = new TextEncoder();

// Conservative Duya limits, not advertised vendor maxima. Add models based on reviewed
// interface metadata, not because their generation discovery entry exists.
const limits: DecisionFeatures = Object.freeze({
  stateKinds: Object.freeze(["text", "json"] as const),
  questionKinds: Object.freeze(["choice", "predicate", "score"] as const),
  maxQuestions: 16, maxChoices: 16, maxScoreLevels: 10,
});
export const openRouterDecisionModels = Object.freeze([
  { modelId: "typesafe/jev-1.14", displayName: "Jev 1.14" },
  { modelId: "liquid/d1.2", displayName: "Liquid D1.2" },
] as const);
const catalog = new Map<string, DecisionFeatures>(openRouterDecisionModels.map(({ modelId }) => [modelId, limits]));
export function openRouterDecisionFeatures(modelId: string): DecisionFeatures | undefined {
  return catalog.get(modelId);
}

function invalid(): never { throw new DecisionError("invalid_request"); }
function buildBody(model: string, request: DecisionBatchRequest): string {
  const state = request.state.kind === "text" ? request.state.text : request.state.value;
  const questions = Object.fromEntries(request.questions.map(question => {
    const instructions = question.instructions;
    switch (question.kind) {
      case "predicate": return [question.id, { type: "noul", instructions }];
      case "choice": return [question.id, { type: "choice", instructions,
        criteria: Object.fromEntries(question.choices.map(choice => [choice.value, choice.description ?? null])) }];
      case "score": return [question.id, { type: "score", instructions, criteria: question.levels }];
    }
  }));
  const body = JSON.stringify({ model, state, questions });
  if (utf8.encode(body).length > 48 * 1024) invalid();
  return body;
}

function probabilities(raw: unknown, keys: readonly string[]): DecisionProbability[] | undefined {
  if (!record(raw) || Object.keys(raw).length !== keys.length) return;
  const values: DecisionProbability[] = [];
  for (const key of keys) {
    const p = Object.hasOwn(raw, key) ? raw[key] : undefined;
    if (!isProbability(p)) return;
    values.push({ value: key, probability: p });
  }
  if (hasUnitMass(values.map(value => value.probability))) return values;
}

function unknown(reason: Extract<DecisionAnswer, { kind: "unknown" }>["reason"]): DecisionAnswer {
  return { kind: "unknown", reason };
}
function parseAnswer(question: DecisionQuestion, wire: unknown): DecisionAnswer {
  if (!record(wire)) return unknown("invalid_response");
  if (wire.type === "refusal") return unknown("refused");
  if (question.kind === "predicate") return wire.type === "noul" && isProbability(wire.noul)
    ? { kind: "predicate", probabilityTrue: wire.noul } : unknown("invalid_response");
  const confidence = wire.confidence;
  if (confidence !== undefined && !isProbability(confidence)) return unknown("invalid_response");
  const optional = confidence === undefined ? {} : { confidence };
  if (question.kind === "choice" && wire.type === "choice") {
    const keys = question.choices.map(choice => choice.value);
    const mass = probabilities(wire.probabilities, keys);
    if (mass && typeof wire.choice === "string" && keys.includes(wire.choice))
      return { kind: "choice", value: wire.choice, probabilities: mass, ...optional };
  }
  if (question.kind === "score" && wire.type === "score"
      && typeof wire.score === "number" && Number.isFinite(wire.score)
      && wire.score >= 0 && wire.score <= question.levels.length - 1) {
    const legend = wire.legend;
    const keys = question.levels.map((_, index) => String(index));
    const mass = probabilities(wire.probabilities, keys);
    if (mass && record(legend) && Object.keys(legend).length === keys.length
      && keys.every((key, index) => Object.hasOwn(legend, key) && legend[key] === question.levels[index])) {
      return { kind: "score", value: wire.score, probabilities: mass.map((entry, index) =>
        ({ value: question.levels[index]!, probability: entry.probability })), ...optional };
    }
  }
  return unknown("invalid_response");
}

function usage(wire: Record<string, unknown>): UsageCheckpoint | undefined {
  if (!idLike(wire.id) || !record(wire.usage)) return;
  const measurements: UsageMeasurement[] = [];
  for (const [field, dimension] of [["input_tokens", "reported.input"], ["output_tokens", "reported.output"]] as const) {
    const value = wire.usage[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      measurements.push({ unit: "tokens", dimension, value, source: "provider" });
  }
  if (measurements.length) return { operationId: wire.id, sequence: 1, measurements,
    status: measurements.length === 2 ? "complete" : "partial" };
}
function idLike(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(value);
}

export async function decideOpenRouter(model: string, request: DecisionBatchRequest, options: DecisionHttpOptions):
  Promise<DecisionBatchResult> {
  const features = openRouterDecisionFeatures(model);
  if (!features) invalid();
  const body = buildBody(model, request);
  const submitted = request.questions;
  const wire = await postDecisionJson(OPENROUTER_DECISION_ENDPOINT, body, options, 64 * 1024);
  if (!record(wire) || wire.model !== model || !record(wire.answers)) {
    return { answers: submitted.map(({ id }) => ({ id, answer: unknown("invalid_response") })) };
  }
  const accounting = usage(wire);
  const answers = wire.answers;
  return { answers: submitted.map(question => ({
    id: question.id,
    answer: wire.truncated === true ? unknown("truncated")
      : Object.hasOwn(answers, question.id) ? parseAnswer(question, answers[question.id]) : unknown("missing"),
  })), ...(accounting ? { usage: accounting } : {}) };
}
