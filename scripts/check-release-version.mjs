#!/usr/bin/env node
/** Read-only version contract for unified Desktop and CLI release candidates. */
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const components = ["desktop", "cli"];
const phases = ["source", "artifact", "publish"];
const rootDir = fileURLToPath(new URL("..", import.meta.url));
const canonicalVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function requireCandidateVersion(value) {
  const match = typeof value === "string" && value.match(canonicalVersion);
  if (!match || match[0] !== value || match[4]?.split(".").some(part => /^0\d+$/.test(part))) {
    throw new Error("Expected an exact MAJOR.MINOR.PATCH candidate version, optionally with a canonical prerelease");
  }
  return value;
}

function regularFile(input, label) {
  const path = resolve(input);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size === 0) throw new Error(`${label} must be a nonempty regular file`);
  return path;
}

function sameVersion(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label} version must be ${expected}; found ${JSON.stringify(actual)}`);
}

export function checkSourceVersions(root, expected) {
  requireCandidateVersion(expected);
  for (const component of components) {
    const label = `apps/${component}/package.json`;
    const path = regularFile(join(root, label), label);
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    if (manifest.name !== `@duya/${component}`) throw new Error(`${label} has an unexpected package name`);
    sameVersion(manifest.version, expected, label);
  }
}

export function acceptedAssetNames(component, platform, arch, version) {
  requireCandidateVersion(version);
  if (!components.includes(component) || !["darwin", "linux", "win32"].includes(platform) ||
      !["x64", "arm64"].includes(arch)) {
    throw new Error("Expected an explicit component and native platform/architecture");
  }
  if (component === "cli") return [`duya-cli-${version}-${platform === "win32" ? "win" : platform}-${arch}.tar.gz`];
  if (platform === "win32") return [`DUYA.Setup.${version}.${arch}.exe`];
  if (platform === "darwin") return ["dmg", "zip"].map(extension => `DUYA-${version}-${arch}.${extension}`);
  const aliases = arch === "x64"
    ? { AppImage: ["x86_64"], deb: ["amd64"], rpm: ["x86_64"] }
    : { AppImage: ["aarch64", "arm64"], deb: ["arm64"], rpm: ["aarch64"] };
  return Object.entries(aliases).flatMap(([format, names]) => names.map(name => `DUYA-${version}-${name}.${format}`));
}

function output(binary, args) {
  return execFileSync(binary, args, { encoding: "utf8", timeout: 20_000, maxBuffer: 16_384 }).trim();
}

async function inspectArtifact(options) {
  const { component, platform, arch, version, resources } = options;
  const artifact = regularFile(options.artifact, "Release artifact");
  const accepted = acceptedAssetNames(component, platform, arch, version);
  const name = basename(artifact);
  if (!accepted.includes(name)) throw new Error(`Unexpected release asset name; expected one of ${accepted.join(", ")}`);
  if (component === "cli") {
    if (resources !== undefined) throw new Error("--resources is only for Desktop artifacts");
    // No file extraction into the host: inspect the one fixed archive member.
    sameVersion(output("tar", ["-xOf", artifact, "duya-cli/VERSION"]), version, "CLI archive VERSION");
  } else {
    if (!resources) throw new Error("Desktop artifact validation needs --resources from this exact installed/extracted asset");
    const archive = regularFile(join(resources, "app.asar"), "Installed Desktop app.asar");
    const { extractFile } = await import("@electron/asar");
    const manifest = JSON.parse(extractFile(archive, "package.json", false).toString("utf8"));
    if (manifest.name !== "@duya/desktop") throw new Error("Installed Desktop ASAR package name is unexpected");
    sameVersion(manifest.version, version, "Installed Desktop ASAR package.json");
    if (name.endsWith(".deb")) sameVersion(output("dpkg-deb", ["--field", artifact, "Version"]), version, "Debian package");
    if (name.endsWith(".rpm")) sameVersion(output("rpm", ["-qp", "--queryformat", "%{VERSION}", artifact]), version, "RPM package");
  }
  return name;
}

export async function checkReleaseVersion(options) {
  const { root = rootDir, phase, version, component, tag, artifact, resources, platform, arch } = options;
  if (!phases.includes(phase)) throw new Error("Expected --phase source, artifact, or publish");
  if (component !== undefined && !components.includes(component)) throw new Error("Expected --component desktop or cli");
  checkSourceVersions(root, version);
  if (tag !== undefined) {
    const expected = component && `${component}/v${version}`;
    if (!expected || tag !== expected) throw new Error(`Invalid release tag; expected ${expected ?? "an explicit --component and its tag"}`);
  } else if (phase === "publish") {
    throw new Error("Publish gate requires an explicit matching release tag");
  }
  if (phase === "source") {
    if ([artifact, resources, platform, arch].some(value => value !== undefined)) {
      throw new Error("Source gate does not validate artifact options; use --phase artifact or publish");
    }
    return { phase, version, ...(tag === undefined ? {} : { tag }) };
  }
  if (!component || !platform || !arch || !artifact) {
    throw new Error("Artifact/publish gate requires an explicit component, platform, architecture, and artifact");
  }
  const asset = await inspectArtifact(options);
  return { phase, version, component, platform, arch, asset, ...(tag === undefined ? {} : { tag }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries(
      ["phase", "version", "root", "component", "tag", "platform", "arch", "artifact", "resources"]
        .map(key => [key, { type: "string" }])), strict: true, allowPositionals: false });
    const checked = await checkReleaseVersion(values);
    console.log(JSON.stringify(checked));
  } catch (error) {
    console.error(`Release version check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
