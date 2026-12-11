import type { KernelClient } from "@duya-ai/client-sdk";
import { mountApprovedDreamModel as mountModel, resolveDreamModel } from "@duya/client/host";
import { reflectionModelPrefix } from "@duya/agent-dreaming/reflect-runtime";
export { manualReflectionRoute, resolveDreamModel } from "@duya/client/host";

export function mountApprovedDreamModel(client: KernelClient, dataDir: string, runKey: string,
  route: NonNullable<Awaited<ReturnType<typeof resolveDreamModel>>>, authorized: () => boolean) {
  return mountModel(client, dataDir, reflectionModelPrefix(runKey), route, authorized);
}
