import { createModelCatalogClient, type ModelCatalogPort } from "@duya-ai/client-sdk/models";
import type { HostPluginSettingsPort, HostPluginSettingsSnapshot } from "@duya/ui";
import type { HostAttachmentSnapshot, HostCatalogModel, HostConfigPort, HostLocalEnvironmentPreset, HostModels } from "@duya/ui";
import type { KernelClient } from "@duya-ai/client-sdk/ws";
import type { KernelClientError } from "@duya-ai/client-sdk/ws";
import { sandboxScopes, type SandboxScope } from "./sandbox/permissioned-kernel-bridge";

export type PluginItem = { id: string; name: string; description?: string; version?: string; enabled: boolean; view?: boolean; builtin?: boolean; iconData?: string; harness?: string; protocol?: string };

export interface LocalHarnessInspection {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly harnessName: string;
  readonly protocolId: string;
  readonly trustTier: string;
  readonly entrypoint: { readonly program: string; readonly args: readonly string[] };
  readonly requires?: {
    readonly models?: readonly string[];
    readonly resources?: ReadonlyArray<{ readonly resource: string; readonly actions: readonly string[]; readonly reason?: string }>;
  };
  readonly workerCount: number;
  readonly integrity: string;
  readonly approval: string;
  readonly sourceDir: string;
}

export interface LocalHarnessMutationResult {
  readonly id: string;
  readonly message: string;
  readonly registered: readonly string[];
  readonly unregistered: readonly string[];
  readonly version?: string;
  readonly harnessName?: string;
  readonly integrity?: string;
  readonly enabled?: boolean;
}

export interface LocalHarnessPort {
  inspect(sourceDir: string): Promise<LocalHarnessInspection>;
  install(sourceDir: string): Promise<LocalHarnessMutationResult>;
  uninstall(id: string): Promise<LocalHarnessMutationResult>;
  setEnabled(id: string, enabled: boolean): Promise<LocalHarnessMutationResult>;
  sync(): Promise<unknown>;
}
/** Keep icon transport local and inert at the privileged shell boundary. */
export function pluginIconSrc(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 44_000
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

export type MountedMcp = { displayName?: string; id: string; tools: number; toolNames: string[] };
export type ConfiguredMcp = { id: string; enabled: boolean };
export type McpInventory = { resources?: string[]; displayName?: string; id: string; mounted: boolean; enabled?: boolean; toolNames: string[] };
export function mergeMcp(mounts: readonly MountedMcp[], configured: readonly ConfiguredMcp[]): McpInventory[] {
  const inventory = new Map<string, McpInventory>(configured.map(item => [item.id, { ...item, mounted: false, toolNames: [] }]));
  for (const item of mounts) {
    const scoped = /^codegraph-[a-f0-9]{40}$/.test(item.id);
    if (scoped && !inventory.get("codegraph")?.mounted) inventory.delete("codegraph");
    inventory.set(item.id, { id: item.id, enabled: inventory.get(item.id)?.enabled, mounted: true, toolNames: item.toolNames,
      ...(item.displayName ? { displayName: item.displayName } : {}) });
  }
  return Array.from(inventory.values());
}
const mcpPrefix = "/ext/mcp/";

/** Show mounted Kernel capabilities, not server credentials or private connection settings. */
export function mountedMcp(resources: readonly { resource: string; description?: unknown }[]): MountedMcp[] {
  const servers = new Map<string, Set<string>>();
  const labels = new Map<string, string>();
  for (const { resource, description } of resources) {
    if (!resource.startsWith(mcpPrefix)) continue;
    const path = resource.slice(mcpPrefix.length);
    const slash = path.indexOf("/");
    if (slash <= 0) continue;
    const id = path.slice(0, slash);
    const capability = path.slice(slash + 1);
    if (!capability) continue;
    const tools = servers.get(id) ?? new Set<string>();
    const tool = /^tools\/([^/]+)(?:\/[a-f0-9]{64})?$/.exec(capability);
    if (tool) tools.add(tool[1]!);
    if (/^codegraph-[a-f0-9]{40}$/.test(id)) labels.set(id, "CodeGraph · " + id.slice(10, 16));
    const app = typeof description === "string" && /^\[App: ([\p{L}\p{N} ._-]{1,64})\] /u.exec(description);
    if (app && /^duya-connection-[a-f0-9]{24}$/.test(id)) labels.set(id, app[1] + " · " + id.slice(-6));
    servers.set(id, tools);
  }
  return Array.from(servers, ([id, tools]) => ({
    id, ...(labels.has(id) ? { displayName: labels.get(id) } : {}), tools: tools.size, toolNames: Array.from(tools, name => {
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

export type LocalModelCatalog = Partial<ModelCatalogPort> & {
  list(force?: boolean): Promise<{ catalog: HostCatalogModel[]; disabledModels: string[] }>;
  setEnabled(key: string, enabled: boolean): Promise<void>;
  activate(id: string): Promise<void>;
};

export function modelAvailabilityKey(item: Pick<HostCatalogModel,"providerId"|"accountId"|"modelId"|"baseUrl">) {
  return JSON.stringify([item.providerId, item.accountId ?? null, item.modelId, item.baseUrl ?? null]);
}

function mergeLocalCatalog(models: Models, scoped: { catalog: HostCatalogModel[]; disabledModels: string[] }): Models {
  const valid = new Set(models.accounts.map(entry => JSON.stringify([entry.providerId, entry.accountId])));
  return { ...models, ...scoped, catalog: scoped.catalog.filter(entry => valid.has(JSON.stringify([entry.providerId, entry.accountId]))) };
}

async function withModelCatalog(models: Models, local?: LocalModelCatalog, force = false): Promise<Models> {
  // Remote Kernel credentials stay remote. Show a catalog fallback without claiming
  // that a vendor has verified access to every bundled model.
  if (local) {
    return mergeLocalCatalog(models, await local.list(force));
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

const MODELS_CACHE_TTL_MS = 30_000;

export function configuration(kernel: KernelClient, target: "desktop" | "web", local?: LocalModelCatalog) {
  // Remember already-activated profiles per route key so repeated session sends avoid redundant IPC/UDS mounts.
  const activatedProfileKeys = new Map<string, string>();
  const listCapabilities = local?.listCapabilities?.bind(local);
  const modelCapabilities = listCapabilities ? createModelCatalogClient({ listCapabilities }).models.list : undefined;
  let cachedModels: Models | undefined;
  let cachedAtMs = 0;
  let inFlightModels: Promise<Models> | undefined;
  let modelsGeneration = 0;
  const invalidateModels = () => {
    cachedModels = undefined;
    cachedAtMs = 0;
    modelsGeneration++;
  };
  const fetchModels = async (force: boolean): Promise<Models> => {
    const gen = modelsGeneration;
    let next: Models;
    if (local) {
      const [data, scoped] = await Promise.all([
        kernel.call<Models>("config.models.list", {}),
        local.list(force),
      ]);
      next = mergeLocalCatalog(data, scoped);
    } else {
      const data = await kernel.call<Models>("config.models.list", {});
      next = await withModelCatalog(data, undefined, force);
    }
    if (gen === modelsGeneration) {
      cachedModels = next;
      cachedAtMs = Date.now();
    }
    return next;
  };
  const trackFetchModels = (force: boolean): Promise<Models> => {
    const promise = fetchModels(force).finally(() => {
      if (inFlightModels === promise) inFlightModels = undefined;
    });
    inFlightModels = promise;
    return promise;
  };
  const models = (force = false): Promise<Models> => {
    if (!force && cachedModels) {
      if (Date.now() - cachedAtMs >= MODELS_CACHE_TTL_MS && !inFlightModels) {
        void trackFetchModels(false).catch(() => {});
      }
      return Promise.resolve(cachedModels);
    }
    if (!force && inFlightModels) return inFlightModels;
    return trackFetchModels(force);
  };
  const saveModel = (input: ModelInput) => {
    activatedProfileKeys.clear();
    invalidateModels();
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
    const inventory = mergeMcp(mountedMcp(resources), configured);
    for (const item of inventory) {
      const prefix = mcpPrefix + item.id + "/tools/";
      item.resources = resources.map(row => row.resource).filter(path => path.startsWith(prefix));
    }
    return inventory;
  };
  const agentModels: HostConfigPort = {
    models: (force = false) => models(force),
    peekModels: () => cachedModels,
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
      if (existing) return current;
      const updated: Models = {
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
      cachedModels = updated;
      cachedAtMs = Date.now();
      return updated;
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
    modelCapabilities,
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
      invalidateModels();
      return local.setEnabled(key, enabled).finally(invalidateModels);
    } : undefined,
    connectModelProvider: (input: ModelKeyInput) => {
      activatedProfileKeys.clear();
      invalidateModels();
      return kernel.call<Models>("config.models.save_with_api_key", input).then(data => withModelCatalog(data, local, true));
    },
    testModelApiKey: (input: ModelKeyInput) => kernel.call<{ ok: true }>("config.models.test_api_key", input),
    saveModelWithApiKey: (input: ModelInput & { apiKey: string }) => {
      activatedProfileKeys.clear();
      invalidateModels();
      return kernel.call<Models>("config.models.save_with_api_key", input).then(data => withModelCatalog(data, local, true));
    },
  };
}
