import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { ModelAttachmentResolver } from "@duya/ai/provider";

const idPattern = /^[a-f0-9]{64}$/;
const MAX_RECORD_BYTES = 1_398_360;

/** Resolves only an immutable snapshot belonging to the Kernel-authenticated actor. */
export function attachmentResolver(dataDir: string): ModelAttachmentResolver {
  return async (actorId, id) => {
    if (!/^act_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(actorId) || !idPattern.test(id)) throw new Error("Invalid attachment key");
    const root = path.join(dataDir, "attachments-v1");
    const scope = path.join(root, actorId);
    if (!(await lstat(root)).isDirectory() || !(await lstat(scope)).isDirectory()) throw new Error("Invalid attachment scope");
    const file = path.join(scope, id + ".json");
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) throw new Error("Invalid attachment file");
    const storage = JSON.parse(await readFile(file, "utf8")) as {
      id?: string; mimeType?: string; bytes?: number; base64?: string;
    };
    if (storage.id !== id || typeof storage.base64 !== "string" || !storage.mimeType
        || !["image/png", "image/jpeg", "text/plain"].includes(storage.mimeType)) throw new Error("Invalid attachment metadata");
    const bytes = Buffer.from(storage.base64, "base64");
    if (bytes.length !== storage.bytes || createHash("sha256").update(bytes).digest("hex") !== id) throw new Error("Attachment snapshot changed");
    return { mimeType: storage.mimeType, base64: storage.base64, bytes: bytes.length };
  };
}
