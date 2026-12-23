import { constants, existsSync, globSync } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { readWorkspaces, repoRoot } from "../../../scripts/workspaces.mjs";
import { candidatePins, checkedCandidateSource, NATIVE_KERNEL_RECEIPT, verifyCandidateKernel } from "../../../scripts/native-kernel-candidate.mjs";
import { requireNativeKernelTarget } from "../../../scripts/native-kernel-target.mjs";

const { values: { output, kernel, "without-harnesses": withoutHarnesses } } = parseArgs({ options: {
  output: { type: "string" },
  kernel: { type: "string" },
  "without-harnesses": { type: "boolean" },
} });
if (!output) throw new Error("Usage: npm run -w @duya/cli package -- --output <new-directory> [--kernel <binary>]");
if (!["linux", "darwin"].includes(process.platform)) {
  throw new Error("This Kernel-native CLI packager supports Unix targets (Linux/macOS).");
}

const destination = path.resolve(process.env.INIT_CWD ?? process.cwd(), output);
const daemon = kernel
  ? path.resolve(process.env.INIT_CWD ?? process.cwd(), kernel)
  : path.join(repoRoot, "kernel/target/release/duya-kerneld");
await access(daemon, constants.X_OK);
const target = { platform: process.platform, arch: process.arch, ...candidatePins() };
requireNativeKernelTarget(daemon, target.platform, target.arch);
const candidateMode = target.commit !== undefined || target.tree !== undefined;
if (candidateMode) {
  checkedCandidateSource(repoRoot, target);
  const staged = await verifyCandidateKernel(path.dirname(daemon), target);
  if (path.resolve(staged.binary) !== daemon) throw new Error("CLI candidate Kernel path does not match its receipt");
}
await mkdir(path.dirname(destination), { recursive: true });
const staging = await mkdtemp(path.join(path.dirname(destination), ".duya-cli-"));
const workspaces = readWorkspaces();
const cli = workspaces.get("@duya/cli");
const excludedHarnessPackages = new Set(withoutHarnesses ? cli.manifest.duya?.bundledPlugins : []);
const runtimeWorkspaces = new Set();
function visit(name) {
  if (runtimeWorkspaces.has(name) || excludedHarnessPackages.has(name) || !workspaces.has(name)) return;
  runtimeWorkspaces.add(name);
  const { manifest } = workspaces.get(name);
  for (const deps of [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
    for (const dependency of Object.keys(deps ?? {})) visit(dependency);
  }
}
visit("@duya/cli");

try {
  const app = path.join(staging, "app");
  const runtime = path.join(staging, "runtime");
  await mkdir(app);
  await mkdir(runtime);
  const nodeLicense = path.resolve(path.dirname(process.execPath), "../LICENSE");
  await copyFile(process.execPath, path.join(runtime, "node"));
  await copyFile(nodeLicense, path.join(runtime, "NODE-LICENSE"));
  const kernelProbe = spawnSync(daemon, ["--version"], { encoding: "utf8" });
  if (kernelProbe.status !== 0 || !kernelProbe.stdout?.startsWith("duya-kerneld ")) {
    throw new Error(`Invalid Kernel binary: ${kernelProbe.error ?? kernelProbe.stderr ?? daemon}`);
  }
  await copyFile(daemon, path.join(runtime, "duya-kerneld"));
  if (candidateMode) {
    await copyFile(path.join(path.dirname(daemon), NATIVE_KERNEL_RECEIPT), path.join(runtime, NATIVE_KERNEL_RECEIPT));
    await verifyCandidateKernel(runtime, target);
  }
  for (const file of ["package.json", "package-lock.json", "LICENSE"]) {
    await copyFile(path.join(repoRoot, file), path.join(app, file));
  }
  // Keep the lockfile's workspace graph intact, but ship only the CLI's built workspace closure.
  for (const [name, { directory, manifest }] of workspaces) {
    const source = path.join(repoRoot, directory);
    const target = path.join(app, directory);
    await mkdir(target, { recursive: true });
    await copyFile(path.join(source, "package.json"), path.join(target, "package.json"));
    if (!runtimeWorkspaces.has(name)) continue;
    if (existsSync(path.join(source, "dist"))) {
      await cp(path.join(source, "dist"), path.join(target, "dist"), { recursive: true });
    }
    // The SDKs export checked-in .mjs and generated protocol assets, not their dist copies.
    for (const relative of globSync(manifest.files ?? [], { cwd: source })) {
      if (relative === "dist" || relative.startsWith(`dist${path.sep}`)) continue;
      const file = path.join(target, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await cp(path.join(source, relative), file, { recursive: true });
    }
  }

  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run this script through npm run package.");
  const install = spawnSync(process.execPath, [npm, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund",
    ...[...runtimeWorkspaces].flatMap(name => ["--workspace", name])], { cwd: app, stdio: "inherit" });
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error(`Installing locked CLI runtime dependencies failed (${install.status ?? install.signal}).`);

  if (withoutHarnesses) {
    const { dependencies, duya, ...manifest } = cli.manifest;
    const { defaultHarness: _defaultHarness, ...distribution } = duya;
    await writeFile(path.join(app, cli.directory, "package.json"), JSON.stringify({
      ...manifest,
      dependencies: Object.fromEntries(Object.entries(dependencies).filter(([name]) => !excludedHarnessPackages.has(name))),
      duya: { ...distribution, bundledPlugins: [] },
    }, null, 2) + "\n");
    for (const name of excludedHarnessPackages) {
      await rm(path.join(app, "node_modules", name), { force: true });
      await rm(path.join(app, workspaces.get(name).directory), { recursive: true, force: true });
    }
  }

  await writeFile(path.join(staging, "VERSION"), `${cli.manifest.version}\n`);
  await copyFile(path.join(repoRoot, cli.directory, "install.sh"), path.join(staging, "install.sh"));
  // The existing installer shim uses cli.cjs. Keep the shim stable while loading the ESM distribution.
  await writeFile(path.join(app, "cli.cjs"), `const { resolve } = require("node:path");
process.env.DUYA_KERNELD_BIN ||= resolve(__dirname, "../runtime/duya-kerneld");
import("./apps/cli/dist/index.js").catch(error => {
  process.stderr.write(\`Duya could not load: \${error.message}\\n\`);
  process.exitCode = 1;
});
`);
  const probe = spawnSync(path.join(runtime, "node"), [path.join(app, "cli.cjs"), "--version"], {
    cwd: staging, encoding: "utf8",
  });
  if (probe.status !== 0 || probe.stdout?.trim() !== `Duya ${cli.manifest.version}`) {
    throw new Error(`Packaged CLI failed its version check: ${probe.error ?? probe.stderr}`);
  }
  if (candidateMode) checkedCandidateSource(repoRoot, target);
  await rename(staging, destination);
  console.log(`Packaged Duya CLI ${cli.manifest.version} to ${destination}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
