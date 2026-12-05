export interface SnapshotGroundingSources {
  /** Folded history as rendered for summarization, before any chunk-local truncation. */
  readonly sourceSegments: readonly string[];
  /** The previous continuity snapshot, excluding the new model-generated text. */
  readonly previousSummary?: string | null;
}

/**
 * An exact literal is stronger evidence than an apparent path inferred by
 * joining a repository name to the current directory. Scope this check to
 * common absolute workspace paths; relative paths and URI components have
 * different resolution rules and must not be altered by this guard.
 */
const ABSOLUTE_WORKSPACE_PATH =
  /(^|[\s`"'“”‘’([{=<>])\/(?:home|Users|root|workspace|workspaces|mnt|tmp|projects|Projects|opt|srv)\/[^\s`"'“”‘’()\[\]{}<>:;|,!?]+/gu;

function literalPath(match: string, prefix: string): string {
  return match.slice(prefix.length).replace(/\.+$/u, "");
}

export function groundSnapshotSummary(summary: string, sources: SnapshotGroundingSources): string {
  const paths = new Set<string>();
  const collect = (source: string) => {
    for (const match of source.matchAll(ABSOLUTE_WORKSPACE_PATH)) {
      const path = literalPath(match[0], match[1] ?? "");
      if (path) paths.add(path);
    }
  };
  for (const segment of sources.sourceSegments) collect(segment);
  if (sources.previousSummary) collect(sources.previousSummary);

  return summary.replace(ABSOLUTE_WORKSPACE_PATH, (match, prefix: string) => {
    const path = literalPath(match, prefix);
    if (!path || paths.has(path)) return match;

    // Keep the subject of the sentence, but not an invented location the
    // resumed agent may treat as an instruction. Preserve sentence punctuation.
    const name = path.replace(/\/+$/, "").split("/").at(-1);
    const punctuation = match.slice(prefix.length + path.length);
    return `${prefix}${name ? `${name} ` : ""}[absolute path unverified; locate before use]${punctuation}`;
  });
}
