import type { KernelClient } from "@duya/client-sdk/ws";

export type PluginItem = { id: string; name: string; description?: string; enabled: boolean; view?: boolean; builtin?: boolean };
export type SandboxView = { id: string; title: string; html: string };
export type Models = {
  profiles: { id: string; modelId: string; providerId: string; accountId?: string; baseUrl?: string; legacy?: boolean }[];
  accounts: { accountId: string; providerId: string; label: string }[];
};
export type ModelInput = { id: string; modelId: string; providerId: string; accountId: string; baseUrl?: string };
export type Connected = { kernel: KernelClient; mode: "embedded" | "external"; address: string };

export function configuration(kernel: KernelClient, target: "desktop" | "web") {
  return {
    plugins: () => kernel.call("config.plugins.list", { target }) as Promise<PluginItem[]>,
    toggle: (id: string, enabled: boolean) => kernel.call("config.plugins.toggle", { id, enabled, target }) as Promise<PluginItem[]>,
    open: (id: string) => kernel.call("config.plugins.open", { id, target }) as Promise<SandboxView>,
    models: () => kernel.call("config.models.list", {}) as Promise<Models>,
    saveModel: (input: ModelInput) => kernel.call("config.models.save", input) as Promise<Models>,
  };
}
