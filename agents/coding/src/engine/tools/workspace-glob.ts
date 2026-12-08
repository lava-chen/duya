export const MAX_WORKSPACE_GLOB = 512;

export function normalizeWorkspaceGlob(input: unknown, label: string, trim = false): string {
  const pattern = typeof input === "string" ? (trim ? input.trim() : input).replace(/^(?:\.\/)+/, "") : "";
  if (!pattern || typeof input !== "string" || input.length > MAX_WORKSPACE_GLOB ||
      /[\r\n\0]/.test(pattern) || pattern.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error(`${label} must be a nonempty root-relative pattern of at most ${MAX_WORKSPACE_GLOB} characters, e.g. src/**/*.ts`);
  }
  return pattern;
}

// Match a single path component without constructing a RegExp. '*' does not
// cross separators, and '?' consumes one Unicode code point.
function componentMatches(pattern: string[], name: string): boolean {
  const chars = Array.from(name);
  let p = 0, c = 0, star = -1, afterStar = 0;
  while (c < chars.length) {
    if (pattern[p] === "*") { star = p++; afterStar = c; }
    else if (pattern[p] === "?" || pattern[p] === chars[c]) { p++; c++; }
    else if (star >= 0) { p = star + 1; c = ++afterStar; }
    else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

export function compileWorkspaceGlob(pattern: string) {
  const components = pattern.split("/").filter((part, i, all) => part !== "**" || all[i - 1] !== "**");
  const tokens = components.map(component => Array.from(component));
  const addState = (out: Set<number>, initial: number) => {
    let i = initial;
    out.add(i);
    while (components[i] === "**") out.add(++i);
  };
  function advance(active: ReadonlySet<number>, name: string): Set<number> {
    const next = new Set<number>();
    for (const i of active) {
      if (components[i] === "**") addState(next, i);
      else if (i < tokens.length && componentMatches(tokens[i]!, name)) addState(next, i + 1);
    }
    return next;
  }
  if (components.length === 1) return {
    matches: (name: string, _parent: string) => componentMatches(tokens[0]!, name),
    canDescend: (_relative: string, _name: string, _parent: string) => true,
  };
  let cachedParent: string | undefined;
  let parentState = new Set<number>();
  function state(name: string, parent: string) {
    if (parent !== cachedParent) {
      cachedParent = parent;
      parentState = new Set<number>();
      addState(parentState, 0);
      // Directory entries on the same page (and subsequent pages of the same
      // directory) reuse the parent state instead of re-matching the full path.
      if (parent) for (const part of parent.split("/")) {
        parentState = advance(parentState, part);
        if (!parentState.size) break;
      }
    }
    return advance(parentState, name);
  }
  return {
    matches: (name: string, parent: string) => state(name, parent).has(tokens.length),
    canDescend: (_relative: string, name: string, parent: string) => [...state(name,parent)].some(i => i < tokens.length),
  };
}
