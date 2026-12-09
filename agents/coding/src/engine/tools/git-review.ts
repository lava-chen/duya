import type { ToolDefinition } from "../shared.js";
import { READ_ONLY_GIT_ENV } from "./git-environment.js";
import { filesystemDecision } from "./registry.js";
import { createProcessTool } from "./shell.js";

const git = "/usr/bin/git";
const timeoutMs = 15_000;
const statusArgs = ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=all"];
const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all"];

function validFile(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path.length <= 1024 && !/[\\\u0000-\u001f\u007f]/u.test(path)
    && !path.split("/").some(part => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
    && !/^[a-z]:/i.test(path);
}

/** Fixed Git requests over the existing process capability; no shell or new resource grants. */
export function createGitReviewTools(cwd: string): ToolDefinition[] {
  const process = createProcessTool(cwd, READ_ONLY_GIT_ENV);
  const executable = async (ctx: Parameters<ToolDefinition["execute"]>[1], args: string[], path?: string) => {
    const grants = await ctx.kernel.actors.capabilities();
    const reading = path ? `${cwd.replace(/\/$/, "")}/${path}` : cwd;
    if (filesystemDecision(grants, "read", reading) !== "allow") {
      return { kind: "done" as const, ok: false, output: null, error: "Git review requires read access to the requested workspace or file." };
    }
    return process.execute({ program: git, args, cwd, timeoutMs }, ctx);
  };
  return [{
    capability: { kind: "process", mode: "fixed", cwd, program: git, args: [statusArgs], env: READ_ONLY_GIT_ENV, timeoutMs, requiresFilesystemRead: true },
    readOnly: true,
    definition: { name: "git_status", description: "List changed and untracked files in the current workspace using read-only Git. Prefer this to shell commands when reviewing work.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
    normalizeTrapResult: process.normalizeTrapResult,
    async execute(input, ctx) {
      if (Object.keys(input).length) return { kind: "done", ok: false, output: null, error: "git_status accepts no arguments." };
      return executable(ctx, statusArgs);
    },
  }, {
    capability: { kind: "process", mode: "fixed", cwd, program: git, args: [diffArgs, [...diffArgs, "--cached"]], env: READ_ONLY_GIT_ENV, timeoutMs, requiresFilesystemRead: true },
    readOnly: true,
    definition: {
      name: "git_diff", description: "Read staged or unstaged tracked Git changes in the current workspace. Use git_status to find untracked files, then read them directly.",
      inputSchema: { type: "object", additionalProperties: false, properties: {
        staged: { type: "boolean", description: "Read staged rather than unstaged changes. Defaults to false." },
        path: { type: "string", description: "Optional literal file or directory relative to the workspace." },
      } },
    },
    normalizeTrapResult: process.normalizeTrapResult,
    async execute(input, ctx) {
      if (Object.keys(input).some(key => key !== "path" && key !== "staged") ||
        (input.staged !== undefined && typeof input.staged !== "boolean") ||
        (input.path !== undefined && !validFile(input.path))) {
        return { kind: "done", ok: false, output: null, error: "git_diff accepts only staged and a literal workspace-relative path." };
      }
      const file = typeof input.path === "string" ? input.path : undefined;
      return executable(ctx, [...diffArgs, ...(input.staged === true ? ["--cached"] : []),
        ...(file ? ["--", `:(literal)${file}`] : [])], file);
    },
  }];
}
