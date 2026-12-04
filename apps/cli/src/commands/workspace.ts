import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execGit = promisify(execFile);

export async function provisionWorktree(repository: string, directory: string, revision = "HEAD"): Promise<string> {
  const target = path.resolve(repository, directory);
  const { stdout } = await execGit("git", ["-C", repository, "rev-parse", "--verify", "--end-of-options", revision + "^{commit}"]);
  const commit = stdout.trim();

  // Leave branch ownership with the caller and never overwrite an existing checkout.
  await execGit("git", ["-C", repository, "worktree", "add", "--detach", "--", target, commit]);
  return target;
}
