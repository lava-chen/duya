import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROTOCOL_VERSION = "1";
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_LEASE_TTL_MS = 15_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Load the canonical v1 JSON Schema bundle exported from `kernel-protocol`. */
export function loadProtocolSchema() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "schema.json"), "utf8"));
}
