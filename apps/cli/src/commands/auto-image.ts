import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

const maxConfigBytes = 64 * 1024;

async function loadConfiguredAutoImage(configPath: string): Promise<unknown> {
  const file = await open(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`Cannot open ${configPath} as an owner-controlled execution configuration.`);
  });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.geteuid?.() || (info.mode & 0o022) !== 0) {
      throw new Error(`${configPath} must be an owned regular file not writable by others.`);
    }
    if (info.size > maxConfigBytes) throw new Error(`${configPath} exceeds 64 KiB.`);
    const bytes = Buffer.alloc(maxConfigBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maxConfigBytes) throw new Error(`${configPath} exceeds 64 KiB.`);
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)))?.auto?.image;
    } catch {
      throw new Error(`Invalid JSON in ${configPath}.`);
    }
  } finally {
    await file.close();
  }
}

export async function resolveAutoImage(dataDir: string, override?: string): Promise<string> {
  const configPath = path.join(dataDir, "execution.json");
  const image = override ?? await loadConfiguredAutoImage(configPath);
  if (typeof image !== "string" || !/^sha256:[0-9a-f]{64}$/.test(image)) {
    throw new Error(`Set auto.image in ${configPath}, or override with DUYA_AUTO_IMAGE. Use a trusted local image's full sha256 ID; Duya does not pull an image automatically.`);
  }
  return image;
}
