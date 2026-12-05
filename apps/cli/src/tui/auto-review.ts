export interface TuiAutoReviewResult {
  id: string;
  repository: string;
  baseHead: string;
  diff: string;
  summary: string;
  digest: string;
}

// Bound by the local CLI host, never registered as an Agent command or tool.
export interface TuiAutoReview {
  list(): Promise<Array<{ id: string; repository: string | null; base_head: string | null }>>;
  inspect(id: string): Promise<TuiAutoReviewResult>;
  patch(id: string): Promise<string>;
  discard(id: string): Promise<void>;
  prepare(actorId: string, id: string, digest: string): Promise<string>;
  respond(trapId: string, decision: "approve" | "deny", id: string, digest: string): Promise<void>;
}

export function safeReviewText(text: string): string {
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
