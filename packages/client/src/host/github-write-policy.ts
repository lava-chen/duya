const MAX_TITLE = 256;
const MAX_BODY = 4_000;
const MAX_REF = 256;
const repoPart = /^[a-zA-Z0-9_.-]{1,100}$/u;
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

export const githubWriteTools = ["issue_write", "add_issue_comment", "create_pull_request"] as const;
export type GitHubWriteTool = typeof githubWriteTools[number];
export type GitHubWriteReview = Readonly<{ tool: GitHubWriteTool; repository: string; detail: string }>;

export function githubRepository(raw: string): string | undefined {
  const parts = raw.trim().split("/");
  if (parts.length !== 2 || parts.some(part => !repoPart.test(part) || part === "." || part === "..")) return undefined;
  return parts.join("/").toLowerCase();
}

function text(value: unknown, max: number, optional = false): string {
  if (value === undefined && optional) return "";
  if (typeof value !== "string" || value.length > max || control.test(value) || (!value.trim() && !optional)) {
    throw new Error("Invalid or oversized GitHub write request.");
  }
  return value;
}

function only(args: Readonly<Record<string, unknown>>, keys: readonly string[]) {
  if (Object.keys(args).some(key => !keys.includes(key))) throw new Error("Unexpected GitHub write argument.");
}

export function reviewGitHubWrite(tool: GitHubWriteTool, args: Readonly<Record<string, unknown>>, allowed: readonly string[]): GitHubWriteReview {
  const repository = githubRepository(text(args.owner, 100) + "/" + text(args.repo, 100));
  if (!repository || !allowed.includes(repository)) throw new Error("GitHub write access is not enabled for this repository.");
  const body = text(args.body, MAX_BODY, tool !== "add_issue_comment");
  if (tool === "issue_write") {
    only(args, ["owner", "repo", "method", "title", "body"]);
    if (args.method !== "create") throw new Error("Only new GitHub issues can be created.");
    return { tool, repository, detail: `Create issue: ${text(args.title, MAX_TITLE)}\n\n${body}` };
  }
  if (tool === "add_issue_comment") {
    only(args, ["owner", "repo", "issue_number", "body"]);
    if (typeof args.issue_number !== "number" || !Number.isSafeInteger(args.issue_number) || args.issue_number < 1) {
      throw new Error("Invalid GitHub issue number.");
    }
    return { tool, repository, detail: `Comment on #${args.issue_number}\n\n${body}` };
  }
  if (tool !== "create_pull_request") throw new Error("Unsupported GitHub write tool.");
  only(args, ["owner", "repo", "title", "body", "base", "head", "draft"]);
  const head = text(args.head, MAX_REF), base = text(args.base, MAX_REF);
  // A cross-fork source is a second repository; this approval covers only owner/repo.
  for (const ref of [head, base]) {
    if (ref.includes(":") || ref !== ref.trim()) throw new Error("Only same-repository GitHub branches are supported.");
  }
  if (args.draft !== undefined && typeof args.draft !== "boolean") throw new Error("Invalid draft status.");
  return { tool, repository, detail: `Create ${args.draft ? "draft " : ""}pull request: ${text(args.title, MAX_TITLE)}\nFrom: ${head}\nInto: ${base}\n\n${body}` };
}
