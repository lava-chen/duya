import { expect, it } from "vitest";
import { githubPullRequest, githubRepository, githubReviewState } from "./coding-session-git";

it("uses only literal GitHub repositories from standard HTTPS or SSH remotes", () => {
  expect(githubRepository("git@github.com:Lava-Chen/Duya.git")).toBe("lava-chen/duya");
  expect(githubRepository("https://github.com/Lava-Chen/duya")).toBe("lava-chen/duya");
  expect(githubRepository("ssh://git@github.com/Lava-Chen/duya.git")).toBe("lava-chen/duya");
  for (const value of ["https://evil.example/a/b", "https://github.com/a/b?token=secret",
    "https://user@github.com/a/b", "https://github.com/a/%2fetc", "ext::sh -c pwd", "git@github.com:a/b/x"])
    expect(githubRepository(value)).toBeUndefined();
});

it("separates merged, closed, and draft states and never trusts the response URL", () => {
  expect(githubPullRequest("a/b", { state: "closed", merged_at: "2026-12-14T00:00:00Z", number: 1,
    html_url: "javascript:alert(1)" })).toMatchObject({ state: "merged", url: "https://github.com/a/b/pull/1" });
  expect(githubPullRequest("a/b", { state: "closed", merged: false, number: 2 })?.state).toBe("closed");
  expect(githubPullRequest("a/b", { state: "open", draft: true, number: 3 })?.state).toBe("draft");
  expect(githubPullRequest("a/b", { state: "unavailable", number: 1 })).toBeUndefined();
});

it("does not infer review or landing from open, draft, or stale GitHub state", () => {
  const check = (pull: Record<string, unknown>) => githubReviewState("a/b", 1, {
    data: { repository: { nameWithOwner: "A/B", pullRequest: { number: 1, state: "OPEN", isDraft: false, ...pull } } },
  });
  expect(check({})).toBeUndefined();
  expect(check({ reviewDecision: "REVIEW_REQUIRED" })).toBe("review");
  expect(check({ reviewDecision: "APPROVED" })).toBeUndefined();
  expect(check({ reviewDecision: "APPROVED", autoMergeRequest: { enabledAt: "2026-12-15" } })).toBe("landing");
  expect(check({ mergeQueueEntry: { id: "actual-entry" } })).toBe("landing");
  expect(check({ isDraft: true, mergeQueueEntry: { id: "actual-entry" } })).toBeUndefined();
  expect(check({ state: "MERGED" })).toBeUndefined();
});

it("reads PR line totals only from valid PR detail counts", () => {
  expect(githubPullRequest("a/b", { number: 2, state: "open", additions: 27, deletions: 4 }))
    .toMatchObject({ additions: 27, deletions: 4 });
  expect(githubPullRequest("a/b", { number: 2, state: "open", additions: 27 })?.additions).toBeUndefined();
  expect(githubPullRequest("a/b", { number: 2, state: "open", additions: -1, deletions: 0 })?.additions).toBeUndefined();
});
