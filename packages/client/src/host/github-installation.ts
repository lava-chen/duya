import { githubRepository, hasGitHubWriteGrant, type GitHubWriteTool } from "./github-write-policy.js";

export const isGitHubInstallationId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;

type Page = Record<string, unknown>;

/** Check GitHub's current user-and-installation intersection, never OAuth callback claims. */
export async function verifyGitHubInstallation(
  fetcher: typeof fetch, token: string, slug: string, id: number | undefined, signal?: AbortSignal,
  target?: { repository: string; tool: GitHubWriteTool; touchesWorkflow?: boolean },
  requireIssueOnly = false, eligibleTools?: readonly GitHubWriteTool[],
): Promise<number> {
  const deadline = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
  async function find(path: string, collection: string, match: (entry: Page) => boolean, unique = false): Promise<Page | undefined> {
    let matched: Page | undefined;
    for (let page = 1; page <= 10; page++) {
      const response = await fetcher("https://api.github.com" + path + "?per_page=100&page=" + page, {
        redirect: "error", cache: "no-store", signal: deadline,
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("GitHub installation verification failed.");
      }
      const result = await response.json() as Page;
      const rows = result?.[collection];
      if (!Array.isArray(rows) || rows.length > 100) throw new Error("Invalid GitHub installation response.");
      for (const entry of rows) {
        if (!entry || typeof entry !== "object" || !match(entry)) continue;
        if (!unique) return entry;
        if (matched && matched.id !== entry.id) throw new Error("Multiple eligible GitHub installations; choose one on GitHub before enabling writes.");
        matched = entry;
      }
      if (!response.headers.get("link")?.includes('rel="next"')) return matched;
    }
    throw new Error("GitHub installation verification exceeded its page limit.");
  }
  const selected = (row: Page) => row.app_slug === slug && row.suspended_at === null && row.repository_selection === "selected";
  const issueOnly = (row: Page) => {
    const grants = row.permissions as Page | undefined;
    return grants?.issues === "write" &&
      Object.entries(grants).every(([key, value]) => key === "issues" || value === "read" || value === "none");
  };
  const hasGrant = (row: Page) => !eligibleTools || eligibleTools.some(tool => hasGitHubWriteGrant(row.permissions as Page | undefined, tool));
  let installation = await find("/user/installations", "installations", row =>
    isGitHubInstallationId(row.id) && selected(row) &&
    (id === undefined ? (!requireIssueOnly || issueOnly(row)) && hasGrant(row) : row.id === id),
    id === undefined);
  if (!installation && id === undefined && requireIssueOnly) {
    installation = await find("/user/installations", "installations", selected);
  }
  if (!installation || !isGitHubInstallationId(installation.id)) {
    throw new Error("Install the Duya GitHub App on selected repositories before enabling writes.");
  }
  const permissions = installation.permissions as Page | undefined;
  if (requireIssueOnly && !issueOnly(installation)) {
    throw new Error("GitHub Issue-only pilot requires Issues write and no other write permissions.");
  }
  if (!hasGrant(installation) || target && !hasGitHubWriteGrant(permissions, target.tool, target.touchesWorkflow)) {
    throw new Error("This GitHub installation has not granted the required write permission.");
  }
  const repo = await find("/user/installations/" + installation.id + "/repositories", "repositories", row =>
    typeof row.full_name === "string" && (!target || githubRepository(row.full_name) === target.repository));
  if (!repo) throw new Error("GitHub has not granted access to this repository.");
  return installation.id;
}
