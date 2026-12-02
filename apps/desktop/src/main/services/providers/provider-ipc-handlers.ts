/**
 * apps/desktop/src/main/services/providers/provider-ipc-handlers.ts
 *
 * Registers Electron IPC handlers for the new provider domain.
 *
 * Channel naming follows the existing `config:provider:*` convention so
 * the existing renderer contract still works. New channels:
 *   - provider:listLlm
 *   - provider:getLlm
 *   - provider:upsertLlm
 *   - provider:deleteLlm
 *   - provider:setDefaultLlm
 *   - provider:getDefault          (renderer-mask; returns the default's masked DTO)
 *   - provider:setMemory           (set the memory worker provider)
 *   - provider:getMemory           (renderer-mask; returns the memory worker's masked DTO)
 *   - provider:getActiveRuntimeConfig   (privileged: agent / main only)
 *   - provider:getRuntimeConfig          (privileged: agent / main only)
 *   - provider:test
 *   - provider:testModel
 *   - provider:syncModels
 *   - provider:upsertModelCapability
 *
 * Secret rules:
 *   - listLlm / getLlm / upsertLlm / deleteLlm / setDefaultLlm
 *     / getDefault / test / syncModels return MASKED provider shapes
 *     (no apiKey / accessToken).
 *   - getActiveRuntimeConfig / getRuntimeConfig are agent-only and return
 *     the full ProviderRuntimeConfig including secrets. They refuse
 *     if the caller is the renderer.
 */

import { ipcMain, BrowserWindow } from 'electron';
import { createHostLocalProviderManagementApi } from '@duya/host/provider-management';
import type {
  HostProviderOAuthStartInput,
  HostProviderOAuthSubmitInput,
} from '@duya/agent-protocol';
import { getLogger, LogComponent } from '../../logging/logger';
import { getProviderStore } from './provider-store-electron';
import { maskApiProvider, toLegacyApiProvider } from '../../../renderer/lib/providers/legacy';
import type { LlmProvider, ModelCapability } from '../../../renderer/lib/providers/types';
import { redactSecrets } from '../../../renderer/lib/providers/domain/ProviderValidation';
import { findPresetByKey } from '../../../renderer/lib/providers/catalog';
// ProviderStore is imported for type-only use in the register options
// below. The runtime singleton comes from getProviderStore().
import type { ProviderStore } from './provider-store';

const logger = getLogger();

/** Renderer-safe DTO. Mirrors `MaskedApiProvider` for backward compat. */
function toMaskedDto(llm: LlmProvider) {
  const legacy = toLegacyApiProvider(llm);
  return maskApiProvider(legacy) as unknown as Record<string, unknown>;
}

/** Detect the calling role.
 *  We do not have a per-IPC "isRenderer" signal in Electron; the
 *  conservative default is to treat all callers as renderer (mask).
 *  Privileged channels additionally require the message to carry an
 *  `agentOnly: true` flag set by the main process itself. */
function isPrivilegedCaller(event: Electron.IpcMainInvokeEvent): boolean {
  // BrowserWindow for the renderer is `BrowserWindow | null`; the main
  // process does not have a sender frame, so its event is from a
  // MessagePort or no-frame context. The agent subprocess drives us
  // via direct calls (not ipcMain), so this IPC path is renderer-only
  // by default. Privileged calls MUST come from the main process or a
  // trusted port.
  const sender = event.sender;
  if (!sender || sender.isDestroyed?.()) return false;
  return false;
}

// =============================================================================
// Handler registration
// =============================================================================

export function registerProviderIpcHandlers(opts?: {
  store?: ProviderStore;
}): void {
  const store = opts?.store ?? getProviderStore();

  // Lazy migrate on first call.
  store.migrateAllLegacyProviders();

  // --- list (masked) ---
  ipcMain.handle('provider:listLlm', () => {
    return store.listLlmProviders().map(toMaskedDto);
  });

  // --- get one (masked) ---
  ipcMain.handle('provider:getLlm', (_event, id: string) => {
    const p = store.getLlmProvider(id);
    return p ? toMaskedDto(p) : null;
  });

  // --- upsert ---
  ipcMain.handle('provider:upsertLlm', (_event, llm: LlmProvider) => {
    const r = store.upsertLlmProvider(llm);
    if (!r.ok) {
      logger.warn('provider:upsertLlm validation failed', { code: r.code, message: r.message }, LogComponent.AgentCommunicator);
      return { ok: false, code: r.code, message: redactSecrets(r.message) };
    }
    return { ok: true, provider: toMaskedDto(llm) };
  });

  // --- delete ---
  ipcMain.handle('provider:deleteLlm', (_event, id: string) => {
    return store.deleteLlmProvider(id);
  });

  // --- set default ---
  ipcMain.handle('provider:setDefaultLlm', (_event, payload: { id: string | null }) => {
    return store.setDefaultLlmProvider(payload?.id ?? null);
  });

  // --- get default (masked) ---
  ipcMain.handle('provider:getDefault', () => {
    const p = store.getDefaultLlmProvider();
    return p ? toMaskedDto(p) : null;
  });

  // --- set memory worker provider ---
  ipcMain.handle('provider:setMemory', (_event, payload: { id: string | null; modelId?: string | null }) => {
    const ok = store.setMemoryLlmProvider(payload?.id ?? null);
    // Persist the model override alongside the provider id.
    store.setMemoryModel(payload?.modelId ?? null);
    return ok;
  });

  // --- get memory worker provider (masked) ---
  ipcMain.handle('provider:getMemory', () => {
    const p = store.getMemoryLlmProvider();
    if (!p) return null;
    return { ...toMaskedDto(p), memoryModelId: store.getMemoryModel() };
  });

  // --- get active runtime config (privileged) ---
  ipcMain.handle(
    'provider:getActiveRuntimeConfig',
    async (event, payload: { modelId: string; capabilities?: ModelCapability }) => {
      if (!isPrivilegedCaller(event)) {
        // Renderer should not receive secrets. We fail closed.
        return {
          ok: false,
          code: 'permission.denied',
          message: 'getActiveRuntimeConfig is privileged',
        };
      }
      const r = await store.getActiveProviderRuntimeConfig(
        payload?.modelId ?? '',
        payload?.capabilities,
      );
      if ('error' in r) {
        return { ok: false, code: r.code, message: redactSecrets(r.error) };
      }
      return { ok: true, runtimeConfig: r };
    },
  );

  // --- get runtime config by id (privileged) ---
  ipcMain.handle(
    'provider:getRuntimeConfig',
    async (
      event,
      payload: { providerId: string; modelId: string; capabilities?: ModelCapability },
    ) => {
      if (!isPrivilegedCaller(event)) {
        return {
          ok: false,
          code: 'permission.denied',
          message: 'getRuntimeConfig is privileged',
        };
      }
      const r = await store.getProviderRuntimeConfig(
        payload?.providerId,
        payload?.modelId,
        payload?.capabilities,
      );
      if ('error' in r) {
        return { ok: false, code: r.code, message: redactSecrets(r.error) };
      }
      return { ok: true, runtimeConfig: r };
    },
  );

  // --- test provider (returns health status, no secrets) ---
  ipcMain.handle('provider:test', async (_event, payload: { providerId: string; presetKey?: string }) => {
    const status = await store.testProvider(payload?.providerId, payload?.presetKey);
    // Defense in depth: also redact the message field.
    return { ...status, message: redactSecrets(status.message) };
  });

  // --- test model (returns health status, no secrets) ---
  ipcMain.handle('provider:testModel', async (_event, payload: { providerId: string; modelId: string }) => {
    const status = await store.testModel(payload?.providerId, payload?.modelId);
    return { ...status, message: redactSecrets(status.message) };
  });

  // --- sync models (returns capabilities, no secrets) ---
  ipcMain.handle('provider:syncModels', async (_event, payload: { providerId: string; presetKey?: string }) => {
    return store.syncProviderModels(payload?.providerId, payload?.presetKey);
  });

  // --- upsert model capability (no secrets) ---
  ipcMain.handle('provider:upsertModelCapability', async (_event, capability: ModelCapability) => {
    return await store.upsertModelCapability(capability);
  });

  // --- list model capabilities by provider (Phase 3; merged baseline + DB overrides) ---
  ipcMain.handle('provider:listModelCapabilities', async (_event, payload: { providerId: string }) => {
    return await store.listModelCapabilitiesMerged(payload?.providerId);
  });

  // --- get a single capability record (Phase 3) ---
  ipcMain.handle('provider:getModelCapability', async (_event, payload: { providerId: string; modelId: string }) => {
    // Return the merged runtime capability (config marker > DB override >
    // built-in baseline) so the chat context ring and the edit page
    // agree with what the session agent actually uses.
    return await store.resolveRuntimeCapability(payload?.providerId, payload?.modelId);
  });

  // --- delete a capability record (Phase 3) ---
  ipcMain.handle('provider:deleteModelCapability', async (_event, payload: { providerId: string; modelId: string }) => {
    return await store.deleteModelCapability(payload?.providerId, payload?.modelId);
  });

  // --- third-party OAuth login & model injection (OpenAI Codex / OpenRouter) ---
  const hostProviderApi = createHostLocalProviderManagementApi();

  ipcMain.handle('provider:oauthStart', async (_event, input: HostProviderOAuthStartInput) => {
    const status = await hostProviderApi.startProviderOAuth!(input);
    if (status.state === 'completed') {
      broadcastProviderChange('config:updated', { type: 'providers' });
    }
    return status;
  });

  ipcMain.handle('provider:oauthStatus', async (_event, payload: { sessionId: string }) => {
    const status = await hostProviderApi.getProviderOAuthStatus!(payload?.sessionId ?? '');
    if (status.state === 'completed') {
      broadcastProviderChange('config:updated', { type: 'providers' });
    }
    return status;
  });

  ipcMain.handle('provider:oauthSubmit', async (_event, input: HostProviderOAuthSubmitInput) => {
    const status = await hostProviderApi.submitProviderOAuthInput!(input);
    if (status.state === 'completed') {
      broadcastProviderChange('config:updated', { type: 'providers' });
    }
    return status;
  });

  ipcMain.handle('provider:oauthCancel', async (_event, payload: { sessionId: string }) => {
    return await hostProviderApi.cancelProviderOAuth!(payload?.sessionId ?? '');
  });

  ipcMain.handle('provider:oauthLogout', async (_event, payload: { providerId: string }) => {
    const res = await hostProviderApi.logoutProviderOAuth!(payload?.providerId ?? '');
    broadcastProviderChange('config:updated', { type: 'providers' });
    return res;
  });

  logger.info('Provider IPC handlers registered', undefined, LogComponent.AgentCommunicator);
}

/** Broadcast a `provider:changed` event to all renderer windows. */
export function broadcastProviderChange(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}
