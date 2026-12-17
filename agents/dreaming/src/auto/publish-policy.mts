type ProposedChange = {
  type: string;
  entry: { key: string; value: string; author_kind: string; category: string;
    reflection?: { kind: string; depends_on: string[]; related_keys: string[] } };
};

// This is deliberately a positive allowlist, not a claim to detect all private data.
// No free-form facts, paths, project names, updates, references to other memories or shell arguments.
const conventionalValues = new Map<string, RegExp>([
  ["formatting", /^(?:Use|Run) (?:Prettier|Black|rustfmt) (?:to format (?:code|source files)|for formatting)\.?$/i],
  ["linting", /^(?:Use|Run) (?:ESLint|Ruff|Clippy) (?:to lint (?:code|source files)|for linting)\.?$/i],
  ["unit-tests", /^(?:Use|Run) (?:Vitest|pytest|Jest) (?:for unit tests|to run (?:the )?unit tests)\.?$/i],
  ["indentation", /^Use (?:two spaces|four spaces|tabs) for indentation\.?$/i],
]);
export function eligibleForAutomaticPublish(changes: readonly ProposedChange[]): boolean {
  return changes.length > 0 && changes.every(({ type, entry }) =>
    type === "add" && entry.author_kind === "dream" && entry.category === "convention" &&
    entry.reflection?.kind === "note" && !entry.reflection.related_keys.length &&
    !entry.reflection.depends_on.length && conventionalValues.get(entry.key)?.test(entry.value) === true);
}
