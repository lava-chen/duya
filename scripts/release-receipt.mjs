#!/usr/bin/env node
/** Pin the bytes of a single platform/architecture candidate. Never publishes or grants native acceptance. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { acceptedAssetNames, requireCandidateVersion } from "./check-release-version.mjs";

const SCHEMA = "duya-release-receipt/v1";
const assurance = "artifact-integrity-only";
const checksumsName = "SHA256SUMS";
const genericName = "release-receipt.json";
const sha256 = /^[a-f0-9]{64}$/;
const maximumMetadataBytes = 128 * 1024;

function require(condition, message) {
  if (!condition) throw new Error(message);
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function readStable(path, read) {
  const initial = await lstat(path, { bigint: true });
  require(initial.isFile() && !initial.isSymbolicLink(), "Expected a regular, non-symlink artifact: " + path);
  // O_NOFOLLOW may not exist on Windows. Pre/open/post identity checks apply on every platform.
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    require(sameFile(initial, await handle.stat({ bigint: true })), "Artifact changed while opening: " + path);
    const value = await read(handle, initial);
    require(sameFile(initial, await handle.stat({ bigint: true })) &&
      sameFile(initial, await lstat(path, { bigint: true })), "Artifact changed while reading: " + path);
    return value;
  } finally {
    await handle.close();
  }
}

async function readMetadata(path) {
  return readStable(path, async (file, stat) => {
    require(stat.size > 0n && stat.size <= BigInt(maximumMetadataBytes), "Invalid receipt/checksum metadata size");
    // Bound the read even if another process grows the file after the stat.
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, offset);
      require(result.bytesRead > 0, "Metadata was truncated during reading");
      offset += result.bytesRead;
    }
    return bytes;
  });
}

async function measureArtifact(path) {
  return readStable(path, async (file, stat) => {
    require(stat.size > 0n && stat.size <= BigInt(Number.MAX_SAFE_INTEGER), "Invalid artifact size: " + path);
    const digest = createHash("sha256");
    let bytes = 0;
    for await (const block of file.createReadStream({ autoClose: false, start: 0, end: Number(stat.size) - 1 })) {
      bytes += block.length;
      digest.update(block);
    }
    require(BigInt(bytes) === stat.size, "Artifact was truncated during reading: " + path);
    return { size: bytes, sha256: digest.digest("hex") };
  });
}

function scope(options) {
  const { commit, platform, arch: architecture, client, version } = options;
  require(typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit) && commit.length === 40,
    "Pass the exact 40-character Git commit from the trusted workflow");
  requireCandidateVersion(version);
  require(["desktop", "cli", "both"].includes(client), "Pass --client desktop, cli, or both");
  const targets = client === "both" ? ["desktop", "cli"] : [client];
  for (const target of targets) acceptedAssetNames(target, platform, architecture, version);
  return { commit, platform, architecture, client, version, targets };
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function inventory(s, names) {
  const result = new Map();
  const expected = new Set();
  for (const client of s.targets) {
    const accepted = acceptedAssetNames(client, s.platform, s.architecture, s.version);
    for (const filename of accepted) expected.add(`${client}:${extname(filename)}`);
    for (const name of names) {
      if (!accepted.includes(name)) continue;
      const format = `${client}:${extname(name)}`;
      require(expected.delete(format), "Multiple artifacts for " + format);
      result.set(name, client);
    }
  }
  require(!expected.size, "Missing artifact formats: " + [...expected].join(", "));
  require(result.size === names.length, "Unexpected file in dedicated candidate directory");
  return result;
}

async function directory(dir) {
  require(dir, "Pass the dedicated candidate --dir");
  const resolved = resolve(dir);
  const stat = await lstat(resolved);
  require(stat.isDirectory() && !stat.isSymbolicLink(), "Candidate directory must not be a symlink");
  return { dir: resolved, files: await readdir(resolved) };
}

function sumsText(rows) {
  return rows.map(row => `${row.sha256}  ${row.name}\n`).join("");
}

function assertChecksums(text, artifacts) {
  const values = new Map();
  const expected = new Map(artifacts.map(row => [row.name, row.sha256]));
  for (const line of text.trimEnd().split(/\r?\n/)) {
    // The basename parser permits the x86_64 separator; exact membership
    // in the scoped receipt inventory still controls the accepted names.
    const match = /^([a-f0-9]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(line);
    require(match && expected.has(match[2]) && !values.has(match[2]), "Invalid or duplicate SHA256SUMS row");
    const [, digest, name] = match;
    require(digest === expected.get(name), "SHA256SUMS and receipt disagree: " + name);
    values.set(name, digest);
  }
  require(values.size === expected.size, "SHA256SUMS does not cover the precise receipt inventory");
}

function fingerprint(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function createReceipt(options) {
  const s = scope(options);
  require(!options.linuxManifest && !options.receiptSha256, "Create does not accept verify-only options");
  const { dir, files } = await directory(options.dir);
  const clients = inventory(s, files);
  const artifacts = [];
  for (const name of files.sort()) artifacts.push({ client: clients.get(name), name, ...await measureArtifact(join(dir, name)) });
  const receipt = { schema: SCHEMA, assurance, commit: s.commit, version: s.version, platform: s.platform,
    architecture: s.architecture, client: s.client, artifacts };
  const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + "\n", "utf8");
  const checksumPath = join(dir, checksumsName);
  await writeFile(checksumPath, sumsText(artifacts), { flag: "wx" });
  try {
    await writeFile(join(dir, genericName), bytes, { flag: "wx" });
  } catch (error) {
    // Preserve never-overwrite semantics for any existing receipt.
    await unlink(checksumPath);
    throw error;
  }
  return { receipt: genericName, receiptSha256: fingerprint(bytes), artifactCount: artifacts.length, assurance };
}

function normalizeReceipt(document, s, legacy) {
  if (legacy) {
    require(s.platform === "linux" && s.client === "both", "Linux inspection manifests cover both clients together");
    require(document.level === "static-artifact-parity-only", "Not an existing Linux artifact-parity manifest");
  } else {
    require(exactKeys(document, ["schema", "assurance", "commit", "version", "platform", "architecture", "client", "artifacts"]) &&
      document.schema === SCHEMA && document.assurance === assurance && document.client === s.client, "Invalid release receipt schema or client");
  }
  for (const key of ["commit", "platform", "architecture", "version"]) {
    require(document[key] === s[key], "Release receipt scope mismatch: " + key);
  }
  require(Array.isArray(document.artifacts) && document.artifacts.length > 0 && document.artifacts.length <= 4,
    "Invalid release receipt inventory length");
  // Use the same exact scoped allowlist as directory inventory, including the
  // package tools' x86_64 spelling for Linux x64 RPM and AppImage.
  const allowedNames = new Set(s.targets.flatMap(
    target => acceptedAssetNames(target, s.platform, s.architecture, s.version)));
  return document.artifacts.map(item => {
    require(item && (legacy || exactKeys(item, ["client", "name", "sha256", "size"])) &&
      allowedNames.has(item.name) &&
      Number.isSafeInteger(item.size) && item.size > 0 && typeof item.sha256 === "string" &&
      item.sha256.length === 64 && sha256.test(item.sha256), "Invalid artifact receipt row");
    let client = item.client;
    if (legacy) {
      require(["AppImage", "deb", "rpm", "cli"].includes(item.format), "Invalid Linux inspection format");
      client = item.format === "cli" ? "cli" : "desktop";
      require(item.format === "cli" ? item.name.endsWith(".tar.gz") : extname(item.name) === "." + item.format,
        "Linux inspection receipt format disagrees with name");
    }
    return { client, name: item.name, size: item.size, sha256: item.sha256 };
  });
}

export async function verifyReceipt(options) {
  const s = scope(options);
  require(typeof options.receiptSha256 === "string" && options.receiptSha256.length === 64 && sha256.test(options.receiptSha256),
    "Pass a receipt SHA-256 pinned separately by the trusted producer");
  const { dir, files } = await directory(options.dir);
  const legacy = Boolean(options.linuxManifest);
  const receiptName = legacy ? `linux-${s.architecture}-manifest.json` : genericName;
  const bytes = await readMetadata(join(dir, receiptName));
  const receivedFingerprint = fingerprint(bytes);
  require(receivedFingerprint === options.receiptSha256, "Receipt does not match the separately pinned SHA-256");
  const artifacts = normalizeReceipt(JSON.parse(bytes.toString("utf8")), s, legacy);
  const assets = files.filter(name => name !== receiptName && name !== checksumsName);
  const clients = inventory(s, assets);
  require(artifacts.length === assets.length && new Set(artifacts.map(row => row.name)).size === assets.length,
    "Receipt inventory is missing or duplicates assets");
  assertChecksums((await readMetadata(join(dir, checksumsName))).toString("utf8"), artifacts);
  for (const row of artifacts) {
    require(clients.get(row.name) === row.client, "Receipt artifact has wrong client or name: " + row.name);
    const actual = await measureArtifact(join(dir, row.name));
    require(actual.size === row.size && actual.sha256 === row.sha256, "Artifact bytes changed: " + row.name);
  }
  return { receipt: receiptName, receiptSha256: receivedFingerprint, artifactCount: artifacts.length, assurance };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [action, ...args] = process.argv.slice(2);
    require(["create", "verify"].includes(action), "Expected create or verify");
    const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: {
      ...Object.fromEntries(["dir", "commit", "platform", "arch", "client", "version", "receipt-sha256"]
        .map(key => [key, { type: "string" }])),
      "linux-manifest": { type: "boolean" },
    } });
    const options = { ...values, receiptSha256: values["receipt-sha256"], linuxManifest: values["linux-manifest"] };
    const result = await (action === "create" ? createReceipt(options) : verifyReceipt(options));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(`Release artifact receipt failed: ${error.message}`);
    process.exitCode = 1;
  }
}
