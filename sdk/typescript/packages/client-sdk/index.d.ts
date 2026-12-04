export * from "./ws.js";
import type { KernelClient } from "./ws.js";

export declare function connectClient(socketPath: string): Promise<KernelClient>;
