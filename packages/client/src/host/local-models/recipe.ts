// Marketplace metadata is an untrusted description, not permission to download or run.
export interface ArtifactIdentity {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ModelRecipeV1 {
  readonly kind: "model-recipe";
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly author: string;
  readonly license: string;
  readonly source: { readonly repository: string; readonly revision: string };
  readonly weights: ArtifactIdentity & { readonly format: "gguf" };
  readonly runtime: { readonly id: string; readonly version: string };
  readonly capability: {
    readonly modelId: string;
    readonly contextLimit: number;
    readonly tools: boolean;
    readonly reasoning: boolean;
  };
}

export interface RuntimePackageV1 {
  readonly kind: "model-runtime";
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly target: {
    readonly os: "linux" | "macos" | "windows";
    readonly arch: "x64" | "arm64";
    readonly accelerator: "cpu" | "cuda" | "rocm" | "metal" | "vulkan";
  };
  readonly distribution: { readonly url: string; readonly artifact: ArtifactIdentity };
  // Only trusted Host implementations can map a preset to argv and a health check.
  readonly launchPreset: "llama-server" | "strata";
  readonly executable: string;
}

export interface InstalledModelInstanceV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly recipe: { readonly id: string; readonly version: string; readonly digest: string };
  readonly runtime: { readonly id: string; readonly version: string; readonly digest: string };
  readonly weightSha256: string;
  readonly profileId: string;
  readonly routeId: string;
  readonly contextSize: number;
}

function object(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an object");
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw new Error("Expected a data object");
  if (Object.keys(input).length !== fields.length
    || !fields.every(key => Object.hasOwn(input, key))) throw new Error("Unexpected or missing manifest fields");
  return input as Record<string, unknown>;
}

function string(input: unknown, pattern: RegExp): string {
  if (typeof input !== "string" || !pattern.test(input)) throw new Error("Invalid manifest string");
  return input;
}

const id = /^[a-z0-9][a-z0-9-]{0,79}$/;
const version = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-[0-9A-Za-z][0-9A-Za-z.-]{0,63})?$/;
const path = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}){0,7}$/;
const sha256 = /^[0-9a-f]{64}$/;
const label = /^[^\x00-\x1f\x7f]{1,160}$/u;

function positive(input: unknown): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input <= 0) throw new Error("Invalid positive integer");
  return input;
}

function bool(input: unknown): boolean {
  if (typeof input !== "boolean") throw new Error("Invalid capability flag");
  return input;
}

function enumeration<T extends string>(input: unknown, choices: readonly T[]): T {
  const value = choices.find(choice => input === choice);
  if (!value) throw new Error("Unsupported manifest field value");
  return value;
}

function artifact(o: Record<string, unknown>): ArtifactIdentity {
  return { path: string(o.path, path), bytes: positive(o.bytes), sha256: string(o.sha256, sha256) };
}

export function parseModelRecipe(input: unknown): ModelRecipeV1 {
  const o = object(input, ["kind", "schemaVersion", "id", "version", "name", "author", "license", "source", "weights", "runtime", "capability"]);
  if (o.kind !== "model-recipe" || o.schemaVersion !== 1) throw new Error("Unsupported model recipe");
  const source = object(o.source, ["repository", "revision"]);
  const weights = object(o.weights, ["path", "bytes", "sha256", "format"]);
  const runtime = object(o.runtime, ["id", "version"]);
  const capability = object(o.capability, ["modelId", "contextLimit", "tools", "reasoning"]);
  if (weights.format !== "gguf") throw new Error("Unsupported weights format");
  return {
    kind: o.kind, schemaVersion: 1, id: string(o.id, id), version: string(o.version, version),
    name: string(o.name, label), author: string(o.author, label), license: string(o.license, label),
    source: { repository: string(source.repository, /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/),
      revision: string(source.revision, /^[0-9a-f]{40}$/) },
    weights: { ...artifact(weights), format: "gguf" },
    runtime: { id: string(runtime.id, id), version: string(runtime.version, version) },
    capability: { modelId: string(capability.modelId, label), contextLimit: positive(capability.contextLimit),
      tools: bool(capability.tools), reasoning: bool(capability.reasoning) },
  };
}

export function parseRuntimePackage(input: unknown): RuntimePackageV1 {
  const o = object(input, ["kind", "schemaVersion", "id", "version", "target", "distribution", "launchPreset", "executable"]);
  if (o.kind !== "model-runtime" || o.schemaVersion !== 1) throw new Error("Unsupported model runtime package");
  const target = object(o.target, ["os", "arch", "accelerator"]);
  const distribution = object(o.distribution, ["url", "artifact"]);
  const rawUrl = string(distribution.url, /^https:\/\/[^\s\\]{1,2000}$/);
  const url = new URL(rawUrl);
  if (!url.hostname || url.username || url.password || url.hash || url.search) throw new Error("Invalid runtime artifact URL");
  return {
    kind: o.kind, schemaVersion: 1, id: string(o.id, id), version: string(o.version, version),
    target: {
      os: enumeration(target.os, ["linux", "macos", "windows"]),
      arch: enumeration(target.arch, ["x64", "arm64"]),
      accelerator: enumeration(target.accelerator, ["cpu", "cuda", "rocm", "metal", "vulkan"]),
    },
    distribution: { url: url.href, artifact: artifact(object(distribution.artifact, ["path", "bytes", "sha256"])) },
    launchPreset: enumeration(o.launchPreset, ["llama-server", "strata"]),
    executable: string(o.executable, path),
  };
}
