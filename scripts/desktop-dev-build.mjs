import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, globSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { readWorkspaces, repoRoot, workspaceClosure } from "./workspaces.mjs";

const desktop = "apps/desktop";
const slash = path => path.replaceAll("\\", "/");
const hash = value => createHash("sha256").update(value).digest("hex");
const windows = process.platform === "win32";
const kernelBinary = `kernel/target/debug/duya-kerneld${windows ? ".exe" : ""}`;
const dependencies = manifest => new Set(
  ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap(key => Object.keys(manifest[key] ?? {})),
);
const skip = path => /(?:^|\/)(?:node_modules|dist|dist-electron|target|coverage|__tests__)(?:\/|$)|\.(?:test|spec)\.[^/]+$|\.md$/i.test(path);
const kernelInput = path => /^kernel\/(?:Cargo\.(?:toml|lock)$|\.cargo\/|crates\/)/.test(path) && !skip(path);

// Persist only local build fingerprints. Runtime data and credentials are never inputs.
export function desktopDevPlan(root = repoRoot, env = process.env) {
  const workspaces = readWorkspaces(root);
  const selected = workspaceClosure(workspaces, ["@duya/desktop"]);
  const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    ...Array.from(selected.values(), item => item.directory), "kernel", "package.json", "package-lock.json",
    "scripts/desktop-dev-build.mjs", "scripts/workspaces.mjs", "scripts/workspace-public-sources.mjs",
  ], { cwd: root, maxBuffer: 8 * 1024 * 1024 }).toString().split("\0").filter(Boolean);
  const all = [...new Set(files)].sort();
  const watch = new Set([".", "scripts", desktop, "kernel"]);
  const read = path => {
    const file = join(root, path);
    if (!existsSync(file) || !statSync(file).isFile()) return null;
    watch.add(dirname(path));
    return [path, hash(readFileSync(file))];
  };
  const common = ["package.json", "package-lock.json", "scripts/desktop-dev-build.mjs", "scripts/workspaces.mjs"].map(read);
  const base = hash(JSON.stringify([common, process.version, process.platform, process.arch]));
  const keys = new Map();
  const steps = [];
  for (const [name, { directory, manifest }] of selected) {
    if (name === "@duya/desktop") continue;
    const noRuntimeEmit = name === "@duya/ui";
    const inputs = noRuntimeEmit ? [`${directory}/package.json`] : all.filter(path =>
      path.startsWith(`${directory}/`) && !skip(path) &&
      !path.startsWith(`${directory}/src/ui/`));
    const depKeys = [...dependencies(manifest)].filter(dep => keys.has(dep)).sort().map(dep => keys.get(dep));
    const key = hash(JSON.stringify([base, inputs.map(read), depKeys]));
    keys.set(name, key);
    if (!noRuntimeEmit && manifest.scripts?.build) {
      steps.push({ name, key, args: ["run", "-w", name, "build"], directory, outputDir: `${directory}/dist` });
    }
  }
  if (!env.DUYA_KERNEL_WS_URL && !env.DUYA_KERNELD_BIN && !env.DUYA_KERNEL_BIN) {
    const kernelKey = hash(JSON.stringify([process.platform, process.arch, env.RUSTFLAGS, env.CARGO_BUILD_TARGET,
      all.filter(kernelInput).map(read)]));
    steps.push({ name: "kernel", key: kernelKey, args: ["run", "kernel:build"], required: [kernelBinary] });
  }
  const electronInputs = all.filter(path => path.startsWith(`${desktop}/src/main/`) ||
    path.startsWith(`${desktop}/src/preload/`) || path.startsWith(`${desktop}/src/shared/`) ||
    path.startsWith(`${desktop}/live/`) || path === `${desktop}/scripts/build-workbench-electron.mjs` ||
    path === `${desktop}/package.json` || path === "scripts/workspace-public-sources.mjs");
  steps.push({ name: "electron", key: hash(JSON.stringify([base, [...keys], electronInputs.map(read)])),
    args: ["run", "-w", "@duya/desktop", "build:electron"], outputDir: `${desktop}/dist-electron`,
    required: ["main.cjs", "preload.cjs", "coding-isolated.gz", "reflect-worker.mjs"].map(file => `${desktop}/dist-electron/${file}`) });
  // Watch parents as well, so replacing a file or adding a source directory is detected.
  for (const path of [...watch]) for (let parent = dirname(path); !watch.has(parent); parent = dirname(parent)) watch.add(parent);
  return { steps, watch };
}

function outputFiles(root, step) {
  return [...new Set([...(step.required ?? []), ...(step.outputDir
    ? globSync("**/*", { cwd: join(root, step.outputDir), withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => slash(relative(root, join(entry.parentPath, entry.name))))
    : [])])].sort();
}

function run(args, root) {
  return new Promise((resolve, reject) => {
    const child = windows
      ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "npm", ...args], { cwd: root, stdio: "inherit" })
      : spawn("npm", args, { cwd: root, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`npm ${args.join(" ")} failed (${code ?? signal})`)));
  });
}

export async function prepareDesktopDev({ root = repoRoot, env = process.env, runStep = run, plan = desktopDevPlan(root, env) } = {}) {
  const cache = join(root, ".cache/desktop-dev");
  const stateFile = join(cache, "builds.json");
  let state = {};
  try { state = JSON.parse(readFileSync(stateFile, "utf8")); } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) state = {};
  const stamp = path => {
    try {
      const stat = statSync(join(root, path));
      return stat.isFile() ? [stat.size, stat.mtimeMs] : null;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  const changed = [];
  for (const step of plan.steps) {
    const old = state?.[step.name];
    const previous = Array.isArray(old?.outputs) && old.outputs.every(row => Array.isArray(row) && typeof row[0] === "string") ? old.outputs : [];
    const actual = previous.map(([path]) => stamp(path));
    const missing = actual.includes(null);
    if (old?.key === step.key && previous.length && !missing
      && previous.every(([, size, mtime], i) => size === actual[i][0] && mtime === actual[i][1])) continue;
    // TypeScript's incremental state cannot recreate a manually deleted output on every version.
    if (missing && step.directory) {
      for (const file of globSync(["*.tsbuildinfo", "dist/**/*.tsbuildinfo"], { cwd: join(root, step.directory) })) {
        rmSync(join(root, step.directory, file), { force: true });
      }
    }
    // Never leave a previous success receipt after an interrupted or failed rebuild.
    delete state[step.name];
    const persist = () => {
      mkdirSync(cache, { recursive: true });
      const temporary = `${stateFile}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      renameSync(temporary, stateFile);
    };
    persist();
    console.log(`[desktop-dev] build ${step.name}`);
    await runStep(step.args, root);
    const outputs = outputFiles(root, step);
    if (!outputs.length || outputs.some(path => !existsSync(join(root, path)))) {
      throw new Error(`Desktop dev build did not create the expected ${step.name} outputs`);
    }
    state[step.name] = { key: step.key, outputs: outputs.map(path => [path, ...stamp(path)]) };
    persist();
    changed.push(step.name);
  }
  return { changed, watch: plan.watch };
}
