import { expect, it, vi } from "vitest";
import { createDesktopWorkbenchReview } from "../../../renderer/workbench-review";

it("uses the desktop read-only review bridge and propagates errors", async () => {
  const bridge = { review: vi.fn(async () => ({ isGitRepo: true, files: [{ path: "a", status: "modified", additions: 1, removals: 0 }] })), reviewDiff: vi.fn(async () => ({ isGitRepo: true, patch: "+a", truncated: true })) };
  const review = createDesktopWorkbenchReview(bridge);
  expect((await review.list("/repo")).files[0]?.path).toBe("a");
  expect(await review.diff("/repo", "a")).toEqual({ patch: "+a", truncated: true, binary: undefined });
  expect(bridge.reviewDiff).toHaveBeenCalledWith("/repo", "a");
});
