export * from "./ws.js";
import type { KernelClient } from "./ws.js";

export declare function connectClient(socketPath: string): Promise<KernelClient>;

/** Development-only Node transport for the Windows native owner preflight.
 * Caller must spawn the trusted native helper and retain its anonymous pipes.
 * No Windows product or model capability is implied. */
export declare function connectOwnedStdioPreflight(child: unknown): Promise<KernelClient>;
