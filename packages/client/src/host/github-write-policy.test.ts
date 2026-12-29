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
