import {
  isCancelledError,
  type ToolDefinition,
  type ToolExecOutcome,
  type ToolInvokeContext,
} from "../shared.js";
import { subcallKey } from "./invoke-key.js";
import { grepCapability } from "./filesystem.js";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "target", ".next"]);

function joinVirtualPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

export function createGrepTool(defaultRoot = "/workspace"): ToolDefinition {
  return {
    capability: grepCapability,
    readOnly: true,
    definition: {
      name: "grep",
      description:
        "Search UTF-8 text files under a mounted directory for a substring or regular expression.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Substring or regular expression to search for" },
          path: { type: "string", description: `Mounted directory or single file, e.g. a saved tool log (default ${defaultRoot})` },
          isRegex: { type: "boolean", description: "Treat query as RegExp (default false)" },
          caseSensitive: { type: "boolean", description: "Case-sensitive match (default true)" },
          maxMatches: { type: "integer", description: "Maximum line matches to return (default 100)" },
        },
        required: ["query"],
      },
    },
    async execute(input, ctx: ToolInvokeContext): Promise<ToolExecOutcome> {
      const query = String(input.query ?? "");
      const root = typeof input.path === "string" && input.path.trim() ? input.path.trim() : defaultRoot;
      const isRegex = Boolean(input.isRegex);
      const caseSensitive = input.caseSensitive !== false;
      const maxMatches = Math.max(1, Math.min(500, Number(input.maxMatches ?? 100)));

      if (!query) {
        return { kind: "done", ok: false, output: null, error: "query must be non-empty" };
      }

      let regex: RegExp | null = null;
      if (isRegex) {
        try {
          regex = new RegExp(query, caseSensitive ? "" : "i");
        } catch (err) {
          return {
            kind: "done",
            ok: false,
            output: null,
            error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      const needle = caseSensitive ? query : query.toLowerCase();

      const matches: Array<{ path: string; line: number; text: string }> = [];
      const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
      let scannedFiles = 0;
      const maxFiles = 300;
      const maxDepth = 14;

      const scanText = (fullPath: string, text: string) => {
        const lines = text.split("\n");
        for (let idx = 0; idx < lines.length && matches.length < maxMatches; idx++) {
          const lineText = lines[idx]!;
          const hit = regex
            ? regex.test(lineText)
            : (caseSensitive ? lineText : lineText.toLowerCase()).includes(needle);
          if (hit) matches.push({ path: fullPath, line: idx + 1, text: lineText.slice(0, 300) });
        }
      };

      try {
        while (queue.length > 0 && matches.length < maxMatches && scannedFiles < maxFiles) {
          const current = queue.shift()!;
          let res: Awaited<ReturnType<typeof ctx.kernel.invoke>>;
          try {
            res = await ctx.kernel.invoke(
              "/fs",
              "readdir",
              { path: current.dir },
              { idempotencyKey: subcallKey(ctx.idempotencyKey, "readdir", current.dir), onStart: ctx.onStart },
            );
          } catch (err) {
            if (isCancelledError(err) || current.depth > 0) throw err;
            // `path` may name a single file (e.g. a saved tool log): search it directly.
            const fileRes = await ctx.kernel.invoke(
              "/fs",
              "read",
              { path: current.dir, max_bytes: 4_194_304, encoding: "utf8" },
              { idempotencyKey: subcallKey(ctx.idempotencyKey, "read-direct", current.dir) },
            );
            const text = (fileRes.output as { data?: string } | null)?.data;
            if (typeof text !== "string") throw err;
            scannedFiles++;
            scanText(current.dir, text);
            break;
          }
          const entries =
            (res.output as { entries?: Array<{ name: string; kind: string; size?: number | null }> } | null)
              ?.entries ?? [];

          for (const entry of entries) {
            if (matches.length >= maxMatches || scannedFiles >= maxFiles) break;
            const fullPath = joinVirtualPath(current.dir, entry.name);
            if (entry.kind === "dir") {
              if (!IGNORED_DIRS.has(entry.name) && current.depth < maxDepth) {
                queue.push({ dir: fullPath, depth: current.depth + 1 });
              }
              continue;
            }
            if (typeof entry.size === "number" && entry.size > 512_000) continue;
            scannedFiles++;
            try {
              const fileRes = await ctx.kernel.invoke(
                "/fs",
                "read",
                { path: fullPath, max_bytes: 262_144, encoding: "utf8" },
                { idempotencyKey: subcallKey(ctx.idempotencyKey, "read", fullPath) },
              );
              const text = (fileRes.output as { data?: string } | null)?.data;
              if (typeof text !== "string" || text.includes("\0")) continue;
              scanText(fullPath, text);
            } catch {
              // Skip unreadable/binary files.
            }
          }
        }
        return {
          kind: "done",
          ok: true,
          output: {
            root,
            query,
            matches,
            scannedFiles,
            truncated: matches.length >= maxMatches || scannedFiles >= maxFiles,
          },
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
