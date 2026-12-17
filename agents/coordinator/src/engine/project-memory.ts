import { createHash } from "node:crypto";
import { z } from "zod";
import { applyMemoryChange, emptyProjectMemory, memoryCategories, memoryIdPattern, memoryNotePath, projectMemoryIndex, projectMemoryLimits,
  projectMemoryPath, validMemoryContent, validMemoryTitle, type MemoryChange } from "../project-memory.js";
import type { Project } from "./project-store.js";

const id = z.string().regex(memoryIdPattern);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const fields = {
  category: z.enum(memoryCategories).default("decisions"),
  title: z.string().trim().min(1).max(projectMemoryLimits.title).refine(validMemoryTitle),
  content: z.string().trim().min(1).max(projectMemoryLimits.content).refine(validMemoryContent),
};
export const memoryProposalDraft = z.strictObject(fields);
export const memoryPath = z.string().regex(/^memory\/(?:MEMORY|[a-f0-9]{32})\.md$/u);
const memoryCommand = z.discriminatedUnion("kind", [
  z.strictObject({kind: z.literal("project.memory.update"), id: id.optional(), revision, ...fields}),
  z.strictObject({kind: z.literal("project.memory.delete"), id, revision}),
  z.strictObject({kind: z.literal("project.memory.decide"), id, revision, action: z.enum(["accept", "dismiss"])}),
]);
export const isMemoryCommand = (kind: unknown) =>
  kind === "project.memory.update" || kind === "project.memory.delete" || kind === "project.memory.decide";

const memory = (project: Project) => project.memory ?? emptyProjectMemory;
const key = (project: Project, source: string) =>
  createHash("sha256").update(JSON.stringify([project.projectId, source])).digest("hex").slice(0, 32);
function persist(project: Project, change: MemoryChange) {
  const current = memory(project);
  const next = applyMemoryChange(current, change);
  if (next === current) throw new Error("Project memory change rejected. Refresh the project and check its note limit.");
  project.memory = next;
  return change;
}

export function updateProjectMemory(project: Project, raw: unknown, sourceMessageSeq: number) {
  const outcome = memoryCommand.safeParse(raw);
  if (!outcome.success) throw new Error("Invalid project memory request.");
  const cmd = outcome.data;
  const current = memory(project);
  if (cmd.revision !== current.revision) throw new Error("Project memory changed. Refresh before editing.");
  const revision = current.revision + 1;
  if (cmd.kind === "project.memory.update") {
    if (cmd.id && !current.notes.some(n => n.id === cmd.id)) throw new Error("Project memory note not found.");
    return persist(project, { revision, action: "save", note: {
      id: cmd.id ?? key(project, `user:${sourceMessageSeq}`), revision, title: cmd.title, content: cmd.content, category: cmd.category, origin: "user", sourceMessageSeq,
    } });
  }
  if (cmd.kind === "project.memory.delete") return persist(project, { revision, action: "delete", id: cmd.id });
  if (cmd.action === "dismiss") return persist(project, { revision, action: "dismiss", id: cmd.id });
  const proposal = current.proposals.find(p => p.id === cmd.id);
  if (!proposal) throw new Error("Project memory proposal not found.");
  return persist(project, { revision, action: "save", acceptedProposal: cmd.id, note: { ...proposal, revision, origin: "coordinator" } });
}

export function proposeProjectMemory(project: Project, callKey: string, draft: z.output<typeof memoryProposalDraft>) {
  const current = memory(project);
  const sourceMessageSeq = project.sourceMessageSeq;
  if (!sourceMessageSeq) throw new Error("Suggest memory only in response to a human project message.");
  if (current.proposals.some(p => p.title === draft.title && p.content === draft.content)
    || current.notes.some(n => n.title === draft.title && n.content === draft.content)) return null;
  const id = key(project, `proposal:${callKey}`);
  return persist(project, { revision: current.revision + 1, action: "propose", proposal: { ...draft, id, sourceMessageSeq } });
}

export function readProjectMemory(project: Project, path: string) {
  const state = memory(project);
  if (path === projectMemoryPath) return { path, content: projectMemoryIndex(state) };
  const note = state.notes.find(n => memoryNotePath(n.id) === path);
  return note ? { path, ...note } : null;
}
