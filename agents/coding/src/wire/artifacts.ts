/**
 * Standard Artifacts Trait.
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

/** Scoped reference to an explicit deliver_file receipt, never a browser URL. */
export function artifactReference(path: string): string {
  return "artifact://file/" + path.split("/").map(part =>
    encodeURIComponent(part).replace(/[!'()*]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase())).join("/");
}

export function parseArtifactReference(href: string): string | null {
  if (!href.startsWith("artifact://file/") || href.length > 13_000) return null;
  try {
    const segments = href.slice("artifact://file/".length).split("/").map(decodeURIComponent);
    if (segments.some(part => !part || [".", "..", ".git", ".duya"].includes(part) ||
        /[\/\\:\x00-\x1f\x7f]/u.test(part))) return null;
    const path = segments.join("/");
    return artifactReference(path) === href ? path : null;
  } catch { return null; }
}
