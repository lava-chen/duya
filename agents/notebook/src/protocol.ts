import { z } from "zod";

export const NOTEBOOK_PROTOCOL_ID = "duya.notebook/v1" as const;

export const EditCategorySchema = z.enum([
  "typo",
  "punctuation",
  "latex",
  "inline_code",
  "markdown",
  "expression",
]);
export type EditCategory = z.infer<typeof EditCategorySchema>;

export const PatchTierSchema = z.enum(["L1_SILENT", "L2_MARGIN"]);
export type PatchTier = z.infer<typeof PatchTierSchema>;

export const GardenerEditSchema = z.object({
  from_offset: z.number().int().nonnegative(),
  to_offset: z.number().int().nonnegative(),
  expected_text: z.string(),
  replacement: z.string(),
  category: EditCategorySchema,
});
export type GardenerEdit = z.infer<typeof GardenerEditSchema>;

export const GardenerPatchSchema = z.object({
  patch_id: z.string().min(1),
  doc_id: z.string().min(1),
  base_rev: z.number().int().nonnegative(),
  block_id: z.string().min(1),
  tier: PatchTierSchema,
  edits: z.array(GardenerEditSchema).min(1),
  note: z.string().optional(),
});
export type GardenerPatch = z.infer<typeof GardenerPatchSchema>;

export const MarginSuggestionSchema = z.object({
  suggestion_id: z.string().min(1),
  doc_id: z.string().min(1),
  base_rev: z.number().int().nonnegative(),
  block_id: z.string().min(1),
  line_number: z.number().int().positive(),
  line_end: z.number().int().positive().optional(),
  title: z.string().min(1),
  note: z.string().min(1),
  patch: GardenerPatchSchema.optional(),
  anchor: z.string().optional(),
  draft: z.string().optional(),
  category: z.string().optional(),
  score: z.number().min(0).max(1).optional(),
  feedback_key: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type MarginSuggestion = z.infer<typeof MarginSuggestionSchema>;

export const EditorBlockSettledEventSchema = z.object({
  type: z.literal("editor.block_settled"),
  doc_id: z.string().min(1),
  rev: z.number().int().nonnegative(),
  block_id: z.string().min(1),
  prev_blocks: z.array(z.string()),
  target_text: z.string(),
});

export const EditorDocIdleEventSchema = z.object({
  type: z.literal("editor.doc_idle"),
  doc_id: z.string().min(1),
  rev: z.number().int().nonnegative(),
  full_text: z.string(),
});

export const EditorPatchRevertedEventSchema = z.object({
  type: z.literal("editor.patch_reverted"),
  doc_id: z.string().min(1),
  patch_id: z.string().min(1),
  block_id: z.string().min(1),
  original_text: z.string(),
  ai_text: z.string(),
});

export const DocSaveEventSchema = z.object({
  type: z.literal("doc.save"),
  guard: z.object({ id: z.string().uuid(), etag: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable() }).optional(),
  doc_id: z.string().min(1),
  rev: z.number().int().nonnegative(),
  content: z.string(),
});

export const VaultPathSchema = z.string().min(4).max(4096).refine(path => /\.md$/i.test(path) &&
  !/[\\\u0000-\u001f]/.test(path) && path.split("/").every(part => part.length > 0 && !part.startsWith(".")));
const VaultFileEventSchema = z.object({
  type: z.literal("vault.file"), id: z.string().uuid(), action: z.enum(["rename", "trash"]),
  path: VaultPathSchema, target: VaultPathSchema.optional(),
});

export const NotebookModelProfileIdSchema = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/).refine(id => id !== "." && id !== "..");

export const AuditModeSchema = z.enum(["ambient", "polish", "tighten", "clarify", "proofread"]);
export type AuditMode = z.infer<typeof AuditModeSchema>;

export const NeuralAuditEventSchema = z.object({
  type: z.literal("editor.audit"),
  request_id: z.string().uuid(),
  tier: z.enum(["fast", "slow"]),
  mode: AuditModeSchema.optional(),
  model_profile: NotebookModelProfileIdSchema.optional(),
  doc_id: z.string().min(1).max(256),
  rev: z.number().int().nonnegative(),
  title: z.string().max(240),
  snapshot: z.string().max(120_000),
  changed_text: z.string().max(120_000).optional(),
  removed_text: z.string().max(120_000).optional(),
  change_from: z.number().int().nonnegative().optional(),
  selection: z.object({
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
  }).refine(s => s.to > s.from).optional(),
  line: z.number().int().positive(),
  line_end: z.number().int().positive().optional(),
  protected_terms: z.array(z.string().max(160)).max(120),
  preferred_review_kinds: z.array(z.enum(["clarity", "consistency", "structure"])).max(3).optional(),
});
export type NeuralAuditEvent = z.infer<typeof NeuralAuditEventSchema>;

export const NeuralAuditResultSchema = z.object({
  request_id: z.string().uuid(),
  suggestions: z.array(MarginSuggestionSchema).max(20),
  patch: GardenerPatchSchema.optional(),
  unavailable: z.boolean().optional(),
});
export type NeuralAuditResult = z.infer<typeof NeuralAuditResultSchema>;

export const SelectionEditEventSchema = z.object({
  type: z.literal("editor.selection_edit"),
  request_id: z.string().uuid(),
  model_profile: NotebookModelProfileIdSchema.optional(),
  doc_id: z.string().min(1).max(256),
  rev: z.number().int().nonnegative(),
  title: z.string().max(240),
  selected_text: z.string().min(1).max(16_000),
  instruction: z.string().min(1).max(1_000),
  context_before: z.string().max(1_500).optional(),
  context_after: z.string().max(1_500).optional(),
  protected_terms: z.array(z.string().max(160)).max(120),
});
export type SelectionEditEvent = z.infer<typeof SelectionEditEventSchema>;

export const SelectionEditResultSchema = z.object({
  request_id: z.string().uuid(),
  replacement: z.string().max(24_000).optional(),
  summary: z.string().max(240).optional(),
  unavailable: z.boolean().optional(),
  error: z.string().max(240).optional(),
});
export type SelectionEditResult = z.infer<typeof SelectionEditResultSchema>;

export const EditorEventSchema = z.discriminatedUnion("type", [
  NeuralAuditEventSchema,
  z.object({ type: z.literal("editor.cancel_audit"), request_id: z.string().uuid() }),
  SelectionEditEventSchema,
  z.object({ type: z.literal("editor.cancel_selection_edit"), request_id: z.string().uuid() }),
  EditorBlockSettledEventSchema,
  EditorDocIdleEventSchema,
  EditorPatchRevertedEventSchema,
  DocSaveEventSchema,
  VaultFileEventSchema,
]);
export type EditorEvent = z.infer<typeof EditorEventSchema>;

export const RevertedPairSchema = z.object({
  original_text: z.string(),
  ai_text: z.string(),
  count: z.number().int().positive(),
  last_seen_at: z.string(),
});
export type RevertedPair = z.infer<typeof RevertedPairSchema>;

export const WritingMemorySchema = z.object({
  protected_terms: z.array(z.string()),
  reverted_pairs: z.array(RevertedPairSchema),
});
export type WritingMemory = z.infer<typeof WritingMemorySchema>;

export const NotebookNoteSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  path: z.string().min(1),
  content: z.string(),
  rev: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type NotebookNote = z.infer<typeof NotebookNoteSchema>;

export function parseEditorEvent(input: unknown): EditorEvent | null {
  const parsed = EditorEventSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}
