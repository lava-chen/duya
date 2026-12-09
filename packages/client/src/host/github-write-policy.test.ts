import { expect, it } from "vitest";
import { githubRepository, reviewGitHubWrite } from "./github-write-policy.js";

const repo = { owner: "Duya-AI", repo: "Test-Repo" };
const allowed = ["duya-ai/test-repo"];
it("reviews the exact repo, contents and intent of each supported write", () => {
  expect(reviewGitHubWrite("issue_write", { ...repo, method: "create", title: "Example", body: "Details" }, allowed))
    .toMatchObject({ repository: "duya-ai/test-repo", detail: "Create issue: Example\n\nDetails" });
  expect(reviewGitHubWrite("add_issue_comment", { ...repo, issue_number: 2, body: "Example" }, allowed).detail).toContain("#2");
  expect(reviewGitHubWrite("create_pull_request", { ...repo, head: "branch", base: "main", title: "Example", draft: true }, allowed).detail)
    .toContain("draft pull request");
});
it("rejects unknown repositories, updates, hidden fields, and spoofing text", () => {
  expect(githubRepository("owner/../repo")).toBeUndefined();
  expect(() => reviewGitHubWrite("issue_write", { ...repo, method: "create", title: "Example" }, [])).toThrow();
  expect(() => reviewGitHubWrite("issue_write", { ...repo, method: "update", title: "Example" }, allowed)).toThrow();
  expect(() => reviewGitHubWrite("add_issue_comment", { ...repo, issue_number: "2", body: "Example" }, allowed)).toThrow();
  expect(() => reviewGitHubWrite("create_pull_request", { ...repo, head: "branch", base: "main", title: "Example", merge: true }, allowed)).toThrow();
  expect(() => reviewGitHubWrite("create_pull_request", { ...repo, head: "other:branch", base: "main", title: "Example" }, allowed)).toThrow("same-repository");
  expect(() => reviewGitHubWrite("issue_write", { ...repo, method: "create", title: "Example", parent_owner: "other", parent_repo: "other" }, allowed)).toThrow("Unexpected");
  expect(() => reviewGitHubWrite("issue_write", { ...repo, method: "create", title: "x\u202ey" }, allowed)).toThrow();
});

it("pins high-impact GitHub operations and refuses unsupported target changes", () => {
  const head = "c".repeat(40);
  const review = reviewGitHubWrite("merge_pull_request", { ...repo, pullNumber: 9, merge_method: "squash", expectedHeadSha: head }, allowed);
  expect(review).toMatchObject({ highImpact: true, repository: "duya-ai/test-repo" });
  expect(review.detail).toContain(head);
  expect(() => reviewGitHubWrite("merge_pull_request", { ...repo, pullNumber: 9, merge_method: "squash" }, allowed)).toThrow("exact GitHub");
  expect(() => reviewGitHubWrite("pull_request_review_write", { ...repo, method: "submit_pending", pullNumber: 2, event: "APPROVE", commitID: head }, allowed)).toThrow();
  expect(() => reviewGitHubWrite("actions_run_trigger", { ...repo, method: "run_workflow", workflow_id: "deploy.yml" }, allowed)).toThrow();
  expect(reviewGitHubWrite("actions_run_trigger", { ...repo, method: "rerun_failed_jobs", run_id: 123 }, allowed))
    .toMatchObject({ highImpact: true });
});

it("requires precise file paths and previews full content, including workflow changes", () => {
  const write = { ...repo, branch: "duya/test", message: "Update files" };
  const file = { path: ".github/workflows/ci.yml", content: "name: test" };
  expect(reviewGitHubWrite("push_files", { ...write, files: [file] }, allowed)).toMatchObject({
    highImpact: true, touchesWorkflow: true,
  });
  expect(() => reviewGitHubWrite("push_files", { ...write, files: [{ ...file, path: "folder/../ci.yml" }] }, allowed)).toThrow();
  expect(() => reviewGitHubWrite("push_files", { ...write, files: [file, { ...file, path: ".github/workflows/CI.yml" }] }, allowed)).toThrow("Duplicate");
  expect(() => reviewGitHubWrite("create_or_update_file", { ...write, ...file, allow_symlink_write: true }, allowed)).toThrow("Unexpected");
  expect(() => reviewGitHubWrite("discussion_comment_write", { ...repo, method: "delete", discussionNumber: 1, commentNodeID: "foreign" }, allowed)).toThrow();
});
