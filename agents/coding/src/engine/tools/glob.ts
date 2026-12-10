import { isCancelledError, type ToolDefinition, type ToolExecOutcome } from "../shared.js";
import { globCapability } from "./filesystem.js";
import { createWorkspaceScan, SEARCH_PATH_DESCRIPTION, validateWorkspaceSearchPath, walkWorkspaceFiles,
  type WalkReason, type WorkspaceKernel, type WorkspaceWalkOptions } from "./workspace-walk.js";

import { createSearchProgress, type SearchProgress } from "./search-progress.js";
import { compileWorkspaceGlob, MAX_WORKSPACE_GLOB, normalizeWorkspaceGlob } from "./workspace-glob.js";
const MAX_RESULTS = 1000;
const DEFAULT_RESULTS = 200;
const MAX_OUTPUT_BYTES = 8192;

type RankedPath = { path: string; score: number };

function fuzzyScorer(query: string) {
  const lower = query.toLowerCase();
  const chars = Array.from(lower);
  function quality(candidate: string) {
    if (candidate === lower) return 4_000_000;
    const contiguous = candidate.indexOf(lower);
    if (contiguous === 0) return 3_000_000;
    if (contiguous > 0) return 2_000_000 - Math.min(contiguous, 999_999);
    let index = 0, first = -1, position = 0;
    for (const c of candidate) {
      if (c === chars[index]) {
        if (first < 0) first = position;
        if (++index === chars.length) return 1_000_000 - Math.min(999_999, (position - first) * 16 + first);
      }
      position++;
    }
    return undefined;
  }
  return (relative: string, name: string): number | undefined => {
    // A name match outranks a directory-only match; slashes express path intent.
    const basename = lower.includes("/") ? undefined : quality(name.toLowerCase());
    return basename !== undefined ? basename + 8_000_000 : quality(relative.toLowerCase());
  };
}

function compareRank(a: RankedPath, b: RankedPath) {
  return b.score - a.score || a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function retainRanked(ranked: RankedPath[], item: RankedPath, limit: number) {
  let lo = 0, hi = ranked.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareRank(ranked[mid]!, item) <= 0) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= limit) return;
  ranked.splice(lo, 0, item);
  if (ranked.length > limit) ranked.pop();
}

export async function globWorkspace(kernel: WorkspaceKernel, input: Record<string, unknown>, opts: WorkspaceWalkOptions & { progress?: SearchProgress } = {}) {
  const mode = input.mode === undefined ? "glob" : input.mode;
  if (mode !== "glob" && mode !== "fuzzy") throw new Error("mode must be glob or fuzzy");
  const pattern = normalizeWorkspaceGlob(input.pattern,"pattern",mode === "fuzzy");
  const root = validateWorkspaceSearchPath(input.path, opts.defaultRoot);
  const maxResults = input.maxResults === undefined ? DEFAULT_RESULTS : input.maxResults;
  if (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS) {
    throw new Error(`maxResults must be an integer from 1 to ${MAX_RESULTS}`);
  }
  opts.signal?.throwIfAborted();
  const parents = pattern.split("/").slice(0, -1);
  const wildcard = parents.findIndex(part => /[?*]/.test(part));
  const prefix = parents.slice(0, wildcard < 0 ? parents.length : wildcard).join("/");
  const scope = JSON.stringify([root, prefix]);
  const key = JSON.stringify([root, pattern, mode, maxResults]);
  const admission = opts.progress ? await opts.progress.before(key, opts.signal) : undefined;
  if (admission && "skippedRepeat" in admission) return { root, pattern, matches: [], partial: true, truncated: true, ...admission };
  try {
    const matcher = mode === "glob" ? compileWorkspaceGlob(pattern) : undefined;
    const score = mode === "fuzzy" ? fuzzyScorer(pattern) : undefined;
    const ranked: RankedPath[] = [];
    let fuzzyCount = 0;
    const matches: string[] = [];
    const reasons = new Set<WalkReason | "result_limit" | "output_budget">();
    // Budget includes root/pattern strings (which may expand when JSON-escaped).
    const base = Buffer.byteLength(JSON.stringify({root, pattern, matches, partial:false,truncated:false}));
    if (base > MAX_OUTPUT_BYTES - 192) throw new Error("Search path or pattern is too large to return");
    let bytes = base;
    let stopped = false;
    await walkWorkspaceFiles(root, createWorkspaceScan(kernel, opts), {
      signal:opts.signal, canDescend: matcher?.canDescend, shouldStop: () => stopped,
      onPartial: reason => { reasons.add(reason); },
      visit(path, relative, name, parent) {
        if (score) {
          const rank = score(relative,name);
          if (rank === undefined) return;
          fuzzyCount++;
          retainRanked(ranked,{path,score:rank},maxResults);
          return;
        }
        if (!matcher?.matches(name,parent)) return;
        const cost = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (matches.length >= maxResults) { reasons.add("result_limit"); stopped = true; }
        else if (bytes + cost > MAX_OUTPUT_BYTES - 192) { reasons.add("output_budget"); stopped = true; }
        else { matches.push(path); bytes += cost; }
      },
    });
    if (score) {
      // Don't stop at the first N fuzzy hits: a later page may have the exact name.
      if (fuzzyCount > maxResults) reasons.add("result_limit");
      for (const {path} of ranked) {
        const cost = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (bytes + cost > MAX_OUTPUT_BYTES - 192) { reasons.add("output_budget"); break; }
        matches.push(path);
        bytes += cost;
      }
    }
    const partial = reasons.size !== 0;
    const scopeHint = opts.progress?.finish(key, scope, { matches, partial, reasons: [...reasons] });
    return {root, pattern, matches, partial, truncated:partial,
      ...(mode === "fuzzy" ? {mode} : {}), ...(partial ? {reasons:[...reasons]} : {}), ...(scopeHint ? {nextStep:scopeHint} : {})};
  } finally {
    admission?.release();
  }
}

export function createGlobTool(defaultRoot = "/workspace"): ToolDefinition {
  const progress = createSearchProgress();
  return {
    capability: globCapability,
    readOnly: true,
    definition: {
      name: "glob",
      description: "Find authorized regular files by path/name, not contents. Patterns with / are relative to the search root. A name without / matches at any depth. Supports *, ? and a whole-segment **. Use mode=fuzzy when you remember only part of the name; it ranks paths, not file contents. Skips common dependency/build directories (does not interpret .gitignore). If partial is true, narrow path or pattern.",
      inputSchema: {
        type: "object", additionalProperties:false, required:["pattern"],
        properties: {
          pattern: {type:"string",minLength:1,maxLength:MAX_WORKSPACE_GLOB,description:"Relative glob (e.g. src/**/*.ts) or approximate name/path in fuzzy mode (e.g. modsel)"},
          path: {type:"string",minLength:1,maxLength:1024,description:"Directory. " + SEARCH_PATH_DESCRIPTION},
          mode: {type:"string",enum:["glob","fuzzy"],description:"Exact glob (default) or case-insensitive ranked file-name/path search."},
          maxResults: {type:"integer",minimum:1,maximum:MAX_RESULTS,description:"Maximum number of paths (default 200); output is also byte-limited."},
        },
      },
    },
    async execute(input, ctx): Promise<ToolExecOutcome> {
      try {
        const output = await globWorkspace(ctx.kernel,input,{
          defaultRoot, progress: progress(ctx), signal:ctx.abortSignal, idempotencyKey:ctx.idempotencyKey, onStart:ctx.onStart,
        });
        return {kind:"done",ok:true,output};
      } catch (err) {
        if (isCancelledError(err) || ctx.abortSignal?.aborted) throw err;
        return {kind:"done",ok:false,output:null,error:err instanceof Error ? err.message : String(err)};
      }
    },
  };
}
