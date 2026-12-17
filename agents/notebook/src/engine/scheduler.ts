import { createHash } from "node:crypto";
import { buildFastReviewInput } from "./neural-reflex.js";
import type { NeuralAuditEvent, NeuralAuditResult } from "../protocol.js";

export const PROMPT_VERSION = "notebook-review-v4";
export class NotebookScheduler {
  private readonly pending = new Map<string, { controller: AbortController; id: string }>();
  private readonly audited = new Set<string>();

  constructor(private readonly review: (event: NeuralAuditEvent, signal: AbortSignal) => Promise<Omit<NeuralAuditResult, "request_id">>) {}

  async submit(event: NeuralAuditEvent, signal: AbortSignal): Promise<NeuralAuditResult | undefined> {
    const key = `${event.doc_id}:${event.tier}`;
    const slot = { controller: new AbortController(), id: event.request_id };
    this.pending.get(key)?.controller.abort();
    if (this.pending.size >= 16 && !this.pending.has(key)) return { request_id: event.request_id, suggestions: [], unavailable: true };
    this.pending.set(key, slot);
    const combined = AbortSignal.any([signal, slot.controller.signal]);
    const fast = event.tier === "fast" ? buildFastReviewInput(event) : undefined;
    const content = event.tier === "fast" ? fast?.text ?? event.snapshot : event.snapshot;
    const explicitMode = event.mode && event.mode !== "ambient" ? event.mode : undefined;
    const hash = createHash("sha256").update(JSON.stringify([
      PROMPT_VERSION, key, event.tier === "fast" ? event.line : null, explicitMode ?? "ambient",
      event.selection ?? null, content, fast?.protectedTerms ?? event.protected_terms, event.preferred_review_kinds,
    ])).digest("hex");
    try {
      if (combined.aborted) return;
      if (!explicitMode && this.audited.has(hash)) return { request_id: event.request_id, suggestions: [] };
      const result = await this.review(event, combined);
      if (combined.aborted || this.pending.get(key) !== slot) return;
      if (!result.unavailable && !explicitMode) {
        this.audited.add(hash);
        if (this.audited.size > 512) this.audited.delete(this.audited.values().next().value!);
      }
      return { request_id: event.request_id, ...result };
    } catch {
      if (!combined.aborted) return { request_id: event.request_id, suggestions: [], unavailable: true };
    } finally {
      if (this.pending.get(key) === slot) this.pending.delete(key);
    }
  }

  cancel(id: string): void {
    for (const slot of this.pending.values()) if (slot.id === id) slot.controller.abort();
  }
}
