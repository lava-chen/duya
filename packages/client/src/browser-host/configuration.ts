import type { KernelClient } from "@duya/client-sdk/ws";
import type { KernelClientError } from "@duya/client-sdk/ws";
import { sandboxScopes, type SandboxScope } from "./sandbox/permissioned-kernel-bridge";

export type PluginItem = { id: string; name: string; description?: string; enabled: boolean; view?: boolean; builtin?: boolean };
export type SandboxView = {
  id: string;
  title: string;
  html: string;
  entry?: string;
  assets?: Record<string, string>;
  scopes?: SandboxScope[];
};
export type Models = {
  profiles: { id: string; modelId: string; providerId: string; accountId?: string; baseUrl?: string; legacy?: boolean }[];
  accounts: { accountId: string; providerId: string; label: string }[];
};
export type ModelInput = { id: string; modelId: string; providerId: string; accountId: string; baseUrl?: string };
export type Connected = { kernel: KernelClient; mode: "embedded" | "external"; address: string };

export function configuration(kernel: KernelClient, target: "desktop" | "web") {
  return {
    plugins: () => kernel.call("config.plugins.list", { target }) as Promise<PluginItem[]>,
    toggle: (id: string, enabled: boolean, bundled = false) =>
      kernel.call("config.plugins.toggle", { id, enabled, target, bundled }) as Promise<PluginItem[]>,
    async bundledDisabled(): Promise<string[]> {
      try {
        const result = await kernel.call<{ disabled: string[] }>("config.plugins.preferences", {});
        return result.disabled;
      } catch (cause) {
        if ((cause as KernelClientError | undefined)?.message === "Unknown configuration operation") return [];
        throw cause;
      }
    },
    async open(id: string): Promise<SandboxView> {
      const view = await kernel.call<SandboxView>("config.plugins.open", { id, target });
      if (view?.id !== id || typeof view.title !== "string" || typeof view.html !== "string") {
        throw new Error("Invalid plug-in view");
      }
      return { ...view, scopes: sandboxScopes.filter(scope => Array.isArray(view.scopes) && view.scopes.includes(scope)) };
    },
    models: () => kernel.call("config.models.list", {}) as Promise<Models>,
    saveModel: (input: ModelInput) => kernel.call("config.models.save", input) as Promise<Models>,
  };
}
