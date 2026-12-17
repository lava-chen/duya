import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { connectWsClient } from "@duya-ai/client-sdk/ws";
import type { ActorRecord } from "@duya-ai/protocol";
import type { WorkspaceReviewList } from "@duya/plugin/session";

const exec = promisify(execFile);
const repoPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function githubRepository(remote: string): string | undefined {
  const ssh = /^git@github\.com:([^\s]+)$/u.exec(remote);
  const url = ssh ? undefined : URL.parse(remote);
  const path = ssh?.[1] ?? (url?.hostname === "github.com" && !url.password && !url.port && !url.search && !url.hash &&
    (url.protocol === "https:" && !url.username || url.protocol === "ssh:" && url.username === "git") ? url.pathname.slice(1) : "");
  const name = path.replace(/\.git$/iu, "");
  return repoPattern.test(name) && !name.endsWith("/.") && !name.endsWith("/..") ? name.toLowerCase() : undefined;
}

const lineCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export function githubPullRequest(repo: string, raw: unknown) {
  const row = object(raw);
  if (!repoPattern.test(repo) || typeof row.number !== "number" || !Number.isSafeInteger(row.number) || row.number < 1) return;
  if (row.state !== "open" && row.state !== "closed") return;
  const updatedAt = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
  return {
    repo, number: row.number, title: typeof row.title === "string" ? row.title.slice(0, 240) : "",
    state: row.merged === true || typeof row.merged_at === "string" ? "merged" : row.state === "closed" ? "closed" : row.draft === true ? "draft" : "open",
    url: `https://github.com/${repo}/pull/${row.number}`,
    ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
    ...(lineCount(row.additions) && lineCount(row.deletions) ? { additions: row.additions, deletions: row.deletions } : {}),
  };
}

export async function describePull(repo: string, raw: unknown) {
  const pull = githubPullRequest(repo, raw);
  const sha = object(object(raw).head).sha;
  if (!pull || pull.state !== "open" || typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) return pull;
  try {
    const data = object(await githubGet(`repos/${repo}/commits/${sha}/check-runs?per_page=30`));
    if (!Array.isArray(data.check_runs)) return pull;
    const runs = data.check_runs.map(object);
    const failing = runs.some(run => ["failure", "timed_out", "action_required", "startup_failure"].includes(String(run.conclusion)));
    return failing ? { ...pull, checks: "failing" as const } : pull;
  } catch { return pull; } // Inability to see CI does not make the PR unknown.
}

const gitEnv = () => ({ PATH: process.env.PATH, LANG: "C", HOME: process.env.HOME,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" });
async function headCommit(dotgit: string) {
  try {
    const { stdout } = await exec("git", [`--git-dir=${dotgit}`, "rev-parse", "--verify", "HEAD"],
      { env: gitEnv(), maxBuffer: 4096, timeout: 1700 });
    const hash = stdout.trim();
    return /^[0-9a-f]{40}$/iu.test(hash) ? hash : undefined;
  } catch { return; }
}
export async function repoFromConfig(config: string, name: "origin" | "upstream") {
  try {
    const { stdout } = await exec("git", ["config", "--no-includes", "--file", config, "--get", `remote.${name}.url`],
      { env: gitEnv(), maxBuffer: 8192, timeout: 1700 });
    return githubRepository(stdout.trim());
  } catch { return; }
}
async function githubApi(args: string[]) {
  const { stdout } = await exec("gh", ["api", "--hostname", "github.com", ...args], {
    cwd: process.env.HOME ?? "/", env: { PATH: process.env.PATH, HOME: process.env.HOME, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" }, maxBuffer: 2 * 1024 * 1024, timeout: 6500,
  });
  return JSON.parse(stdout) as unknown;
}
export async function githubGet(endpoint: string) {
  return githubApi(["--method", "GET", endpoint]);
}
export async function githubReviewQueue(repo: string, number: number) {
  if (!repoPattern.test(repo) || !Number.isInteger(number) || number < 1 || number > 2147483647) return;
  const [owner, name] = repo.split("/");
  const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){nameWithOwner pullRequest(number:$number){number state isDraft reviewDecision autoMergeRequest{enabledAt} mergeQueueEntry{id}}}}";
  const result = await githubApi(["graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]);
  return githubReviewState(repo, number, result);
}
export function githubReviewState(repo: string, number: number, value: unknown) {
  const result = object(value);
  const repository = object(object(result.data).repository);
  if (result.errors || typeof repository.nameWithOwner !== "string" || repository.nameWithOwner.toLowerCase() !== repo) return;
  const pull = object(repository.pullRequest);
  if (pull.number !== number || pull.state !== "OPEN" || pull.isDraft !== false) return;
  if (typeof object(pull.mergeQueueEntry).id === "string" ||
      (pull.reviewDecision === "APPROVED" && typeof object(pull.autoMergeRequest).enabledAt === "string")) return "landing";
  if (pull.reviewDecision === "REVIEW_REQUIRED") return "review";
}

type LocalEndpoint = () => Promise<{ wsUrl: string; token: string; localConnectorHost?: boolean }>;
function contains(root: string, path: string) {
  const rel = relative(root, path);
  return !rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}
async function revealableDirectory(actor: ActorRecord, protocol: string, dataRoot: string) {
  const root = actor.environment?.workspace.roots[0]?.path;
  if (object(actor.metadata).protocol !== protocol || actor.parent_actor_id ||
      actor.environment?.environment.kind !== "local" || !root || !isAbsolute(root)) return;
  try {
    const [canonical, privateRoot, stat] = await Promise.all([realpath(root), realpath(dataRoot), lstat(root)]);
    if (canonical === root && stat.isDirectory() && !contains(privateRoot, root) && !contains(root, privateRoot)) return root;
  } catch { /* A missing or moved root is not a file-manager destination. */ }
}

/** Open only the root read from the live Actor, never a renderer-supplied path. */
export function desktopCodingOpenFolder(endpoint: LocalEndpoint, protocol: string, dataRoot: () => string,
  openPath: (folder: string) => Promise<string>) {
  return async (payload: unknown) => {
    const id = object(payload).id;
    if (typeof id !== "string" || !/^act_[a-z0-9]{12,50}$/i.test(id)) throw new Error("Invalid Coding session.");
    const local = await endpoint();
    if (!local.localConnectorHost) throw new Error("Only a local workspace folder can be opened.");
    const client = await connectWsClient(local.wsUrl, { token: local.token });
    try {
      const { actor } = await client.actors.get(id);
      const directory = await revealableDirectory(actor, protocol, dataRoot());
      if (!directory || await openPath(directory)) throw new Error("The workspace folder could not be opened.");
    } finally { client.close(); }
  };
}
export function desktopCodingGit(endpoint: LocalEndpoint, protocol: string, dataRoot?: () => string) {
  const inFlight = new Map<string, Promise<unknown>>();
  return async (payload: unknown) => {
    const args = object(payload);
    const id = args.id, withPrs = args.pullRequests === true;
    if (typeof id !== "string" || !/^act_[a-z0-9]{12,50}$/i.test(id)) throw new Error("Invalid Coding session.");
    const key = id + ":" + Number(withPrs);
    const pending = inFlight.get(key);
    if (pending) return pending;
    if (inFlight.size >= 6) return;
    const query = (async () => {
      const local = await endpoint();
      if (!local.localConnectorHost) return;
      const client = await connectWsClient(local.wsUrl, { token: local.token });
      let review: WorkspaceReviewList, root: string, canRevealWorkspace = false;
      try {
        const { actor } = await client.actors.get(id);
        if (object(actor.metadata).protocol !== protocol || actor.parent_actor_id ||
          actor.environment?.environment.kind !== "local") return;
        const path = actor.environment.workspace.roots[0]?.path;
        if (!path) return;
        root = await realpath(path);
        canRevealWorkspace = Boolean(dataRoot && await revealableDirectory(actor, protocol, dataRoot()));
        // Use the existing Kernel review API, not Git commands that could invoke workspace filters or hooks.
        review = await client.call<WorkspaceReviewList>("workspace.review.list", { actor_id: id });
      } finally { client.close(); }
      const summary = { canRevealWorkspace, git: review.isGitRepo, branch: review.branch ?? null, count: review.files.length,
        truncated: review.truncated ?? false, added: review.files.reduce((n, f) => n + (f.additions ?? 0), 0),
        removed: review.files.reduce((n, f) => n + (f.removals ?? 0), 0) };
      if (!withPrs || !review.isGitRepo) return summary;
      const dotgit = join(root, ".git"), config = join(dotgit, "config");
      // Do not follow a symlink or worktree pointer to a different repository's config.
      if (!(await lstat(dotgit)).isDirectory() || !(await lstat(config)).isFile() || await realpath(config) !== config)
        return { ...summary, prStatus: "unavailable" };
      const [origin, upstream, headSha] = await Promise.all([repoFromConfig(config, "origin"), repoFromConfig(config, "upstream"), headCommit(dotgit)]);
      const repos = [...new Set([upstream, origin].filter((repo): repo is string => Boolean(repo)))];
      if (!repos.length) return { ...summary, prStatus: "no-remote" };
      const known = (Array.isArray(args.known) ? args.known.slice(0, 6) : []).flatMap(raw => {
        const item = object(raw);
        return typeof item.repo === "string" && repos.includes(item.repo) && typeof item.number === "number" &&
          Number.isSafeInteger(item.number) && item.number > 0 ? [{ repo: item.repo, number: item.number }] : [];
      });
      const queries = known.map(async (item, index) => {
        const raw = await githubGet(`repos/${item.repo}/pulls/${item.number}`);
        return index === 0 ? describePull(item.repo, raw) : githubPullRequest(item.repo, raw);
      });
      if (origin && review.branch && review.branch !== "HEAD" && !["main", "master"].includes(review.branch) && review.branch.length <= 250) {
        const head = encodeURIComponent(`${origin.split("/")[0]}:${review.branch}`);
        for (const repo of repos) queries.push(githubGet(`repos/${repo}/pulls?state=all&head=${head}&per_page=12`)
          .then(raw => Array.isArray(raw) ? raw.find(item => {
            const row = object(item);
            const sourceRepo = object(object(row.head).repo).full_name;
            return !known.some(pr => pr.repo === repo && pr.number === row.number) &&
              (row.state === "open" || (headSha && object(row.head).sha === headSha)) &&
              typeof sourceRepo === "string" && sourceRepo.toLowerCase() === origin;
          }) : undefined).then(raw => describePull(repo, raw)));
      }
      const results = await Promise.allSettled(queries);
      const pulls = results.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
      const first = pulls[0];
      // List responses lack PR totals. Fetch details only for the first visible PR if needed.
      if (first && first.additions === undefined) {
        try {
          const detail = githubPullRequest(first.repo, await githubGet(`repos/${first.repo}/pulls/${first.number}`));
          if (detail?.number === first.number && detail.additions !== undefined) pulls[0] = { ...first, additions: detail.additions, deletions: detail.deletions };
        } catch { /* Keep the PR link and omit unknown statistics. */ }
      }
      return { ...summary, repository: origin ?? upstream, prStatus: results.some(result => result.status === "rejected") ? "unavailable" : "loaded", pulls };
    })();
    inFlight.set(key, query);
    try { return await query; } finally { inFlight.delete(key); }
  };
}
