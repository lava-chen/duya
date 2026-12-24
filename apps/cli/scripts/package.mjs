import { constants, existsSync, globSync } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { readWorkspaces, repoRoot } from "../../../scripts/workspaces.mjs";
import { candidatePins, checkedCandidateSource, NATIVE_KERNEL_RECEIPT, verifyCandidateKernel } from "../../../scripts/native-kernel-candidate.mjs";
import { requireNativeKernelTarget } from "../../../scripts/native-kernel-target.mjs";

import { cliPackageLayout, findNodeLicense } from "./package-layout.mjs";
import { WINDOWS_BRIDGE, WINDOWS_RUNTIME_MANIFEST, verifyWindowsNativeBuild, verifyWindowsProviderRuntimeManifest, writeWindowsProviderRuntimeManifest } from "../../../scripts/windows-provider-package.mjs";

import {
  cliPackageProbePolicy, runCliPackageProbe, pinnedWindowsNode, verifyPackagedWindowsNode,
  pendingWindowsValidationReceipt, NATIVE_VALIDATION_RECEIPT,
} from "./package-probe-policy.mjs";

const { values: { output, kernel, "without-harnesses": withoutHarnesses, "windows-package-only": windowsPackageOnly, "posix-package-only": posixPackageOnly } } = parseArgs({ options: {
  output: { type: "string" },
  kernel: { type: "string" },
  "without-harnesses": { type: "boolean" },
  "windows-package-only": { type: "boolean" },
  "posix-package-only": { type: "boolean" },
} });
if (!output) throw new Error("Usage: npm run -w @duya/cli package -- --output <new-directory> [--kernel <binary>] [--windows-package-only | --posix-package-only]");
const windows = process.platform === "win32";
if (posixPackageOnly && (windowsPackageOnly || !["darwin", "linux"].includes(process.platform))) {
  throw new Error("--posix-package-only requires a native macOS or Linux packager and is exclusive");
}
const probePolicy = posixPackageOnly ? "posix-package-only" : cliPackageProbePolicy(windowsPackageOnly, process.platform, process.arch);
const nodePins = probePolicy === "windows-package-only" ? pinnedWindowsNode(process.env, process.version) : undefined;
const layout = cliPackageLayout(process.platform, process.arch);

const destination = path.resolve(process.env.INIT_CWD ?? process.cwd(), output);
const daemon = kernel
  ? path.resolve(process.env.INIT_CWD ?? process.cwd(), kernel)
  : path.join(repoRoot, "kernel/target/release", layout.daemon);
await access(daemon, windows ? constants.R_OK : constants.X_OK);
const target = { platform: process.platform, arch: process.arch, ...candidatePins() };
requireNativeKernelTarget(daemon, target.platform, target.arch);
const candidateMode = windows || posixPackageOnly || target.commit !== undefined || target.tree !== undefined;
if (candidateMode) {
  checkedCandidateSource(repoRoot, target);
  const staged = await verifyCandidateKernel(path.dirname(daemon), target);
  if (path.resolve(staged.binary) !== daemon) throw new Error("CLI candidate Kernel path does not match its receipt");
}
const nativeBuild = windows ? verifyWindowsNativeBuild(daemon, { architecture: target.arch, commit: target.commit }) : undefined;
if (windows) requireNativeKernelTarget(process.execPath, target.platform, target.arch);
await mkdir(path.dirname(destination), { recursive: true });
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
const staging = await mkdtemp(path.join(path.dirname(destination), ".duya-cli-"));

try {
  const app = path.join(staging, "app");
  const runtime = path.join(staging, "runtime");
  await mkdir(app);
  await mkdir(runtime);
  const nodeLicense = windows ? findNodeLicense(process.execPath, process.platform) : path.resolve(path.dirname(process.execPath), "../LICENSE");
  await copyFile(process.execPath, path.join(runtime, layout.node));
  await copyFile(nodeLicense, path.join(runtime, "NODE-LICENSE"));
  const packagedNode = { executable: path.join(runtime, layout.node), license: path.join(runtime, "NODE-LICENSE") };
  if (nodePins) await verifyPackagedWindowsNode(packagedNode, nodePins);
  const kernelProbe = runCliPackageProbe(probePolicy, "kernel", { daemon });
  await copyFile(daemon, path.join(runtime, layout.daemon));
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

  let providerFiles;
  if (nativeBuild) {
    const bridge = path.join(runtime, WINDOWS_BRIDGE);
    await copyFile(nativeBuild.bridge, bridge);
    providerFiles = { daemon: path.join(runtime, layout.daemon), bridge, node: packagedNode.executable,
      nodeLicense: packagedNode.license,
      worker: path.join(app, workspaces.get("@duya/client").directory, "dist", "host", "provider-worker.js") };
    writeWindowsProviderRuntimeManifest(path.join(runtime, WINDOWS_RUNTIME_MANIFEST), {
      architecture: target.arch, commit: target.commit, nativeManifest: nativeBuild.manifest, files: providerFiles,
    });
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
  await copyFile(path.join(repoRoot, cli.directory, layout.installer), path.join(staging, layout.installer));
  // The existing installer shim uses cli.cjs. Keep the shim stable while loading the ESM distribution.
  await writeFile(path.join(app, "cli.cjs"), `const { resolve } = require("node:path");
process.env.DUYA_KERNELD_BIN ||= resolve(__dirname, ${JSON.stringify("../runtime/" + layout.daemon)});
import("./apps/cli/dist/index.js").catch(error => {
  process.stderr.write(\`Duya could not load: \${error.message}\\n\`);
  process.exitCode = 1;
});
`);
  const cliProbe = runCliPackageProbe(probePolicy, "cli", {
    node: packagedNode.executable, cli: path.join(app, "cli.cjs"), cwd: staging, version: cli.manifest.version,
  });
  if (nodePins) {
    await verifyCandidateKernel(runtime, target);
    await verifyPackagedWindowsNode(packagedNode, nodePins);
    const runtimeManifest = verifyWindowsProviderRuntimeManifest(path.join(runtime, WINDOWS_RUNTIME_MANIFEST), {
      architecture: target.arch, commit: target.commit, files: providerFiles,
    });
    const pending = pendingWindowsValidationReceipt({
      target, version: cli.manifest.version, nodePins, runtimeManifest, kernelProbe, cliProbe,
    });
    await writeFile(path.join(staging, NATIVE_VALIDATION_RECEIPT), JSON.stringify(pending, null, 2) + "\n", { flag: "wx" });
  }
  if (posixPackageOnly) {
    if (kernelProbe.status !== "NOT_RUN" || cliProbe.status !== "NOT_RUN") throw new Error("Unexpected POSIX package-only probe result");
    await writeFile(path.join(staging, NATIVE_VALIDATION_RECEIPT), JSON.stringify({
      schema: 1, mode: "posix-package-only", status: "PENDING_NATIVE_VALIDATION",
      platform: target.platform, architecture: target.arch, sourceCommit: target.commit, sourceTree: target.tree,
      probes: { kernelVersion: "NOT_RUN", packagedCliVersion: "NOT_RUN" },
    }, null, 2) + "\n", { flag: "wx" });
  }
  if (candidateMode) checkedCandidateSource(repoRoot, target);
  await rename(staging, destination);
  console.log(`Packaged Duya CLI ${cli.manifest.version} to ${destination}`);
  if (nodePins) console.log("Windows native Kernel and CLI version probes are pending; package-only did not run product binaries.");
} finally {
  await rm(staging, { recursive: true, force: true });
}
