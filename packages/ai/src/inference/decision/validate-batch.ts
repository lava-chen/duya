import type { DecisionBatchRequest, DecisionFeatures, DecisionJson, DecisionQuestion, DecisionState } from "./batch.js";
import { DecisionError } from "./protocol.js";

const utf8 = new TextEncoder();
export function decisionRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function fields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}
function text(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length <= maxBytes && !!value.trim() && utf8.encode(value).length <= maxBytes;
}
function id(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/u.test(value);
}
function invalid(): never { throw new DecisionError("invalid_request"); }

function stateFor(value: unknown, features: DecisionFeatures): DecisionState {
  if (!decisionRecord(value)) invalid();
  if (value.kind === "text" && features.stateKinds.includes("text") && fields(value, ["kind", "text"])
      && text(value.text, 16 * 1024)) return { kind: "text", text: value.text };
  if (value.kind !== "json" || !features.stateKinds.includes("json") || !fields(value, ["kind", "value"])) invalid();
  let remaining = 16 * 1024;
  function copyJson(input: unknown, depth: number): DecisionJson {
    if (--remaining < 0 || depth > 12) invalid();
    if (input === null || typeof input === "boolean") return input;
    if (typeof input === "number" && Number.isFinite(input)) return input;
    if (typeof input === "string" && input.length <= remaining) {
      remaining -= utf8.encode(input).length;
      if (remaining < 0) invalid();
      return input;
    }
    if (Array.isArray(input) && input.length <= 256) return Array.from(input, item => copyJson(item, depth + 1));
    if (!decisionRecord(input) || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) invalid();
    const entries = Object.entries(input);
    if (entries.length > 256) invalid();
    return Object.fromEntries(entries.map(([key, item]) => {
      if (key.length > 256 || (remaining -= utf8.encode(key).length) < 0) invalid();
      return [key, copyJson(item, depth + 1)];
    }));
  }
  const json = copyJson(value.value, 0);
  if (json === null || typeof json !== "object") invalid();
  return { kind: "json", value: json };
}

/** Validate the shared contract and route-specific limits, and detach from mutable caller input. */
export function prepareDecisionBatch(input: unknown, features: DecisionFeatures): DecisionBatchRequest {
  if (!decisionRecord(input) || !fields(input, ["state", "questions"]) || !Array.isArray(input.questions)
    || input.questions.length < 1 || input.questions.length > features.maxQuestions) invalid();
  const state = stateFor(input.state, features);
  const seen = new Set<string>();
  const questions = Array.from(input.questions, (raw: unknown): DecisionQuestion => {
    if (!decisionRecord(raw) || !id(raw.id) || seen.has(raw.id) || !text(raw.instructions, 2048)) invalid();
    seen.add(raw.id);
    const base = { id: raw.id, instructions: raw.instructions };
    if (raw.kind === "predicate" && features.questionKinds.includes("predicate") &&
        fields(raw, ["id", "kind", "instructions"])) return { ...base, kind: "predicate" };
    if (raw.kind === "choice" && features.questionKinds.includes("choice") &&
        fields(raw, ["id", "kind", "instructions", "choices"]) && Array.isArray(raw.choices) &&
        raw.choices.length >= 2 && raw.choices.length <= features.maxChoices) {
      const keys = new Set<string>();
      const choices = Array.from(raw.choices, (choice: unknown) => {
        if (!decisionRecord(choice) || !fields(choice, ["value", "description"]) || !id(choice.value)
            || keys.has(choice.value) || (choice.description !== undefined && !text(choice.description, 512))) invalid();
        keys.add(choice.value);
        return choice.description === undefined ? { value: choice.value } : { value: choice.value, description: choice.description };
      });
      return { ...base, kind: "choice", choices };
    }
    if (raw.kind === "score" && features.questionKinds.includes("score") &&
        fields(raw, ["id", "kind", "instructions", "levels"]) && Array.isArray(raw.levels) &&
        raw.levels.length >= 2 && raw.levels.length <= features.maxScoreLevels) {
      const levels = Array.from(raw.levels, (level: unknown) => {
        if (!text(level, 256)) invalid();
        return level;
      });
      if (new Set(levels).size !== levels.length) invalid();
      return { ...base, kind: "score", levels };
    }
    return invalid();
  });
  const prepared = { state, questions };
  if (utf8.encode(JSON.stringify(prepared)).length > 48 * 1024) invalid();
  return prepared;
}
