import { githubRepository, type GitHubWriteTool } from "./github-write-policy.js";

export const isGitHubInstallationId = (id: unknown): id is number =>
  typeof id === "number" && Number.isSafeInteger(id) && id > 0;

type Page = Record<string, unknown>;

/** Check GitHub's current user-and-installation intersection, never OAuth callback claims. */
export async function verifyGitHubInstallation(
  fetcher: typeof fetch, token: string, slug: string, id: number, signal?: AbortSignal,
  target?: { repository: string; tool: GitHubWriteTool },
): Promise<void> {
  const deadline = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
  async function find(path: string, collection: string, match: (entry: Page) => boolean): Promise<Page | undefined> {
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
      const found = rows.find(entry => entry && typeof entry === "object" && match(entry));
      if (found) return found;
      if (!response.headers.get("link")?.includes('rel="next"')) return undefined;
    }
    throw new Error("GitHub installation verification exceeded its page limit.");
  }
  const installation = await find("/user/installations", "installations", row => row.id === id && row.app_slug === slug);
  if (!installation || installation.suspended_at !== null || installation.repository_selection !== "selected") {
    throw new Error("Install the Duya GitHub App on selected repositories before enabling writes.");
  }
  const permissions = installation.permissions as Page | undefined;
  if (target && (target.tool === "create_pull_request" ? permissions?.pull_requests !== "write" :
    target.tool === "issue_write" ? permissions?.issues !== "write" :
    permissions?.issues !== "write" && permissions?.pull_requests !== "write")) {
    throw new Error("This GitHub installation has not granted the required write permission.");
  }
  const repo = await find("/user/installations/" + id + "/repositories", "repositories", row =>
    typeof row.full_name === "string" && (!target || githubRepository(row.full_name) === target.repository));
  if (!repo) throw new Error("GitHub has not granted access to this repository.");
}
