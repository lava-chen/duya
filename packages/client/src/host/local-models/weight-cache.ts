import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ModelRecipeV1 } from "./recipe.js";

export interface WeightCacheOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: {
    receivedBytes: number; totalBytes: number; bytesPerSecond: number; secondsRemaining: number | null;
  }) => void;
}

function assertIdentity(sha256: string, bytes: number): void {
  if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error("Invalid weight identity");
  }
}

function weightUrl(recipe: ModelRecipeV1): URL {
  if (!/^[a-z\d][a-z\d_.-]*\/[a-z\d][a-z\d_.-]*$/i.test(recipe.source.repository)
    || !/^[a-f0-9]{40}$/.test(recipe.source.revision)) throw new Error("Invalid pinned model source");
  const path = recipe.weights.path.split("/");
  if (path.some(part => !/^[a-z\d_-][a-z\d_.-]*$/i.test(part))) throw new Error("Invalid filename");
  return new URL(`https://huggingface.co/${recipe.source.repository}/resolve/${recipe.source.revision}/${path.join("/")}`);
}

function allowedBlobHost(host: string): boolean {
  return host === "huggingface.co" || host === "hf.co" || host === "cas-bridge.xethub.hf.co" || host === "us.aws.cdn.hf.co"
    || /^cdn-lfs(?:-[a-z0-9]+)*\.huggingface\.co$/.test(host)
    || /^cdn-lfs(?:-[a-z0-9]+)*\.hf\.co$/.test(host);
}

async function fetchBlob(url: URL, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<Response> {
  for (let hop = 0; hop <= 4; hop++) {
    if (url.protocol !== "https:" || url.port || url.username || url.password || !allowedBlobHost(url.hostname)) {
      // Avoid putting a signed CDN URL in an error or log.
      throw new Error("Model download redirected outside the allowed Hugging Face HTTPS origins");
    }
    const response = await fetchImpl(url, { signal, credentials: "omit", redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || hop === 4) break;
    try { url = new URL(location, url); }
    catch { throw new Error("Invalid model download redirect"); }
  }
  throw new Error("Model download redirect did not resolve");
}

async function verify(file: string, expectedBytes: number, expectedSha256: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info?.isFile() || info.size !== expectedBytes) return false;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest("hex") === expectedSha256;
}

// Caller owns the cache root and must authorize model acquisition first.
// This path acquires immutable weights only; it cannot install or launch an engine.
export async function cacheModelWeights(
  cacheRoot: string, recipe: ModelRecipeV1, options: WeightCacheOptions = {}, fetchImpl: typeof fetch = fetch,
): Promise<{ file: string; reused: boolean }> {
  const { signal, onProgress } = options;
  const { sha256, bytes } = recipe.weights;
  assertIdentity(sha256, bytes);
  const url = weightUrl(recipe);
  signal?.throwIfAborted();
  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const final = join(cacheRoot, `${sha256}.gguf`);
  if (await verify(final, bytes, sha256, signal)) return { file: final, reused: true };
  const stats = await statfs(cacheRoot, { bigint: true });
  if (stats.bavail * stats.bsize < BigInt(bytes)) throw new Error("Insufficient free space for model weights");

  const working = await mkdtemp(join(cacheRoot, ".incoming-"));
  try {
    const partial = join(working, "weights.gguf");
    // Hugging Face may redirect immutable blobs to its HTTPS CDN. Never attach auth.
    const response = await fetchBlob(url, fetchImpl, signal);
    if (!response.ok || response.status !== 200 || !response.body || (response.url && !response.url.startsWith("https://"))) {
      await response.body?.cancel();
      throw new Error(`Model download failed (HTTP ${response.status})`);
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) !== bytes) {
      await response.body.cancel();
      throw new Error("Model size differs from manifest");
    }
    const start = performance.now();
    let receivedBytes = 0;
    let nextProgress = start;
    const hash = createHash("sha256");
    const verifyStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        receivedBytes += chunk.length;
        if (receivedBytes > bytes) { callback(new Error("Downloaded weights exceed declared size")); return; }
        hash.update(chunk);
        const now = performance.now();
        if (now >= nextProgress || receivedBytes === bytes) {
          const bytesPerSecond = receivedBytes * 1000 / Math.max(1, now - start);
          try {
            onProgress?.({ receivedBytes, totalBytes: bytes, bytesPerSecond,
              secondsRemaining: Math.max(0, bytes - receivedBytes) / bytesPerSecond });
          } catch (error) {
            callback(error instanceof Error ? error : new Error("Weight progress callback failed")); return;
          }
          nextProgress = now + 250;
        }
        callback(null, chunk);
      },
    });
    const reader = response.body.getReader();
    const chunks = async function* () {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          yield Buffer.from(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    };
    await pipeline(Readable.from(chunks(), { objectMode: false }), verifyStream, createWriteStream(partial, { flags: "wx", mode: 0o600 }), { signal });
    if (receivedBytes !== bytes || hash.digest("hex") !== sha256) throw new Error("Model integrity check failed");
    signal?.throwIfAborted();
    await rename(partial, final);
    return { file: final, reused: false };
  } finally {
    await rm(working, { recursive: true, force: true });
  }
}
