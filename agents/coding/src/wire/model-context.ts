/** Audit entries consumed by the engine and Actor diagnostics. */
export const CONTEXT_CONTENT = "coding.context_content";
export const CONTEXT_VERSION = "coding.context_version";
export const MODEL_REQUEST = "coding.model_request";
export const MODEL_RESPONSE = "coding.model_response";

export const CODING_MODEL_CONTEXT_ENTRY_KINDS = [
  CONTEXT_CONTENT, CONTEXT_VERSION, MODEL_REQUEST, MODEL_RESPONSE,
] as const;

const codingModelContextKinds: ReadonlySet<string> = new Set(CODING_MODEL_CONTEXT_ENTRY_KINDS);

export function isCodingModelContextEntryKind(kind: string): boolean {
  return codingModelContextKinds.has(kind);
}
