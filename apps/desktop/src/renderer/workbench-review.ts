import type { UiReviewPort } from "@duya/ui/extensions";

interface DesktopReviewBridge {
  review(root: string): Promise<{ isGitRepo: boolean; files?: ReadonlyArray<{ path: string; status: string; additions: number; removals: number }> }>;
  reviewDiff(root: string, path: string): Promise<{ isGitRepo: boolean; patch?: string; error?: string; truncated?: boolean; binary?: boolean }>;
}

export function createDesktopWorkbenchReview(bridge: DesktopReviewBridge): UiReviewPort {
  return {
    async list(workspace) {
      const result = await bridge.review(workspace);
      return { isGitRepo: result.isGitRepo, files: result.files ?? [] };
    },
    async diff(workspace, path) {
      const result = await bridge.reviewDiff(workspace, path);
      if (!result.isGitRepo || result.error) throw new Error(result.error ?? "Not a Git repository");
      return { patch: result.patch ?? "", truncated: result.truncated, binary: result.binary };
    },
  };
}
