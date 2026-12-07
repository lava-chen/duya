import { z } from "zod";

export const NOTEBOOK_PROTOCOL_ID = "duya.notebook/v1" as const;

export const EditCategorySchema = z.enum([
  "typo",
  "punctuation",
  "latex",
  "inline_code",
  "markdown",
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
  title: z.string().min(1),
  note: z.string().min(1),
  patch: GardenerPatchSchema.optional(),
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
  doc_id: z.string().min(1),
  rev: z.number().int().nonnegative(),
  content: z.string(),
});

export const EditorEventSchema = z.discriminatedUnion("type", [
  EditorBlockSettledEventSchema,
  EditorDocIdleEventSchema,
  EditorPatchRevertedEventSchema,
  DocSaveEventSchema,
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
