import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { subcallKey } from "./invoke-key.js";
import { globCapability } from "./filesystem.js";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "target", ".next"]);

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`);
}

function joinVirtualPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

export function createGlobTool(defaultRoot = "/workspace"): ToolDefinition {
  return {
    capability: globCapability,
    readOnly: true,
    definition: {
      name: "glob",
      description:
        "Find files under a mounted directory matching a glob pattern (e.g. '**/*.ts', 'src/*.json').",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern relative to root" },
          path: { type: "string", description: `Mounted root directory (default ${defaultRoot})` },
          maxResults: { type: "integer", description: "Max matching file paths (default 200)" },
        },
        required: ["pattern"],
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const pattern = String(input.pattern ?? "").trim();
      const root = typeof input.path === "string" && input.path.trim() ? input.path.trim() : defaultRoot;
      const maxResults = Math.max(1, Math.min(1000, Number(input.maxResults ?? 200)));
      if (!pattern) {
        return { kind: "done", ok: false, output: null, error: "pattern must be non-empty" };
      }

      const matcher = globToRegExp(pattern);
      const matches: string[] = [];
      const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: root, rel: "", depth: 0 }];
      const maxDepth = 16;

      try {
        while (queue.length > 0 && matches.length < maxResults) {
          const current = queue.shift()!;
          const res = await ctx.kernel.invoke(
            "/fs",
            "readdir",
            { path: current.dir },
            { idempotencyKey: subcallKey(ctx.idempotencyKey, "readdir", current.dir), onStart: ctx.onStart },
          );
          const entries =
            (res.output as { entries?: Array<{ name: string; kind: string }> } | null)?.entries ?? [];

          for (const entry of entries) {
            if (matches.length >= maxResults) break;
            const relPath = current.rel ? `${current.rel}/${entry.name}` : entry.name;
            const fullPath = joinVirtualPath(current.dir, entry.name);
            if (entry.kind === "dir") {
              if (!IGNORED_DIRS.has(entry.name) && current.depth < maxDepth) {
                queue.push({ dir: fullPath, rel: relPath, depth: current.depth + 1 });
              }
            } else if (matcher.test(relPath) || matcher.test(entry.name)) {
              matches.push(fullPath);
            }
          }
        }
        return {
          kind: "done",
          ok: true,
          output: { root, pattern, matches, truncated: matches.length >= maxResults },
        };
      } catch (err) {
        if (isCancelledError(err)) throw err;
        return {
          kind: "done",
          ok: false,
          output: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
