type PrefixStyle = "arrow" | "tab" | "colon" | "pipe";

const LINE_NUMBER_PREFIX_PATTERNS: ReadonlyArray<readonly [PrefixStyle, RegExp]> = [
  ["arrow", /^\s*\d+→/],
  ["tab", /^\s*\d+\t/],
  ["colon", /^\s*\d+: /],
  ["pipe", /^\s*\d+\s*\|\s?/],
];

function matchPrefix(line: string): { style: PrefixStyle; length: number } | null {
  for (const [style, pattern] of LINE_NUMBER_PREFIX_PATTERNS) {
    const match = pattern.exec(line);
    if (match) {
      return { style, length: match[0].length };
    }
  }
  return null;
}

/**
 * Strips a consistent Read-output line-number prefix from every non-empty line
 * of a text block, leaving blank lines untouched. Returns `null` if the block
 * has no non-empty lines, contains any unprefixed non-empty line, or mixes
 * prefix styles across lines.
 */
export function stripLineNumberPrefixesFromBlock(block: string): string | null {
  const lines = block.split("\n");
  let detectedStyle: PrefixStyle | null = null;
  let nonEmptyCount = 0;
  const stripped: string[] = [];

  for (const line of lines) {
    if (line.trim().length === 0) {
      stripped.push(line);
      continue;
    }
    nonEmptyCount++;
    const hit = matchPrefix(line);
    if (!hit) return null;
    if (detectedStyle === null) {
      detectedStyle = hit.style;
    } else if (detectedStyle !== hit.style) {
      return null;
    }
    stripped.push(line.slice(hit.length));
  }

  if (nonEmptyCount === 0) return null;
  return stripped.join("\n");
}

/**
 * Normalizes edits for a failure-only retry after `EDIT_NOT_FOUND`.
 * `newText` is stripped only when `oldText` in the same edit is itself fully
 * line-number-prefixed so unprefixed edits in a batch cannot lose literal
 * numbered prefixes such as `"1: item"`.
 */
export function normalizeEditsForLineNumberRetry<T extends { oldText: string; newText: string }>(
  edits: readonly T[],
): T[] | null {
  let changed = false;
  const normalized = edits.map((edit) => {
    const oldStripped = stripLineNumberPrefixesFromBlock(edit.oldText);
    // Keep oldText non-empty so retry cannot violate validateFragment invariants.
    if (oldStripped === null || oldStripped.length === 0) {
      return edit;
    }
    const newStripped = stripLineNumberPrefixesFromBlock(edit.newText);
    changed = true;
    return {
      ...edit,
      oldText: oldStripped,
      newText: newStripped ?? edit.newText,
    };
  });
  return changed ? normalized : null;
}
