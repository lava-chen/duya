import type { OpenAIDecisionRequest as DecisionRequest } from "./decision-types.js";
import { DecisionError, type DecisionProbability, type DecisionResult } from "../../inference/decision/protocol.js";

const ENDPOINT = "https://api.openai.com/v1/decisions";
const MODEL = "gpt-6-luna";
const TIMEOUT_MS = 10_000;
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_REQUEST_BYTES = 48 * 1024;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_CHOICES = 16;
const encoder = new TextEncoder();

export interface OpenAIDecisionOptions {
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
}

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
  if (!record(request) || request.model !== MODEL || !boundedText(request.input, MAX_INPUT_BYTES)) {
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
    model: MODEL,
    input: request.input,
    questions: [{ type: "choice", name: question.name, instructions: question.instructions, choices }],
  });
  if (encoder.encode(body).byteLength > MAX_REQUEST_BYTES) throw new DecisionError("invalid_request");
  return { body, name: question.name, allowed };
}

function invalidResponse(): DecisionResult {
  return { type: "unknown", reason: "invalid_response" };
}

function probability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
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
  return { type: "choice", choice: answer.choice, confidence: answer.confidence, probabilities };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) return undefined;
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    return undefined;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let data = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return undefined;
      data += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(data + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
    throw error;
  } finally {
    // Do not wait for the remote stream to acknowledge cancellation.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Calls only the first-party Decisions endpoint. The host owns credentials and policy. */
export async function decideOpenAI(request: DecisionRequest, options: OpenAIDecisionOptions): Promise<DecisionResult> {
  const { body, name, allowed } = requestBody(request);
  if (typeof options?.apiKey !== "string" || options.apiKey.length > 4096 || !/^[!-~]+$/u.test(options.apiKey)) {
    throw new DecisionError("invalid_credentials");
  }
  if (options.signal?.aborted) throw new DecisionError("cancelled");
  const deadline = AbortSignal.timeout(TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const response = await (options.fetch ?? globalThis.fetch)(ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body,
      signal,
    });
    signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new DecisionError("upstream");
    }
    const decoded = await readBoundedJson(response);
    signal.throwIfAborted();
    return parseDecision(decoded, name, allowed);
  } catch (error) {
    if (options.signal?.aborted) throw new DecisionError("cancelled");
    if (deadline.aborted) throw new DecisionError("timeout");
    if (error instanceof DecisionError && error.code === "upstream") throw new DecisionError("upstream");
    // Never chain arbitrary fetch errors or expose remote error bodies.
    throw new DecisionError("transport");
  }
}
