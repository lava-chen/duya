import type { HostConfigPort, HostModels } from "@duya/ui";
import type { KernelClient } from "@duya/client-sdk/ws";
import type { KernelClientError } from "@duya/client-sdk/ws";
import { sandboxScopes, type SandboxScope } from "./sandbox/permissioned-kernel-bridge";

export type PluginItem = { id: string; name: string; description?: string; enabled: boolean; view?: boolean; builtin?: boolean; iconData?: string };
/** Keep icon transport local and inert at the privileged shell boundary. */
export function pluginIconSrc(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 44_000
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

export type SandboxView = {
  id: string;
  title: string;
  html: string;
  entry?: string;
  assets?: Record<string, string>;
  scopes?: SandboxScope[];
};
export type Models = HostModels;
export type ModelInput = { id: string; modelId: string; providerId: string; accountId: string; baseUrl?: string };
export type Connected = { kernel: KernelClient; mode: "embedded" | "external"; address: string };

async function withModelCatalog(models: Models): Promise<Models> {
  const providers = new Set(models.accounts.map(account => account.providerId));
  if (!providers.size) return models;
  const { BUILTIN_MODEL_SPECS } = await import("@duya/ai/catalog/builtin");
  return { ...models, catalog: BUILTIN_MODEL_SPECS.filter(spec => providers.has(spec.providerId)).map(spec => ({
    providerId: spec.providerId,
    modelId: spec.modelId,
    displayName: spec.displayName,
    supportsTools: spec.capabilities?.supportsTools,
  })) };
}

export function configuration(kernel: KernelClient, target: "desktop" | "web") {
  const models = () => kernel.call<Models>("config.models.list", {});
  const saveModel = (input: ModelInput) => kernel.call<Models>("config.models.save", input);
  const agentModels: HostConfigPort = {
    models: () => models().then(withModelCatalog),
    saveModel: input => saveModel(input).then(withModelCatalog),
  };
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
    models, saveModel, agentModels,
  };
}
