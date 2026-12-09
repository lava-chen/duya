import type { RemoteMcpWritePolicy } from "./mcp-connections.js";

const MAX_TITLE = 256;
const MAX_BODY = 4_000;
const MAX_REF = 256;
const repoPart = /^[a-zA-Z0-9_.-]{1,100}$/u;
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

export const githubWriteTools = ["issue_write", "add_issue_comment", "create_pull_request", "create_branch", "create_or_update_file", "push_files",
  "pull_request_review_write", "merge_pull_request", "actions_run_trigger", "discussion_comment_write"] as const;
export type GitHubWriteTool = typeof githubWriteTools[number];
export type GitHubWriteReview = Readonly<{
  tool: GitHubWriteTool; repository: string; detail: string; highImpact?: true;
}>;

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

export function reviewGitHubWrite(tool: GitHubWriteTool, args: Readonly<Record<string, unknown>>): GitHubWriteReview {
  const owner = text(args.owner, 100), repo = text(args.repo, 100);
  if (!repoPart.test(owner) || !repoPart.test(repo)) throw new Error("Invalid GitHub repository.");
  const repository = githubRepository(owner + "/" + repo);
  if (!repository) throw new Error("Invalid GitHub repository.");
  const checkRef = (value: unknown, optional = false) => {
    const ref = text(value, MAX_REF, optional);
    if ((!ref && !optional) || ref !== ref.trim() || /[:\s\\\[~^?*]|\.\.|@\{/u.test(ref)) {
      throw new Error("Only same-repository GitHub branches are supported.");
    }
    return ref;
  };
  const sha = (value: unknown) => {
    if (typeof value !== "string" || !/^[0-9a-f]{40}$/iu.test(value)) throw new Error("An exact GitHub commit or blob SHA is required.");
    return value;
  };
  const positive = (value: unknown) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("Invalid GitHub object number.");
    return value;
  };
  const filePath = (value: unknown) => {
    const path = text(value, 512);
    if (path !== path.trim() || path.includes("\\") || path.includes("%") || path.split("/").some(part =>
      !part || part === "." || part === ".." || part !== part.trim())) throw new Error("Invalid GitHub repository path.");
    return path;
  };
  const workflowPath = (path: string) => /^\.github\/workflows\//iu.test(path);
  if (tool === "create_branch") {
    only(args, ["owner", "repo", "branch", "from_branch"]);
    return { tool, repository, detail: `Create branch ${checkRef(args.branch)} from ${checkRef(args.from_branch, true) || "the repository default branch"}` };
  }
  if (tool === "create_or_update_file" || tool === "push_files") {
    only(args, tool === "push_files" ? ["owner", "repo", "branch", "message", "files"] :
      ["owner", "repo", "branch", "message", "path", "content", "sha"]);
    const entries: unknown = tool === "push_files" ? args.files : [{ path: args.path, content: args.content }];
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 8) throw new Error("Provide up to 8 files per approved write.");
    const files = entries.map(entry => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid GitHub file.");
      const row = entry as Record<string, unknown>;
      only(row, ["path", "content"]);
      if (typeof row.content !== "string") throw new Error("A complete file body is required.");
      return { path: filePath(row.path), content: text(row.content, MAX_BODY, true) };
    });
    if (new Set(files.map(file => file.path.toLowerCase())).size !== files.length) throw new Error("Duplicate GitHub paths.");
    const preview = files.map(file => `${file.path} (complete content):\n${file.content}`).join("\n\n");
    if (preview.length > MAX_BODY) throw new Error("The file changes are too large to preview in a single approval.");
    const touchesWorkflow = files.some(file => workflowPath(file.path));
    const branch = checkRef(args.branch);
    const highImpact = touchesWorkflow || files.some(file => /^\.github\/actions\//iu.test(file.path)) || !branch.startsWith("duya/");
    return { tool, repository, ...(highImpact ? { highImpact: true as const } : {}),
      detail: `Write to ${branch}\nCommit: ${text(args.message, MAX_TITLE)}${args.sha === undefined ? "" : `\nExpected blob: ${sha(args.sha)}`}\n\n${preview}` };
  }
  if (tool === "merge_pull_request") {
    only(args, ["owner", "repo", "pullNumber", "expectedHeadSha", "merge_method"]);
    if (args.merge_method !== "merge" && args.merge_method !== "squash" && args.merge_method !== "rebase") {
      throw new Error("An explicit GitHub merge method is required.");
    }
    return { tool, repository, highImpact: true,
      detail: `Merge PR #${positive(args.pullNumber)} (${args.merge_method})\nExact head: ${sha(args.expectedHeadSha)}` };
  }
  if (tool === "pull_request_review_write") {
    only(args, ["owner", "repo", "method", "pullNumber", "event", "commitID", "body"]);
    if (args.method !== "create" || (args.event !== "COMMENT" && args.event !== "APPROVE" && args.event !== "REQUEST_CHANGES")) {
      throw new Error("Only a new, commit-bound PR review is supported.");
    }
    return { tool, repository, ...(args.event !== "COMMENT" ? { highImpact: true as const } : {}),
      detail: `${args.event} review on PR #${positive(args.pullNumber)}\nExact commit: ${sha(args.commitID)}\n\n${text(args.body, MAX_BODY, args.event === "APPROVE")}` };
  }
  if (tool === "discussion_comment_write") {
    only(args, ["owner", "repo", "method", "discussionNumber", "body"]);
    if (args.method !== "add") throw new Error("Only a repository-bound, top-level discussion comment is supported.");
    return { tool, repository, detail: `Comment on discussion #${positive(args.discussionNumber)}\n\n${text(args.body, MAX_BODY)}` };
  }
  if (tool === "actions_run_trigger") {
    only(args, ["owner", "repo", "method", "run_id"]);
    if (args.method !== "rerun_workflow_run" && args.method !== "rerun_failed_jobs" && args.method !== "cancel_workflow_run") {
      throw new Error("Only rerun or cancel of a known workflow run is supported; direct workflow dispatch is not enabled.");
    }
    return { tool, repository, highImpact: true, detail: `${args.method} on workflow run #${positive(args.run_id)}` };
  }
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
  const head = checkRef(args.head), base = checkRef(args.base);
  if (args.draft !== undefined && typeof args.draft !== "boolean") throw new Error("Invalid draft status.");
  return { tool, repository, detail: `Create ${args.draft ? "draft " : ""}pull request: ${text(args.title, MAX_TITLE)}\nFrom: ${head}\nInto: ${base}\n\n${body}` };
}

export const githubReadTools = [
  "get_me", "get_file_contents", "get_commit", "list_commits", "list_branches",
  "issue_read", "list_issues", "search_issues", "pull_request_read", "list_pull_requests",
  "search_pull_requests", "search_repositories", "search_code", "get_repository_tree", "list_tags", "get_tag",
  "list_releases", "get_latest_release", "get_release_by_tag", "actions_list", "actions_get",
  "list_discussions", "get_discussion", "get_discussion_comments", "list_discussion_categories",
  "projects_list", "projects_get",
] as const;

export function validateGitHubRead(tool: string, args: Readonly<Record<string, unknown>>) {
  if (tool === "actions_get" &&
      !["get_workflow", "get_workflow_run", "get_workflow_job", "get_workflow_run_usage"].includes(String(args.method))) {
    throw new Error("This GitHub Actions query is not enabled; signed URLs and artifact downloads are excluded.");
  }
}

export const githubRepositoryWritePolicy: RemoteMcpWritePolicy = {
  version: 1,
  tools: githubWriteTools,
  headers: { "X-MCP-Toolsets": "default,repos,issues,pull_requests,actions,discussions,projects" },
  review(tool, args) {
    const known = githubWriteTools.find(name => name === tool);
    if (!known) throw new Error("Unsupported GitHub write tool.");
    const review = reviewGitHubWrite(known, args);
    return { target: review.repository, detail: review.detail, ...(review.highImpact ? { alwaysAsk: true } : {}) };
  },
};
