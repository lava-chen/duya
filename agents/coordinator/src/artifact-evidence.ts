/** Historical existence check in Coordinator virtual paths. Not a read grant or proof of authorship. */
export interface ArtifactEvidence {
  readonly actorId: string;
  readonly jobId: string;
  readonly receiptEntryId: string;
  readonly root: string;
  readonly paths: readonly string[];
}

export const maxArtifactChecks = 8;
export function validArtifactPath(path: string) {
  return path.startsWith("/workspace/") && path.length <= 1280 &&
    !/[\\:\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(path) &&
    path.slice(1).split("/").every(segment => segment && segment !== "." && segment !== "..");
}

export function parseArtifactEvidence(value: unknown, actorId: string, jobId: string, root?: string): ArtifactEvidence | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as Partial<ArtifactEvidence>;
  if (v.actorId !== actorId || v.jobId !== jobId || typeof v.receiptEntryId !== "string" ||
      !v.receiptEntryId || v.receiptEntryId.length > 256 || typeof v.root !== "string" ||
      (root !== undefined && v.root !== root) || !Array.isArray(v.paths) || !v.paths.length ||
      v.paths.length > maxArtifactChecks || !v.paths.every(path =>
        typeof path === "string" && path.startsWith(v.root + "/") && validArtifactPath(path))) return;
  return { actorId, jobId, receiptEntryId: v.receiptEntryId, root: v.root, paths: [...new Set<string>(v.paths)] };
}
