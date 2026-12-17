import { postDecisionJson, type DecisionHttpOptions } from "../shared/decision-http.js";
import { hasUnitMass, isProbability as probability } from "../../inference/decision/probability.js";
import type { OpenAIDecisionRequest as DecisionRequest } from "./decision-types.js";
import { DecisionError, type DecisionProbability, type DecisionResult } from "../../inference/decision/protocol.js";

export const OPENAI_DECISION_ENDPOINT = "https://api.openai.com/v1/decisions";
export const OPENAI_DECISION_MODEL = "gpt-6-luna";
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_REQUEST_BYTES = 48 * 1024;
const MAX_CHOICES = 16;
const encoder = new TextEncoder();

export type OpenAIDecisionOptions = DecisionHttpOptions;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === "string"
    && value.length <= maxBytes
    && encoder.encode(value).byteLength <= maxBytes
    && value.trim().length > 0;
}

function identifier(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength && /^[a-zA-Z0-9_-]+$/u.test(value);
}

function requestBody(request: DecisionRequest): { body: string; name: string; allowed: Set<string> } {
  if (!record(request) || request.model !== OPENAI_DECISION_MODEL || !boundedText(request.input, MAX_INPUT_BYTES)) {
    throw new DecisionError("invalid_request");
  }
  const question = request.question;
  if (!record(question) || !identifier(question.name, 64) || !boundedText(question.instructions, 2048)
      || !Array.isArray(question.choices) || question.choices.length < 2 || question.choices.length > MAX_CHOICES) {
    throw new DecisionError("invalid_request");
  }
  const allowed = new Set<string>();
  const choices = [];
  for (const choice of question.choices) {
    if (!record(choice) || !identifier(choice.value, 64) || allowed.has(choice.value)
        || (choice.description !== undefined && !boundedText(choice.description, 512))) {
      throw new DecisionError("invalid_request");
    }
    allowed.add(choice.value);
    choices.push(choice.description === undefined
      ? { value: choice.value }
      : { value: choice.value, description: choice.description });
  }
  // Construct the provider shape explicitly; no arbitrary schema, URL, tools or headers.
  const body = JSON.stringify({
    model: OPENAI_DECISION_MODEL,
    input: request.input,
    questions: [{ type: "choice", name: question.name, instructions: question.instructions, choices }],
  });
  if (encoder.encode(body).byteLength > MAX_REQUEST_BYTES) throw new DecisionError("invalid_request");
  return { body, name: question.name, allowed };
}

function invalidResponse(): DecisionResult {
  return { type: "unknown", reason: "invalid_response" };
}

function parseDecision(payload: unknown, name: string, allowed: Set<string>): DecisionResult {
  if (!record(payload) || !Array.isArray(payload.answers) || payload.answers.length !== 1) return invalidResponse();
  const answer: unknown = payload.answers[0];
  if (!record(answer)) return invalidResponse();
  if (answer.type === "refusal" && (answer.name === name || answer.name === null)) {
    return { type: "unknown", reason: "refused" };
  }
  if (answer.name !== name || answer.type !== "choice" || typeof answer.choice !== "string"
      || !allowed.has(answer.choice) || !probability(answer.confidence)
      || !Array.isArray(answer.probabilities) || answer.probabilities.length !== allowed.size) return invalidResponse();
  const seen = new Set<string>();
  const probabilities: DecisionProbability[] = [];
  for (const item of answer.probabilities) {
    if (!record(item) || typeof item.value !== "string" || !allowed.has(item.value) || seen.has(item.value)
        || !probability(item.probability)) return invalidResponse();
    seen.add(item.value);
    probabilities.push({ value: item.value, probability: item.probability });
  }
  if (!hasUnitMass(probabilities.map(item => item.probability))) return invalidResponse();
  return { type: "choice", choice: answer.choice, confidence: answer.confidence, probabilities };
}

/** Calls only the first-party Decisions endpoint. The host owns credentials and policy. */
export async function decideOpenAI(request: DecisionRequest, options: OpenAIDecisionOptions): Promise<DecisionResult> {
  const { body, name, allowed } = requestBody(request);
  return parseDecision(await postDecisionJson(OPENAI_DECISION_ENDPOINT, body, options), name, allowed);
}
