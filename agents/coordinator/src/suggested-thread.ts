// Project-local proposals, not assignments. Never persist an undisclosed prompt,
// tool arguments, credentials, additional grants or a conversation origin.
export type SuggestedThread = { id: string; title: string; prompt: string };
export const suggestionLimits = { pending: 4, title: 100, prompt: 800 } as const;

export function parseSuggestedThread(value: unknown): SuggestedThread | null {
  if (!value || typeof value !== "object") return null;
  const { id, title, prompt } = value as Partial<SuggestedThread>;
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/u.test(id)
    || typeof title !== "string" || !title.trim() || title.length > suggestionLimits.title
    || typeof prompt !== "string" || !prompt.trim() || prompt.length > suggestionLimits.prompt) return null;
  return { id, title, prompt };
}
