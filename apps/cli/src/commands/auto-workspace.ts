import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { defaultDataDir } from "@duya/client/host";
import { resolveAutoImage } from "./auto-image.js";
import type { EnvironmentBinding } from "@duya-ai/protocol";
import { registerAutoReview } from "./auto-review.js";
import { applySessionProfile } from "../tui/session-profile.js";

const exec = promisify(execFile);
const toolPath = "/usr/local/bin:/usr/bin:/bin";
const gitEnv = { PATH: toolPath, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };

async function ownedDirectory(dir: string): Promise<void> {
  await mkdir(dir, { mode: 0o700 }).catch(error => {
    if (error?.code !== "EEXIST") throw error;
  });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() ||
    (info.mode & 0o022) !== 0 || await realpath(dir) !== dir) {
    throw new Error("Auto workspace storage must be an owned directory without symlinks or shared write access.");
  }
}

export async function provisionAutoWorkspace(
  current: EnvironmentBinding,
  options: { home?: string; dataDir?: string; runtime?: string; image?: string } = {},
): Promise<EnvironmentBinding> {
  if (process.platform !== "linux" || current.environment.kind !== "local") {
    throw new Error("Start /new auto from a local Git workspace on Linux.");
  }
  const runtime = options.runtime ?? process.env.DUYA_AUTO_RUNTIME ?? "podman";
  if (runtime !== "podman" && runtime !== "docker") throw new Error("DUYA_AUTO_RUNTIME must be podman or docker.");
  const image = await resolveAutoImage(options.dataDir ?? defaultDataDir(), options.image ?? process.env.DUYA_AUTO_IMAGE);
  // Match the Kernel's local-only runtime environment. In particular, an
  // ambient DOCKER_HOST must not select a different image or daemon.
  const engineEnv = { PATH: toolPath, HOME: homedir(), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  await exec(runtime, ["image", "inspect", image], {
    env: engineEnv, timeout: 8000, maxBuffer: 1024 * 1024,
  }).catch(() => {
    throw new Error("The configured auto image is not available from the selected local container runtime.");
  });
  const source = current.workspace.cwd ?? current.workspace.roots[0]?.path;
  if (!source) throw new Error("No Git workspace is active.");
  const { stdout: top } = await exec("git", ["-C", source, "rev-parse", "--show-toplevel"], { env: gitEnv });
  const repository = await realpath(top.trim());
  const { stdout: hash } = await exec("git", ["-C", repository, "rev-parse", "--verify", "HEAD^{commit}"], { env: gitEnv });
  const revision = hash.trim();
  if (!/^[0-9a-f]{40,64}$/.test(revision)) throw new Error("Could not pin the source Git revision.");
  const dev = applySessionProfile(current, "dev");
  const dot = path.join(await realpath(options.home ?? homedir()), ".duya");
  const root = path.join(dot, "auto-workspaces");
  await ownedDirectory(dot);
  await ownedDirectory(root);
  const relative = path.relative(repository, root);
  if (relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))) {
    throw new Error("Auto workspace storage must be outside the source repository.");
  }
  const target = await mkdtemp(path.join(root, "auto-"));
  const archive = spawn("git", ["-C", repository, "archive", "--format=tar", revision], {
    env: gitEnv, stdio: ["ignore", "pipe", "ignore"],
  });
  const extract = spawn("tar", ["-x", "-f", "-", "--no-same-owner", "--no-same-permissions", "-C", target], {
    env: { PATH: toolPath, LANG: "C" }, stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    const [[gitCode], [tarCode]] = await Promise.all([
      once(archive, "exit"),
      once(extract, "exit"),
      pipeline(archive.stdout, extract.stdin),
    ]);
    if (gitCode !== 0 || tarCode !== 0) throw new Error("Could not export the committed Git snapshot.");
    try {
      await lstat(path.join(target, ".git"));
      throw new Error("An isolated workspace must not contain Git administration files.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await registerAutoReview(options.home ?? homedir(), target, repository, revision);
  } catch (error) {
    archive.kill();
    extract.kill();
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  return {
    ...dev,
    environment: { kind: "managed_container", id: path.basename(target), runtime, image },
    workspace: { roots: [{ path: target, mode: "read_write" }], cwd: target, alias: "/workspace" },
  };
}
