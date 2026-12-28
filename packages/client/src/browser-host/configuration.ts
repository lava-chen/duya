import type { HostPluginSettingsPort, HostPluginSettingsSnapshot } from "@duya/ui";
import type { HostAttachmentSnapshot, HostCatalogModel, HostConfigPort, HostLocalEnvironmentPreset, HostModels } from "@duya/ui";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { KernelClientError } from "@duya-ai/client-sdk/ws";
import { sandboxScopes, type SandboxScope } from "./sandbox/permissioned-kernel-bridge";

export type PluginItem = { id: string; name: string; description?: string; version?: string; enabled: boolean; view?: boolean; builtin?: boolean; iconData?: string; harness?: string; launchStatus?: { ok: true; harnessName: string; protocol: string } | { ok: false; reason: string } };
/** Keep icon transport local and inert at the privileged shell boundary. */
export function pluginIconSrc(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 44_000
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

export type MountedMcp = { id: string; tools: number; toolNames: string[] };
export type ConfiguredMcp = { id: string; enabled: boolean };
export type McpInventory = { id: string; mounted: boolean; enabled?: boolean; toolNames: string[] };
export function mergeMcp(mounts: readonly MountedMcp[], configured: readonly ConfiguredMcp[]): McpInventory[] {
  const inventory = new Map<string, McpInventory>(configured.map(item => [item.id, { ...item, mounted: false, toolNames: [] }]));
  for (const item of mounts) {
    inventory.set(item.id, { id: item.id, enabled: inventory.get(item.id)?.enabled, mounted: true, toolNames: item.toolNames });
  }
  return Array.from(inventory.values());
}
const mcpPrefix = "/ext/mcp/";

/** Show mounted Kernel capabilities, not server credentials or private connection settings. */
export function mountedMcp(resources: readonly { resource: string }[]): MountedMcp[] {
  const servers = new Map<string, Set<string>>();
  for (const { resource } of resources) {
    if (!resource.startsWith(mcpPrefix)) continue;
    const path = resource.slice(mcpPrefix.length);
    const slash = path.indexOf("/");
    if (slash <= 0) continue;
    const id = path.slice(0, slash);
    const capability = path.slice(slash + 1);
    if (!capability) continue;
    const tools = servers.get(id) ?? new Set<string>();
    if (capability.startsWith("tools/") && capability.length > "tools/".length) tools.add(capability);
    servers.set(id, tools);
  }
  return Array.from(servers, ([id, tools]) => ({
    id, tools: tools.size, toolNames: Array.from(tools, path => {
      const name = path.slice("tools/".length);
      try { return decodeURIComponent(name); } catch { return name; }
    }).sort(),
  }));
}

export type PluginSkill = { id: string; name: string; description: string; plugin: string; local?: boolean; author?: string; enabled?: boolean };

export type SandboxView = {
  id: string;
  title: string;
  html: string;
  entry?: string;
  assets?: Record<string, string>;
  scopes?: SandboxScope[];
};
export type Models = HostModels & { apiKeyProviders?: readonly string[]; accountOnlySupported?: boolean };
export type ModelKeyInput = { providerId: string; apiKey: string; baseUrl?: string };
export type ModelInput = { id: string; modelId: string; providerId: string; accountId: string; baseUrl?: string };
export type Connected = { kernel: KernelClient; mode: "embedded" | "external"; address: string };

export type LocalModelCatalog = {
  list(force?: boolean): Promise<{ catalog: HostCatalogModel[]; disabledModels: string[] }>;
  setEnabled(key: string, enabled: boolean): Promise<void>;
  activate(id: string): Promise<void>;
};

export function modelAvailabilityKey(item: Pick<HostCatalogModel,"providerId"|"accountId"|"modelId"|"baseUrl">) {
  return JSON.stringify([item.providerId, item.accountId ?? null, item.modelId, item.baseUrl ?? null]);
}

async function withModelCatalog(models: Models, local?: LocalModelCatalog, force = false): Promise<Models> {
  // Remote Kernel credentials stay remote. Show a catalog fallback without claiming
  // that a vendor has verified access to every bundled model.
  if (local) {
    const scoped = await local.list(force);
    const valid = new Set(models.accounts.map(entry => JSON.stringify([entry.providerId, entry.accountId])));
    return { ...models, ...scoped, catalog: scoped.catalog.filter(entry => valid.has(JSON.stringify([entry.providerId, entry.accountId]))) };
  }
  const providers = new Set(models.accounts.map(account => account.providerId));
  if (!providers.size) return models;
  const { BUILTIN_MODEL_SPECS } = await import("@duya/ai/catalog/builtin");
  const specs = BUILTIN_MODEL_SPECS.filter(spec => providers.has(spec.providerId));
  return { ...models, catalog: models.accounts.flatMap(account => specs.filter(spec => spec.providerId === account.providerId).map(spec => ({
    providerId: spec.providerId, accountId: account.accountId, modelId: spec.modelId,
    displayName: spec.displayName, supportsTools: spec.capabilities?.supportsTools, contextWindow: spec.capabilities?.contextWindow,
    supportsThinking: spec.capabilities?.thinking?.supported, reasoningEfforts: spec.capabilities?.thinking?.effortLevels,
    source: "builtin" as const,
  }))) };
}

export function configuration(kernel: KernelClient, target: "desktop" | "web", local?: LocalModelCatalog) {
  // Remember already-activated profiles per route key so repeated session sends avoid redundant IPC/UDS mounts.
  const activatedProfileKeys = new Map<string, string>();
  const models = (force = false) => kernel.call<Models>("config.models.list", {}).then(data => withModelCatalog(data, local, force));
  const saveModel = (input: ModelInput) => {
    activatedProfileKeys.clear();
    return kernel.call<Models>("config.models.save", input).then(data => withModelCatalog(data, local));
  };
  const mcp = async () => {
    const [{ resources }, configured] = await Promise.all([
      kernel.call<{ resources: { resource: string }[] }>("resources.list", { prefix: mcpPrefix }),
      kernel.call<ConfiguredMcp[]>("config.mcp.list", {}).catch((error: unknown) => {
        if ((error as KernelClientError | undefined)?.message === "Unknown configuration operation") return [];
        throw error;
      }),
    ]);
    return mergeMcp(mountedMcp(resources), configured);
  };
  const agentModels: HostConfigPort = {
    models: (force = false) => models(force),
    listMcpServices: mcp,
    registeredMcpTools: async () => {
      const { resources } = await kernel.call<{ resources: { resource: string }[] }>("resources.list", { prefix: mcpPrefix });
      return mountedMcp(resources);
    },
    saveModel,
    activateModel: local ? async input => {
      if (input.id === "default") throw new Error("Choose an independent session model profile.");
      const current = await models();
      const key = modelAvailabilityKey(input);
      if (current.disabledModels?.includes(key)) throw new Error("This model is disabled.");
      const existing = current.profiles.find(row => row.id === input.id);
      if (existing && modelAvailabilityKey(existing) !== key) throw new Error("The model profile refers to a different account or endpoint.");
      if (!existing) {
        activatedProfileKeys.delete(input.id);
        await kernel.call("config.models.save", {...input, selectionOnly: true});
      }
      if (activatedProfileKeys.get(input.id) !== key) {
        await local.activate(input.id);
        activatedProfileKeys.set(input.id, key);
      }
      return existing ? current : {
        ...current,
        profiles: [
          ...current.profiles,
          {
            id: input.id,
            providerId: input.providerId,
            accountId: input.accountId,
            modelId: input.modelId,
            ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
            selectionOnly: true,
          },
        ],
      };
    } : undefined,
    attachments: {
      put: (actorId, mimeType, base64) => kernel.call<HostAttachmentSnapshot>("config.attachments.put", { actorId, mimeType, base64 }),
      get: (actorId, id) => kernel.call<HostAttachmentSnapshot & { base64: string }>("config.attachments.get", { actorId, id }),
    },
    localEnvironments: {
      list: () => kernel.call<HostLocalEnvironmentPreset[]>("config.environments.list", {}),
      save: input => kernel.call<HostLocalEnvironmentPreset>("config.environments.save", { ...input }),
    },
  };
  return {
    mcp,
    pluginSkills: () => kernel.call<PluginSkill[]>("config.skills.list", {}).catch((error: unknown) => {
      if ((error as KernelClientError | undefined)?.message === "Unknown configuration operation") return [];
      throw error;
    }),
    plugins: () => kernel.call("config.plugins.list", { target }) as Promise<PluginItem[]>,
    toggle: (id: string, enabled: boolean, bundled = false) =>
      kernel.call("config.plugins.toggle", { id, enabled, target, bundled }) as Promise<PluginItem[]>,
    settingsFor: (id: string): HostPluginSettingsPort => ({
      load: () => kernel.call<HostPluginSettingsSnapshot>("config.plugins.settings.get", { id }),
      save: (revision, value) => kernel.call<HostPluginSettingsSnapshot>("config.plugins.settings.save", { id, revision, value }),
    }),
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
    setModelEnabled: local ? (key: string, enabled: boolean) => {
      activatedProfileKeys.clear();
      return local.setEnabled(key, enabled);
    } : undefined,
    connectModelProvider: (input: ModelKeyInput) => {
      activatedProfileKeys.clear();
      return kernel.call<Models>("config.models.save_with_api_key", input).then(data => withModelCatalog(data, local, true));
    },
    testModelApiKey: (input: ModelKeyInput) => kernel.call<{ ok: true }>("config.models.test_api_key", input),
    saveModelWithApiKey: (input: ModelInput & { apiKey: string }) => {
      activatedProfileKeys.clear();
      return kernel.call<Models>("config.models.save_with_api_key", input).then(data => withModelCatalog(data, local, true));
    },
  };
}
