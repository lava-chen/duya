/**
 * Standard Artifacts Trait (`@duya/harness/traits/artifacts`).
 *
 * Strictly browser-safe: imports only `../protocol.js`.
 */

import type { CommonEntryEnvelope } from "../protocol.js";

export const ARTIFACTS_TRAIT_ID = "duya.artifacts/v1" as const;

export type ArtifactKind = "file" | "diff" | "report" | "document" | "other";

export interface ArtifactEntry extends CommonEntryEnvelope {
  kind: "artifacts.item";
  artifactId: string;
  artifactKind: ArtifactKind;
  path?: string;
  title?: string;
  mimeType?: string;
  diff?: string;
  summary?: string;
}

export function isArtifactEntry(data: unknown): data is ArtifactEntry {
  if (!data || typeof data !== "object") return false;
  const rec = data as Record<string, unknown>;
  return rec.kind === "artifacts.item" && typeof rec.artifactId === "string";
}
