import { createHash } from "node:crypto";
import { z } from "zod";
import { suggestionLimits, type SuggestedThread } from "../suggested-thread.js";
import type { Project } from "./project-store.js";

export const suggestionDraft = z.strictObject({
  title: z.string().trim().min(1).max(suggestionLimits.title),
  prompt: z.string().trim().min(1).max(suggestionLimits.prompt),
});

export const suggestionDecision = z.strictObject({
  kind: z.literal("project.suggestion.decide"),
  id: z.string().regex(/^[a-f0-9]{32}$/u),
  action: z.enum(["start", "dismiss"]),
});

export function proposeThread(project: Project, key: string, draft: z.output<typeof suggestionDraft>): SuggestedThread {
  const pending = project.suggestedThreads ??= [];
  const duplicate = pending.find(item => item.prompt === draft.prompt);
  if (duplicate) return duplicate;
  if (pending.length >= suggestionLimits.pending) throw new Error("Too many pending suggestions. Wait for user decisions.");
  // Include both the project and the exact draft; a stale click can't start a revised proposal.
  const id = createHash("sha256").update(JSON.stringify([project.projectId, key, draft.title, draft.prompt])).digest("hex").slice(0, 32);
  const item = { id, ...draft };
  pending.push(item);
  return item;
}
