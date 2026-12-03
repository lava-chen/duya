import { ensureLocalHost, defaultDataDir } from "@duya/client/host";
import { resolveCodingAgentHarness } from "@duya/agent-coding/registration";

/** Node-side composition only. Electron is a client of the resulting Kernel. */
export async function prepareCodingDev(options = {}) {
  const harness = resolveCodingAgentHarness();
  return ensureLocalHost({
    dataDir: process.env.DUYA_DATA_ROOT?.trim() || defaultDataDir(),
    socketPath: process.env.DUYA_KERNEL_SOCKET?.trim() || undefined,
    harnesses: [harness],
    defaultHarnessName: harness.name,
    mcpServers: [],
    ...options,
  });
}
