import { createPluginAudit } from '@duya/host/plugins/audit';
import { createDesktopGatewayControlDelegate, getDesktopGatewayService } from '../gateway/message-bus';
import { createPluginManagementApi } from '@duya/host/plugins/management-api';
import { getPluginManager } from '../plugins/PluginManager';
import { getDesktopPluginServices } from '../plugins/shared-plugin-services';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { resolveDataRoot } from '@duya/data/data-paths';
import { resolveProject } from '../memory-state/projectResolver';
import { ChatTurnReviewStore } from '@duya/data/chat-turn-review-store';
import { ChatTurnSuggestionStore } from '@duya/data/chat-turn-suggestion-store';
import { MainSettingsStore } from '@duya/data/main-settings-store';
import { TerminalHistoryStore } from '@duya/data/terminal-history-store';
import { GatewayUserMapStore } from '@duya/data/gateway-user-map-store';
import { ChannelPersistenceStore } from '@duya/data/channel-persistence-store';
import { AgentProfileStore } from '@duya/data/agent-profile-store';
import { GatewayChannelDirectoryStore } from '@duya/data/gateway-channel-directory-store';
import { GatewayAllowlistStore } from '@duya/data/gateway-allowlist-store';
import { GatewayMessageMirrorStore } from '@duya/data/gateway-message-mirror-store';
import { GatewayThreadStore } from '@duya/data/gateway-thread-store';
import { SendMessageStateStore } from '@duya/data/send-message-state-store';
import { ModelCapabilityStore } from '@duya/data/model-capability-store';
import { AppConnectionStore } from '@duya/data/app-connection-store';
import { PluginSetupStore } from '@duya/data/plugin-setup-store';
import { MainAttachmentStore } from '@duya/data/main-attachment-store';
import { ImportBatchStore } from '@duya/data/import-batch-store';
import { SidebarSectionsStore } from '@duya/data/sidebar-sections-store';
import { ProviderModelPricingStore } from '@duya/data/provider-model-pricing-store';
import { ProviderModelCapabilityStore } from '@duya/data/provider-model-capability-store';
import type {
  HostSessionApiV1,
  HostPermissionRequestApiV1,
  HostToolApprovalApiV1,
  HostTaskApiV1,
  HostProjectApiV1,
  HostSessionInputApiV1,
  HostRunApiV1,
  HostWorkspaceRegistrationApiV1,
  HostLocalSettingsApiV1,
  HostLocalTerminalHistoryApiV1,
  HostLocalGatewayUserMapApiV1,
  HostLocalChannelPersistenceApiV1,
  HostLocalAgentProfileApiV1,
  HostLocalGatewayDirectoryApiV1,
  HostLocalGatewayAllowlistApiV1,
  HostLocalGatewayMessageMirrorApiV1,
  HostLocalGatewayThreadApiV1,
  HostLocalSendMessageStateApiV1,
  HostLocalModelCapabilityApiV1,
  HostLocalAppConnectionApiV1,
  HostLocalPluginSetupApiV1,
  HostLocalSidebarSectionsApiV1,
  HostLocalUsageApiV1,
  HostLocalImportBatchApiV1,
  HostLocalTurnReviewApiV1,
  HostLocalTurnSuggestionApiV1,
  HostLocalMailboxApiV1,
  HostLocalPendingWakeApiV1,
  HostLockApiV1,
  HostHealthApiV1,
  HostLocalProviderModelCapabilityApiV1,
  HostCheckoutObserved,
  HostIntegrationRecord,
  HostIntegrationSyncResult,
  HostSessionCheckoutView,
  HostWorktreeCleanupInput,
  HostWorktreeCleanupResult,
  SessionCheckoutCommand,
  AcceptInputCommand,
  BotDispatchTicket,
  BotSchedulerState,
  DispatchReceipt,
  DispatchReserveOutcome,
  WakeItem,
} from '@duya/agent-protocol';
import type { WorkspaceLifecycleReclaimResult } from '../../contracts/workspace-lifecycle';
import type { HostLocalAttachmentApiV1 } from '@duya/agent-protocol/session-api';
import { HostSessionHttpClient } from '@duya/host/http-client';
import { HostSessionHttpServer } from '@duya/host/http-server';
import { createHostLocalSessionApi } from '@duya/host/local-session-api';
import type { HostLocalSessionApiV1 } from '@duya/host/local-session-api';
import { createHostLocalProjectApi } from '@duya/host/local-project-api';
import type { HostLocalProjectApiV1 } from '@duya/host/local-project-api';
import { createHostLocalRolloutApi } from '@duya/host/local-rollout-api';
import type { HostLocalRolloutApiV1 } from '@duya/host/local-rollout-api';
import { createHostLocalAttachmentApi } from '@duya/host/local-attachment-api';
import { createHostLocalSettingsApi } from '@duya/host/local-settings-api';
import { createHostLocalTerminalHistoryApi } from '@duya/host/local-terminal-history-api';
import { createHostLocalGatewayUserMapApi } from '@duya/host/local-gateway-user-map-api';
import { createHostLocalGatewayDirectoryApi } from '@duya/host/local-gateway-directory-api';
import { createHostLocalGatewayAllowlistApi } from '@duya/host/local-gateway-allowlist-api';
import { createHostLocalGatewayMessageMirrorApi } from '@duya/host/local-gateway-message-mirror-api';
import { createHostLocalGatewayThreadApi } from '@duya/host/local-gateway-thread-api';
import { createHostLocalSendMessageStateApi } from '@duya/host/local-send-message-state-api';
import { createHostLocalModelCapabilityApi } from '@duya/host/local-model-capability-api';
import { createHostLocalProviderModelCapabilityApi } from '@duya/host/local-provider-model-capability-api';
import { createHostLocalProviderCatalogApi } from '@duya/host/local-provider-catalog-api';
import { createHostLocalProviderManagementApi } from '@duya/host/provider-management';
import { createHostLocalAppConnectionApi } from '@duya/host/local-app-connection-api';
import { createHostLocalPluginInventoryApi } from '@duya/host/local-plugin-inventory-api';
import { createHostLocalPluginSetupApi } from '@duya/host/local-plugin-setup-api';
import { createHostPluginAppInstanceApi } from '@duya/host/local-plugin-app-instance-api';
import { createHostPluginAppGrantApi } from '@duya/host/local-plugin-app-grant-api';
import { createHostPluginAppInvocationApi, type HostPluginAppInvocationInternalApi, type HostPluginAppInvocationAuthority } from '@duya/host/local-plugin-app-invocation-api';
import { createDesktopPluginAppAuthority } from '../plugins/plugin-app-authority';
import { createHostLocalSidebarSectionsApi } from '@duya/host/local-sidebar-sections-api';
import { createHostLocalUsageApi } from '@duya/host/local-usage-api';
import { createHostLocalImportBatchApi } from '@duya/host/local-import-batch-api';
import { createHostLocalTurnReviewApi } from '@duya/host/local-turn-review-api';
import { createHostLocalTurnSuggestionApi } from '@duya/host/local-turn-suggestion-api';
import { createHostLocalMailboxApi } from '@duya/host/local-mailbox-api';
import {
  createHostLocalAgentProfileApi,
  createHostLocalChannelPersistenceApi,
  createHostLocalPendingWakeApi,
} from '@duya/host';
import { createHostWorkflowRunApi } from '@duya/host/workflow-run-api';
import { createHostGoalApi } from '@duya/host/goal-api';
import { createHostModeStateApi } from '@duya/host/mode-state-api';
import type { WorkflowRunApiV1 } from '@duya/agent-protocol/workflow-runs';
import type { HostGoalApiV1 } from '@duya/agent-protocol/goals';
import type { HostModeStateApiV1 } from '@duya/agent-protocol/mode-state';
import type { HostResearchApiV1 } from '@duya/agent-protocol/research-api';
import { createHostSessionApi, createHostWorkspaceRegistrationApi } from '@duya/host/session-api';
import { createHostTaskApi } from '@duya/host/task-api';
import { createHostProjectApi } from '@duya/host/project-api';
import { createProjectToolService, type ProjectToolService } from '@duya/host/project/tool-service';
import { createHostSessionInputApi } from '@duya/host/session-input-api';
import { createHostPermissionRequestApi } from '@duya/host/permission-request-api';
import { createHostToolApprovalApi } from '@duya/host/tool-approval-api';
import { createHostLockApi } from '@duya/host/lock-api';
import { createHostRunApi } from '@duya/host/run-api';
import { createDesktopRunExecutionApi } from './desktop-run-execution-api';
import { createDesktopSessionManagementService } from './desktop-session-management';
import { BotDispatchStore, BotSchedulerStore, LOCAL_BOT_OWNER } from '@duya/data';
import { BotChannels, BotDispatcher, readBotPrompt } from '@duya/host';
import { createDesktopBotChannels } from '../channels/bot-channel-runtime';
import type { ChannelInboundEnvelope } from '@duya/agent-protocol/channels';
import type { BotDelivery } from '@duya/agent-protocol';
import type { BotInboxClaimGrant } from '@duya/data';
import { listBots } from '../config/agents';
import { buildManagedWakePrompt, isLegacyWakeSchedulerIdle, setManagedBotWakePort } from '../wake/wake-dispatcher';
import type { WakeRunOutcome } from '../wake/wake-run';
import { createHostResearchApi } from '@duya/host/research-api';
import { createDatabaseWorkspaceAccess } from '@duya/host/workspace-access';
import {
  createHostWorkspaceLifecycleApis,
  type HostWorkspaceLifecycleApis,
} from '@duya/host/workspace-lifecycle-api';
import { SessionCheckoutService } from '@duya/host';
import { resolveRolloutRoot } from '../config/boot-config';
import { getCoreStores, type CoreStores } from '../db/core-connection';
import { getDatabase } from '../db/connection';
import { getLogger, LogComponent } from '../logging/logger';
import { deriveConnectionSlug } from '@duya/plugin-core/mcp/core/alias';
import { requestAgentServerPluginApp } from '../agents/agent-server-lifecycle';
import type { PluginAppInvocationResult, PluginAppMcpDescriptor } from '@duya/agent-protocol';

const HOST = '127.0.0.1' as const;

interface HostApiRuntime {
  readonly apiVersion: 1;
  readonly host: typeof HOST;
  readonly port: number;
  readonly token: string;
  readonly pid: number;
  readonly startedAt: number;
}

export interface DesktopHostApiHandle {
  readonly port: number;
  stop(): Promise<void>;
}

let sessionApiClient: HostSessionHttpClient | null = null;
let desktopSessionManagement: ReturnType<typeof createDesktopSessionManagementService> | null = null;
let desktopSessionManagementStores: CoreStores | null = null;

export function getDesktopSessionManagementService() {
  const stores = getCoreStores();
  if (!desktopSessionManagement || desktopSessionManagementStores !== stores) {
    desktopSessionManagement = createDesktopSessionManagementService({
      stores,
      sessions: getDesktopHostSessionApi(),
      checkoutService: getDesktopCheckoutService(),
    });
    desktopSessionManagementStores = stores;
  }
  return desktopSessionManagement;
}
let desktopCheckoutService: SessionCheckoutService | null = null;
let desktopCheckoutServiceStores: CoreStores | null = null;
let desktopBotScheduler: BotSchedulerStore | null = null;
let desktopBotDispatchStore: BotDispatchStore | null = null;
let desktopBotDispatcher: BotDispatcher | null = null;
let desktopBotChannels: BotChannels | null = null;
/**
 * The checkout controls the db bridge, the HTTP surface and the IPC handlers
 * share. Built from the boot-time core stores — the same singleton every
 * caller already reads — on first use, so a process that serves db actions
 * before (or without) the full Host boot cannot observe "not initialized"
 * for stores it can already see. Rebuilt if the store identity changes,
 * which is what partially-booted test harnesses do between cases.
 */
export function getDesktopCheckoutService(): SessionCheckoutService {
  const stores = getCoreStores();
  if (desktopCheckoutService === null || desktopCheckoutServiceStores !== stores) {
    desktopCheckoutServiceStores = stores;
    desktopCheckoutService = new SessionCheckoutService({
      sessions: stores.sessions,
      runs: stores.runs,
      validateActor: (actor) => {
        if (!actor.runId || actor.epoch === undefined || stores.runs.currentEpoch(actor.runId) !== actor.epoch
          || stores.runs.getRun(actor.runId)?.session_id !== actor.sessionId || stores.runs.getRun(actor.runId)?.status !== 'running') {
          throw new Error('The checkout control attempt is no longer current.');
        }
      },
    });
  }
  return desktopCheckoutService;
}
let runningHandle: DesktopHostApiHandle | null = null;
let startup: Promise<DesktopHostApiHandle> | null = null;
let pluginAppInvocationInternalApi: HostPluginAppInvocationInternalApi | null = null;
let pluginAppInstanceApiRef: ReturnType<typeof createHostPluginAppInstanceApi> | null = null;
let pluginAppGrantApiRef: ReturnType<typeof createHostPluginAppGrantApi> | null = null;
let pluginAppAuthorityRef: HostPluginAppInvocationAuthority | null = null;

async function writeRuntimeFile(filePath: string, runtime: HostApiRuntime): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporaryPath, JSON.stringify(runtime), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function removeOwnedRuntimeFile(filePath: string, runtime: HostApiRuntime): Promise<void> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).pid === runtime.pid &&
      (parsed as Record<string, unknown>).token === runtime.token
    ) {
      await fs.unlink(filePath);
    }
  } catch (error) {
    // A malformed or concurrently replaced descriptor is not ours to remove.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
      throw error;
    }
  }
}

/**
 * Expose Desktop's Host session, timeline, and task services through the same
 * authenticated API used by `duya serve`. Main still owns the database handles.
 */
export function startDesktopHostApi(): Promise<DesktopHostApiHandle> {
  if (runningHandle) return Promise.resolve(runningHandle);
  if (startup) return startup;
  startup = startDesktopHostApiOnce().then((handle) => {
    runningHandle = handle;
    return handle;
  }).finally(() => {
    startup = null;
  });
  return startup;
}

async function startDesktopHostApiOnce(): Promise<DesktopHostApiHandle> {
  const dataRoot = resolveDataRoot();
  const runtimeFilePath = path.join(dataRoot, 'runtime', 'host-api.json');
  const token = randomBytes(32).toString('base64url');
  const stores = getCoreStores();
  const mainDatabase = getDatabase();
  if (!mainDatabase) throw new Error('Main database is not available for Host composition');
  const workspaceAccess = createDatabaseWorkspaceAccess(stores.coreDb.db, stores.workspaces);
  const settings = new MainSettingsStore(mainDatabase);
  const turnReviews = new ChatTurnReviewStore(mainDatabase);
  const turnSuggestions = new ChatTurnSuggestionStore(mainDatabase);
  const api = createHostSessionApi({
    stores,
    rolloutRoot: resolveRolloutRoot(),
    chatTurnReviews: turnReviews,
    permissionSettings: settings,
    warn: (message, fields) => getLogger().warn(message, fields, LogComponent.DB),
    workspaceDatabase: stores.coreDb.db,
    workspaces: workspaceAccess,
  });
  const localAttachmentApi = createHostLocalAttachmentApi({
    stores,
    legacyAttachments: new MainAttachmentStore(mainDatabase),
  });
  // Plan 621: the checkout / integration namespaces. The Desktop's embedded
  // Host answers the SAME routes the headless Host does, so the assembly is
  // the Host's own entry point — a copy here would answer differently from
  // the Host's authority, and the difference would only show up on this
  // surface.
  const workspaceLifecycle = createDesktopHostWorkspaceLifecycleApis(stores);
  // Plugin App authorization: the durable grant ledger plus the installed
  // plugin manifests are the only authority, and both Plugin App APIs read
  // the same one.
  const pluginAppAuthority = createDesktopPluginAppAuthority(stores.appGrants);
  pluginAppAuthorityRef = pluginAppAuthority;
  const pluginAppInstanceApi = createHostPluginAppInstanceApi(stores.appInstances);
  pluginAppInstanceApiRef = pluginAppInstanceApi;
  const pluginAppGrantApi = createHostPluginAppGrantApi({
    store: stores.appGrants,
    authority: pluginAppAuthority,
  });
  pluginAppGrantApiRef = pluginAppGrantApi;
  const workerGenerationByBinding = new Map<string, { generation: number; expiresAt: number }>();
  const workerGenerationByAttempt = new Map<string, number>();
  const pruneExpiredPluginAppBindingGenerations = () => {
    const now = Date.now();
    for (const [bindingId, binding] of workerGenerationByBinding) {
      if (now >= binding.expiresAt) workerGenerationByBinding.delete(bindingId);
    }
  };
  const pluginAppWorker = {
    async describeMcpTools(input: { sessionId: string; runId: string; epoch: number }): Promise<readonly PluginAppMcpDescriptor[]> {
      const response = await requestAgentServerPluginApp({
        operation: 'describe-tools', sessionId: input.sessionId, runId: input.runId, epoch: input.epoch,
      });
      if (!response.success || !('tools' in response.result) || typeof response.result.workerGeneration !== 'number') {
        throw new Error('plugin_app_worker_unavailable');
      }
      workerGenerationByAttempt.set(`${input.sessionId}:${input.runId}:${input.epoch}`, response.result.workerGeneration);
      return response.result.tools;
    },
    async invokeMcpTool(input: {
      sessionId: string; runId: string; epoch: number; bindingId: string; nonce: string;
      toolId: string; schemaRevision: string; capabilityId: string; arguments: Record<string, unknown>; requestId: string;
    }): Promise<PluginAppInvocationResult> {
      pruneExpiredPluginAppBindingGenerations();
      const bindingGeneration = workerGenerationByBinding.get(input.bindingId);
      if (!bindingGeneration) return { ok: false, code: 'worker_unavailable', message: 'The bound worker is no longer available.' };
      const response = await requestAgentServerPluginApp({
        operation: 'invoke-tool', sessionId: input.sessionId, runId: input.runId, epoch: input.epoch,
        workerGeneration: bindingGeneration.generation, bindingId: input.bindingId, nonce: input.nonce, toolId: input.toolId,
        schemaRevision: input.schemaRevision, capabilityId: input.capabilityId, arguments: input.arguments,
      });
      if (!response.success || !('result' in response.result)) {
        return { ok: false, code: 'worker_unavailable', message: response.success ? 'Invalid worker response.' : response.error.message };
      }
      return response.result.result;
    },
  };
  const pluginAppInvocationCore = createHostPluginAppInvocationApi({
    getInstance: (instanceId) => pluginAppInstanceApi.getPluginAppInstance(instanceId),
    authority: pluginAppAuthority,
    worker: pluginAppWorker,
    currentRun: async (sessionId) => {
      const response = await requestAgentServerPluginApp({ operation: 'current-attempt', sessionId });
      if (!response.success || !('attempt' in response.result) || response.result.attempt === null) return null;
      const { runId, epoch, workerGeneration } = response.result.attempt;
      const run = stores.runs.getRun(runId);
      const currentEpoch = stores.runs.currentEpoch(runId);
      if (!run || run.session_id !== sessionId || run.status !== 'running' || currentEpoch !== epoch) return null;
      workerGenerationByAttempt.set(`${sessionId}:${runId}:${epoch}`, workerGeneration);
      return { runId, epoch };
    },
    isCurrentRun: async (sessionId, runId, epoch) => {
      const run = stores.runs.getRun(runId);
      if (!run || run.session_id !== sessionId || run.status !== 'running' || stores.runs.currentEpoch(runId) !== epoch) return false;
      const workerGeneration = workerGenerationByAttempt.get(`${sessionId}:${runId}:${epoch}`);
      if (!workerGeneration) return false;
      const response = await requestAgentServerPluginApp({ operation: 'validate-attempt', sessionId, runId, epoch, workerGeneration });
      return response.success && 'current' in response.result && response.result.current;
    },
  });
  const pluginAppInvocationApi = {
    ...pluginAppInvocationCore,
    async bindPluginAppInvocation(input: Parameters<typeof pluginAppInvocationCore.bindPluginAppInvocation>[0]) {
      const binding = await pluginAppInvocationCore.bindPluginAppInvocation(input);
      // The binding's epoch is the epoch it was minted under, which is the
      // epoch its worker generation was captured for. Re-reading the store's
      // current epoch here would look up a different attempt when the run
      // advanced during the bind, and would bind the caller's request to a
      // worker generation that never served the bind.
      const boundEpoch = pluginAppInvocationCore.bindingEpoch(binding.bindingId);
      const workerGeneration = boundEpoch === null
        ? undefined
        : workerGenerationByAttempt.get(`${binding.sessionId}:${binding.runId}:${boundEpoch}`);
      if (workerGeneration === undefined) {
        await pluginAppInvocationCore.revokePluginAppInvocation(binding.bindingId, binding.nonce);
        throw new Error('plugin_app_worker_replaced');
      }
      pruneExpiredPluginAppBindingGenerations();
      workerGenerationByBinding.set(binding.bindingId, { generation: workerGeneration, expiresAt: Date.now() + 5 * 60_000 });
      return binding;
    },
    async revokePluginAppInvocation(bindingId: string, nonce: string) {
      workerGenerationByBinding.delete(bindingId);
      return pluginAppInvocationCore.revokePluginAppInvocation(bindingId, nonce);
    },
  };
  pluginAppInvocationInternalApi = pluginAppInvocationApi;
  const runApi = createHostRunApi(stores);
  const botScheduler = new BotSchedulerStore(stores.coreDb.db);
  const botDispatchStore = new BotDispatchStore(stores.coreDb.db);
  const runExecutionApi = createDesktopRunExecutionApi({
    getSessionForRun: async (runId) => (await runApi.getAgentRun(runId))?.sessionId ?? null,
  });
  const botChannels = createDesktopBotChannels({
    outbox: stores.botOutbox,
    runs: stores.runs,
    accept: (command) => botDispatcher.accept(command),
  });
  const botDispatcher = new BotDispatcher({
    ownerId: LOCAL_BOT_OWNER,
    store: botDispatchStore,
    scheduler: botScheduler,
    control: {
      blockedBy: (sessionId, holder) => {
        const lease = stores.sessionControlLeases.read(sessionId);
        if (lease === null) return null;
        if (lease.holderKind === holder.kind && lease.holderId === holder.id) return null;
        return 'control_lease_held';
      },
    },
    settleInput: (entry, runId) => botChannels.complete(entry, runId),
    pollDeliveries: () => botChannels.poll(),
    hasDeliveries: () => botChannels.hasWork(),
    runs: stores.runs,
    execution: runExecutionApi,
    resolveInput: async (entry) => {
      const payload = entry.payloadJson === null ? null : JSON.parse(entry.payloadJson) as { prompt?: unknown; wakeItem?: WakeItem };
      const item = payload?.wakeItem;
      const prompt = typeof payload?.prompt === 'string' ? readBotPrompt(entry.payloadJson)
        : item ? buildManagedWakePrompt(item) : '';
      if (!prompt.trim()) throw new Error('unreconstructable_bot_input');
      const userLane = entry.lane === 'user';
      const attachments = item?.payload.kind === 'user' ? item.payload.attachments : undefined;
      return {
        sessionId: `bot:${entry.botId}`,
        prompt,
        agentProfileId: entry.botId,
        origin: userLane ? 'user' : entry.lane === 'agent' ? 'agent' : 'background',
        options: { agentProfileId: entry.botId, ...(!userLane ? { wakeRun: true } : {}) },
        ...(attachments === undefined ? {} : { attachments }),
      };
    },
    validateBot: async (botId) => {
      if (!listBots().some((bot) => bot.id === botId)) throw new Error('unknown_bot');
    },
    logger: { error: (message, error) => getLogger().error(message, error, undefined, LogComponent.AgentProcess) },
  });
  desktopBotScheduler = botScheduler;
  desktopBotDispatchStore = botDispatchStore;
  desktopBotDispatcher = botDispatcher;
  desktopBotChannels = botChannels;
  const acceptManagedWake = (sessionId: string, item: WakeItem): 'added' | 'merged' | 'deduped' => {
    const botId = sessionId.startsWith('bot:') ? sessionId.slice(4) : '';
    if (!botId || !listBots().some((bot) => bot.id === botId)) throw new Error('unknown_bot');
    const eventId = item.payload.kind === 'user' ? item.payload.messageId ?? item.id.replace(/^user:/, '') : item.id;
    const result = botScheduler.withEpoch(botScheduler.get(botId, LOCAL_BOT_OWNER), () => {
      const accepted = botDispatchStore.inbox.accept({
        ownerId: LOCAL_BOT_OWNER,
        botId,
        source: item.source,
        sourceEventId: eventId,
        lane: item.lane,
        title: item.payload.kind === 'user' ? item.payload.text?.slice(0, 120) ?? null : item.id,
        payloadJson: JSON.stringify({ wakeItem: item }),
      });
      if (item.lane === 'user') {
        const active = stores.runs.listRunsBySession(sessionId).find((run) =>
          run.terminal === null && (run.origin === 'background' || run.origin === 'agent'));
        if (active) {
          const source = botDispatchStore.outstanding(LOCAL_BOT_OWNER).find((entry) => {
            if (entry.botId !== botId || entry.status !== 'dispatched' || entry.id === accepted.entry.id || !entry.dispatchKey) return false;
            return botDispatchStore.inbox.lookupReceipt(entry.dispatchKey)?.runId === active.id;
          });
          if (source) {
            let redriveCount = 0;
            try {
              const sourcePayload = source.payloadJson ? JSON.parse(source.payloadJson) as { wakeItem?: { redriveCount?: unknown } } : null;
              if (typeof sourcePayload?.wakeItem?.redriveCount === 'number') redriveCount = sourcePayload.wakeItem.redriveCount;
            } catch { /* malformed payload becomes an explicit recovery obligation during reconciliation */ }
            botScheduler.requestPreemption({
              ownerId: LOCAL_BOT_OWNER, botId, sourceInboxId: source.id,
              sourceRunId: active.id, redriveCount: Math.min(3, Math.max(0, redriveCount)),
            });
          }
        }
      }
      return accepted;
    });
    return result.deduplicated ? 'deduped' : 'added';
  };
  setManagedBotWakePort({
    isHostOwned: (botId) => botScheduler.get(botId, LOCAL_BOT_OWNER).mode === 'host',
    accept: acceptManagedWake,
    dispatch: async (sessionId, item): Promise<WakeRunOutcome> => {
      acceptManagedWake(sessionId, item);
      const botId = sessionId.slice(4);
      const eventId = item.payload.kind === 'user' ? item.payload.messageId ?? item.id.replace(/^user:/, '') : item.id;
      while (true) {
        const entry = botDispatchStore.inbox.findBySourceEvent(LOCAL_BOT_OWNER, botId, item.source, eventId);
        if (!entry || entry.status === 'dead_letter') return { output: '', events: [] };
        const receipt = entry.dispatchKey ? botDispatchStore.inbox.lookupReceipt(entry.dispatchKey) : null;
        const run = receipt ? stores.runs.getRun(receipt.runId) : null;
        if (run?.terminal !== null && run !== null) {
          const events = stores.runs.listEvents(run.id).map((row) => {
            const envelope = JSON.parse(row.envelope_json) as { payload?: { type?: string; text?: string } };
            const payload = envelope.payload ?? {};
            return { type: typeof payload.type === 'string' ? payload.type : 'unknown', data: payload };
          });
          return { output: events.filter((event) => event.type === 'assistant.text_block')
            .map((event) => typeof event.data?.text === 'string' ? event.data.text : '').join(''), events };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    cancel: (sessionId, messageId) => {
      const botId = sessionId.startsWith('bot:') ? sessionId.slice(4) : '';
      if (!botId) return false;
      const entry = botDispatchStore.inbox.findBySourceEvent(LOCAL_BOT_OWNER, botId, 'user.message', messageId);
      return entry?.status === 'pending'
        ? botDispatchStore.inbox.deadLetter(entry.id, 'cancelled_by_user').state === 'applied'
        : false;
    },
  });
  // Loaded lazily on purpose: the session handoff needs the main window, and
  // the window manager drags `electron` into this module's import graph. This
  // file is imported by every Desktop module that talks to the Host, and unit
  // tests mock `electron` partially — a static edge to the window manager
  // would evaluate the real `electron` bindings in every such suite.
  const { createDesktopSessionHandoffApi } = await import('../sessions/session-handoff');
  // The options object is a variable, not an inline literal: the session
  // handoff below is the Desktop's answer to the Host's OPTIONAL
  // session-handoff capability, and it reaches the Host through the option
  // slot the Host reads it from.
  const hostApiOptions = {
    api,
    localSessionApi: createHostLocalSessionApi({
      stores,
      sessions: api,
    }),
    localProjectApi: createHostLocalProjectApi({
      resolveProjectPath: (input) => {
        const resolved = resolveProject({
          workingDirectory: input.workingDirectory,
          agent_profile_id: input.agentProfileId ?? undefined,
          cwd: input.cwd,
          workspaceOverridesPath: input.workspaceOverridesPath,
          memoryDb: stores.coreDb.db,
        });
        return {
          projectId: resolved.project_id,
          canonicalRoot: resolved.canonical_root,
          resolutionSource: resolved.resolution_source,
          aliasKind: resolved.alias_kind,
          absoluteNormalizedPath: resolved.absolute_normalized_path,
        };
      },
    }),
    localRolloutApi: createHostLocalRolloutApi({ stores, sessions: api, rolloutRoot: resolveRolloutRoot() }),
    localAttachmentApi,
    localSettingsApi: createHostLocalSettingsApi(settings),
    localTerminalHistoryApi: createHostLocalTerminalHistoryApi(new TerminalHistoryStore(mainDatabase)),
    localGatewayUserMapApi: createHostLocalGatewayUserMapApi(new GatewayUserMapStore(mainDatabase)),
    localChannelPersistenceApi: createHostLocalChannelPersistenceApi(new ChannelPersistenceStore(mainDatabase)),
    localAgentProfileApi: createHostLocalAgentProfileApi(new AgentProfileStore(mainDatabase)),
    localGatewayDirectoryApi: createHostLocalGatewayDirectoryApi(new GatewayChannelDirectoryStore(mainDatabase)),
    localGatewayAllowlistApi: createHostLocalGatewayAllowlistApi(new GatewayAllowlistStore(mainDatabase)),
    localGatewayMessageMirrorApi: createHostLocalGatewayMessageMirrorApi(new GatewayMessageMirrorStore(mainDatabase)),
    localGatewayThreadApi: createHostLocalGatewayThreadApi(new GatewayThreadStore(mainDatabase)),
    localSendMessageStateApi: createHostLocalSendMessageStateApi(new SendMessageStateStore(mainDatabase)),
    localModelCapabilityApi: createHostLocalModelCapabilityApi(new ModelCapabilityStore(mainDatabase)),
    localProviderModelCapabilityApi: createHostLocalProviderModelCapabilityApi(
      new ProviderModelCapabilityStore(mainDatabase),
    ),
    localProviderCatalogApi: createHostLocalProviderCatalogApi(),
    // Same write side the standalone Host serves, so a CLI attached to the
    // Desktop's Host manages providers exactly as it manages its own.
    localProviderManagementApi: createHostLocalProviderManagementApi(),
    localAppConnectionApi: createHostLocalAppConnectionApi(
      new AppConnectionStore(mainDatabase, deriveConnectionSlug),
    ),
    localPluginSetupApi: createHostLocalPluginSetupApi(new PluginSetupStore(mainDatabase)),
    // The plugin inventory the CLI's `/plugin` reads. The Desktop reads the
    // same registry through its own page, so both surfaces see one list.
    localPluginInventoryApi: createHostLocalPluginInventoryApi(),
    pluginManagementApi: createPluginManagementApi(getPluginManager(), getDesktopPluginServices()),
    pluginManagementAudit: createPluginAudit(resolveDataRoot(), (m, d) => getLogger().warn(m, d, LogComponent.Main)),
    pluginAppInstanceApi,
    pluginAppGrantApi,
    pluginAppInvocationApi,
    localSidebarSectionsApi: createHostLocalSidebarSectionsApi(new SidebarSectionsStore(mainDatabase)),
    localUsageApi: createHostLocalUsageApi({
      stores,
      pricing: new ProviderModelPricingStore(mainDatabase),
    }),
    localImportBatchApi: createHostLocalImportBatchApi(new ImportBatchStore(mainDatabase)),
    localTurnReviewApi: createHostLocalTurnReviewApi(turnReviews),
    localTurnSuggestionApi: createHostLocalTurnSuggestionApi(turnSuggestions),
    localMailboxApi: createHostLocalMailboxApi(stores.mailbox),
    localPendingWakeApi: createHostLocalPendingWakeApi(stores.wakes),
    workflowRunApi: createHostWorkflowRunApi(stores),
    runApi,
    // The Host surface is the only Host a second client (the TUI) can attach
    // to, because this process owns the database. Execution itself stays where
    // it already lives — the Agent Server — so this forwards instead of
    // starting a second orchestrator in Electron main.
    runExecutionApi,
    goalApi: createHostGoalApi(stores),
    modeStateApi: createHostModeStateApi(stores),
    taskApi: createHostTaskApi(stores, stores.projects),
    projectApi: createHostProjectApi(stores.projects, stores.tasks, {
      sessions: stores.sessions,
      spawnEdges: stores.spawnEdges,
    }),
    // R1.2: the durable Session inputs and the per-session control lease.
    //
    // The identity is bound HERE and not per request. The Desktop's Host is
    // reached with the Host's own bearer token, so the caller is the local
    // user — and the lease is exactly the thing that decides who may direct a
    // session, so it must not be something a request could name for itself.
    //
    // There is no delivery port: the Desktop's chat pipeline is its input
    // path, and giving it a second one would be the parallel-authority bug
    // this service exists to end. What the Desktop needs from here is the
    // lease — the authority on who may take a working session over.
    sessionInputApi: createHostSessionInputApi({
      stores,
      actor: { kind: 'user', id: 'local' },
    }),
    researchApi: createHostResearchApi(stores),
    permissionRequestApi: createHostPermissionRequestApi(stores),
    toolApprovalApi: createHostToolApprovalApi(mainDatabase),
    lockApi: createHostLockApi(stores),
    workspaceApi: createHostWorkspaceRegistrationApi(workspaceAccess),
    // Plan 621: the checkout observation / reclaim and the observed PR
    // projection. Without them the Desktop's Host answers these routes with
    // a named 404, which says "this Host cannot observe" — not the same
    // fact as "this session has no checkout".
    checkoutApi: workspaceLifecycle.checkoutApi,
    sessionCheckoutApi: { control: (id: string, command: SessionCheckoutCommand) => getDesktopCheckoutService().control(id, command) },
    integrationApi: workspaceLifecycle.integrationApi,
    integrationSync: workspaceLifecycle.integrationSync,
    host: HOST,
    token,
    // "Open this session in the desktop app" — how a CLI's `/app` reaches
    // the running app through the Host it is attached to.
    sessionHandoffApi: createDesktopSessionHandoffApi(),
    gatewayControlApi: createDesktopGatewayControlDelegate(),
  };
  const server = new HostSessionHttpServer(hostApiOptions);

  await server.listen();
  const runtime: HostApiRuntime = {
    apiVersion: 1,
    host: HOST,
    port: server.port,
    token,
    pid: process.pid,
    startedAt: Date.now(),
  };

  try {
    await writeRuntimeFile(runtimeFilePath, runtime);
  } catch (error) {
    await server.close().catch(() => undefined);
    throw error;
  }

  const client = new HostSessionHttpClient(`http://${HOST}:${server.port}`, token);
  sessionApiClient = client;
  desktopSessionManagement = null;
  botDispatcher.start();

  // `PluginManager.listInstalled()` is a synchronous read model consumed by
  // MCP and capability discovery. Warm its setup-state projection only after
  // the Host API client is ready; setup values remain Host-owned.
  try {
    const { getPluginManager } = await import('../plugins/PluginManager');
    await getPluginManager().refreshSetupValuesCache();
  } catch (error) {
    getLogger().warn(
      'Could not initialize plugin setup-state cache from Host',
      { error: String(error) },
      LogComponent.Main,
    );
  }

  let stopped = false;
  const handle: DesktopHostApiHandle = {
    port: server.port,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      try {
        await getDesktopGatewayService().close();
        await botDispatcher.close();
        await server.close();
      } finally {
        if (desktopBotDispatcher === botDispatcher) desktopBotDispatcher = null;
        if (desktopBotChannels === botChannels) desktopBotChannels = null;
        if (desktopBotScheduler === botScheduler) desktopBotScheduler = null;
        if (desktopBotDispatchStore === botDispatchStore) desktopBotDispatchStore = null;
        setManagedBotWakePort(null);
        if (sessionApiClient === client) {
          sessionApiClient = null;
          desktopSessionManagement = null;
          desktopSessionManagementStores = null;
          desktopProjectToolService = null;
          desktopProjectToolServiceStores = null;
        }
        if (runningHandle === handle) runningHandle = null;
        if (pluginAppInvocationInternalApi === pluginAppInvocationApi) pluginAppInvocationInternalApi = null;
        if (pluginAppInstanceApiRef === pluginAppInstanceApi) pluginAppInstanceApiRef = null;
        if (pluginAppGrantApiRef === pluginAppGrantApi) pluginAppGrantApiRef = null;
        if (pluginAppAuthorityRef === pluginAppAuthority) pluginAppAuthorityRef = null;
        await removeOwnedRuntimeFile(runtimeFilePath, runtime);
      }
    },
  };
  return handle;
}

export function getDesktopHostSessionApi(): HostSessionApiV1 & HostWorkspaceRegistrationApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host session API is not running');
  return sessionApiClient;
}

/**
 * The Host client's workspace-lifecycle half (plan 621).
 *
 * The Desktop's main process talks to the Host it embeds through the same
 * authenticated HTTP client every other Host capability uses, and the
 * checkout / integration methods are part of that client. This accessor hands
 * out exactly the surface the renderer needs: no second client, and no
 * mapping rebuilt here.
 */
export interface DesktopHostWorkspaceLifecycleApi {
  controlSessionCheckout(sessionId: string, command: import('@duya/agent-protocol').SessionCheckoutCommand): Promise<import('@duya/agent-protocol').SessionCheckoutResult>;
  observeCheckoutForSession(sessionId: string): Promise<HostSessionCheckoutView>;
  observeCheckoutByRoot(root: string): Promise<HostCheckoutObserved>;
  requestCheckoutReclaim(root: string): Promise<WorkspaceLifecycleReclaimResult>;
  cleanupCheckouts(input: HostWorktreeCleanupInput): Promise<HostWorktreeCleanupResult>;
  observeIntegrationsForSession(sessionId: string): Promise<readonly HostIntegrationRecord[]>;
  syncIntegrations(sessionId: string): Promise<HostIntegrationSyncResult>;
}

export function getDesktopHostWorkspaceLifecycleApi(): DesktopHostWorkspaceLifecycleApi {
  if (!sessionApiClient) throw new Error('Desktop Host API is not running');
  return sessionApiClient;
}

/**
 * The workspace-lifecycle namespaces the Desktop's Host serves (plan 621).
 *
 * The Desktop's embedded Host is a second Host for the same routes the
 * headless one serves, and the two must not drift: an assembly copied here
 * would answer differently from the Host's own authority, and the difference
 * would only ever show up on this surface.
 *
 * So the assembly is the Host's entry point, and this function is only the
 * mapping from the Desktop's stores onto the three facts the namespaces read:
 * where a session works, what its runs are, and the observed-PR projection.
 * One place, so a store rename breaks here rather than in two call sites.
 */
export function createDesktopHostWorkspaceLifecycleApis(
  stores: CoreStores,
): HostWorkspaceLifecycleApis {
  return createHostWorkspaceLifecycleApis({
    sessions: stores.sessions,
    runs: stores.runs,
    integrations: stores.integrations,
  });
}

export function getDesktopHostLocalSessionApi(): HostLocalSessionApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local session API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalProjectApi(): HostLocalProjectApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local project API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalRolloutApi(): HostLocalRolloutApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local rollout API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalAttachmentApi(): HostLocalAttachmentApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local attachment API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalSettingsApi(): HostLocalSettingsApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local settings API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalTerminalHistoryApi(): HostLocalTerminalHistoryApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host terminal history API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalGatewayUserMapApi(): HostLocalGatewayUserMapApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host Gateway user-map API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalChannelPersistenceApi(): HostLocalChannelPersistenceApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host channel persistence API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalAgentProfileApi(): HostLocalAgentProfileApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host Agent profile API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalGatewayDirectoryApi(): HostLocalGatewayDirectoryApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host Gateway directory API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalGatewayAllowlistApi(): HostLocalGatewayAllowlistApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host Gateway allow-list API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalGatewayMessageMirrorApi(): HostLocalGatewayMessageMirrorApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host Gateway message-mirror API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalGatewayThreadApi(): HostLocalGatewayThreadApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host Gateway thread API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalSendMessageStateApi(): HostLocalSendMessageStateApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host message-card state API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalModelCapabilityApi(): HostLocalModelCapabilityApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host model-capability API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalProviderModelCapabilityApi(): HostLocalProviderModelCapabilityApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host provider model-capability API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalAppConnectionApi(): HostLocalAppConnectionApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host App Connection API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalPluginSetupApi(): HostLocalPluginSetupApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host plugin-setup API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalSidebarSectionsApi(): HostLocalSidebarSectionsApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host sidebar sections API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalUsageApi(): HostLocalUsageApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host usage API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalImportBatchApi(): HostLocalImportBatchApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host import-batch API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalTurnReviewApi(): HostLocalTurnReviewApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host turn-review API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalTurnSuggestionApi(): HostLocalTurnSuggestionApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host turn-suggestion API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalMailboxApi(): HostLocalMailboxApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local mailbox API is not running');
  return sessionApiClient;
}

export function getDesktopHostLocalPendingWakeApi(): HostLocalPendingWakeApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host local pending-wake API is not running');
  return sessionApiClient;
}

export function getDesktopHostWorkflowRunApi(): WorkflowRunApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host workflow run API is not running');
  return sessionApiClient;
}

export function getDesktopHostGoalApi(): HostGoalApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host goal API is not running');
  return sessionApiClient;
}

export function getDesktopHostPluginAppInvocationApi(): HostPluginAppInvocationInternalApi {
  if (!pluginAppInvocationInternalApi) throw new Error('Desktop Host Plugin App invocation API is not running');
  return pluginAppInvocationInternalApi;
}

export function getDesktopHostPluginAppInstanceApi(): ReturnType<typeof createHostPluginAppInstanceApi> {
  if (!pluginAppInstanceApiRef) throw new Error('Desktop Host Plugin App instance API is not running');
  return pluginAppInstanceApiRef;
}

export function getDesktopHostPluginAppGrantApi(): ReturnType<typeof createHostPluginAppGrantApi> {
  if (!pluginAppGrantApiRef) throw new Error('Desktop Host Plugin App grant API is not running');
  return pluginAppGrantApiRef;
}

export function getDesktopHostPluginAppAuthority(): HostPluginAppInvocationAuthority {
  if (!pluginAppAuthorityRef) throw new Error('Desktop Host Plugin App authority is not running');
  return pluginAppAuthorityRef;
}

export function getDesktopHostModeStateApi(): HostModeStateApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host mode-state API is not running');
  return sessionApiClient;
}

export function getDesktopHostTaskApi(): HostTaskApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host task API is not running');
  return sessionApiClient;
}

export function getDesktopHostProjectApi(): HostProjectApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host project API is not running');
  return sessionApiClient;
}

let desktopProjectToolService: ProjectToolService | null = null;
let desktopProjectToolServiceStores: CoreStores | null = null;

export function getDesktopProjectToolService(): ProjectToolService {
  const stores = getCoreStores();
  if (desktopProjectToolService === null || desktopProjectToolServiceStores !== stores) {
    desktopProjectToolService = createProjectToolService({
      stores: { projects: stores.projects, tasks: stores.tasks },
      projectApi: getDesktopHostProjectApi(),
    });
    desktopProjectToolServiceStores = stores;
  }
  return desktopProjectToolService;
}

/**
 * The R1.2 Session input service, reached the same way everything else is.
 *
 * The Desktop's Host is the only authority on the control lease, so the
 * Desktop asks it over the same loopback the project API uses rather than
 * reading the lease table itself. A surface that read the table would be a
 * second authority the moment the Host shortened a lease.
 */
export function getDesktopHostSessionInputApi(): HostSessionInputApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host session input API is not running');
  return sessionApiClient;
}

export function getDesktopHostPermissionRequestApi(): HostPermissionRequestApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host permission request API is not running');
  return sessionApiClient;
}

export function getDesktopHostToolApprovalApi(): HostToolApprovalApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host tool-approval API is not running');
  return sessionApiClient;
}

export function getDesktopHostLockApi(): HostLockApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host lock API is not running');
  return sessionApiClient;
}

export function getDesktopHostHealthApi(): HostHealthApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host health API is not running');
  return sessionApiClient;
}

export function getDesktopHostRunApi(): HostRunApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host run API is not running');
  return sessionApiClient;
}

export async function acceptDesktopBotInput(command: AcceptInputCommand) {
  if (!desktopBotDispatcher) throw new Error('Desktop Bot scheduler is not running');
  return desktopBotDispatcher.accept(command);
}

export function getDesktopBotSchedulerState(botId: string): BotSchedulerState {
  if (!desktopBotScheduler) throw new Error('Desktop Bot scheduler is not running');
  if (!listBots().some((bot) => bot.id === botId)) throw new Error('unknown_bot');
  return desktopBotScheduler.get(botId, LOCAL_BOT_OWNER);
}

/** Called only from a trusted per-Bot connector after its sender filter. */
export async function acceptDesktopBotChannel(botId: string, envelope: ChannelInboundEnvelope) {
  if (!desktopBotChannels) throw new Error('bot_channel_runtime_unavailable');
  return desktopBotChannels.acceptInbound(botId, envelope);
}

export function isDesktopManagedChannelTurn(botId: string): boolean {
  return desktopBotDispatchStore?.outstanding(LOCAL_BOT_OWNER).some((entry) =>
    entry.botId === botId && entry.source.startsWith('channel:') && ['claimed', 'dispatched'].includes(entry.status)
    && desktopBotDispatchStore!.inbox.lookupReceipt(`bot-inbox:${entry.id}`) !== null) ?? false;
}

export function queueDesktopBotChannelReply(sessionId: string, address: string,
  outbound: import('@duya/agent-protocol/channels').ChannelOutboundMessage,
  caller?: { sessionId: string; runId: string; epoch: number }): BotDelivery | null {
  const botId = sessionId.startsWith('bot:') ? sessionId.slice(4) : '';
  if (!botId || !isDesktopManagedChannelTurn(botId)) return null;
  if (!caller || caller.sessionId !== sessionId || !desktopBotChannels || !desktopBotDispatchStore) throw new Error('bot_delivery_attempt_fenced');
  const entry = desktopBotDispatchStore.outstanding(LOCAL_BOT_OWNER).find((row) => row.botId === botId
    && row.source.startsWith('channel:') && desktopBotDispatchStore!.inbox.lookupReceipt(`bot-inbox:${row.id}`)?.runId === caller.runId);
  if (!entry) throw new Error('bot_delivery_attempt_fenced');
  return desktopBotChannels.queueReply(entry, caller.runId, caller.epoch, address, outbound);
}

export function listDesktopBotDeliveries(botId: string): BotDelivery[] {
  if (!desktopBotChannels) throw new Error('bot_channel_runtime_unavailable');
  if (!listBots().some((bot) => bot.id === botId)) throw new Error('unknown_bot');
  return desktopBotChannels.list(botId);
}

export function switchDesktopBotScheduler(botId: string, mode: 'legacy' | 'host', expectedEpoch: number): BotSchedulerState {
  if (!desktopBotScheduler || !desktopBotDispatchStore) throw new Error('Desktop Bot scheduler is not running');
  if (desktopBotChannels?.list(botId).some((row) => ['pending', 'sending', 'unknown'].includes(row.status))) {
    throw new Error('bot_scheduler_busy: reconcile channel deliveries before ownership transfer');
  }
  if (mode === 'host') {
    if (!isLegacyWakeSchedulerIdle(`bot:${botId}`)
        || getCoreStores().wakes.listForAgent(botId).length > 0) {
      throw new Error('bot_scheduler_busy: drain legacy wake work before migration');
    }
    if (desktopBotDispatchStore.inbox.hasActiveForBot(LOCAL_BOT_OWNER, botId)) {
      throw new Error('bot_scheduler_busy: settle or review existing inbox work before migration');
    }
  }
  return desktopBotScheduler.switch(botId, mode, expectedEpoch, LOCAL_BOT_OWNER);
}

export function cancelDesktopBotInput(botId: string, sourceEventId: string): boolean {
  if (!desktopBotDispatchStore) return false;
  const entry = desktopBotDispatchStore.inbox.findBySourceEvent(
    LOCAL_BOT_OWNER,
    botId,
    'user.message',
    sourceEventId,
  );
  if (!entry || entry.status !== 'pending') return false;
  return desktopBotDispatchStore.inbox.deadLetter(entry.id, 'cancelled_by_user').state === 'applied';
}

function currentDesktopBotGrant(ticket: BotDispatchTicket): BotInboxClaimGrant | null {
  if (!desktopBotScheduler || !desktopBotDispatchStore || !ticket || typeof ticket !== 'object') return null;
  const scheduler = ticket.scheduler;
  if (!scheduler || scheduler.ownerId !== LOCAL_BOT_OWNER || scheduler.mode !== 'host'
      || typeof scheduler.botId !== 'string' || !Number.isSafeInteger(scheduler.epoch)
      || typeof ticket.inboxId !== 'string' || typeof ticket.leaseOwner !== 'string'
      || !Number.isSafeInteger(ticket.leaseEpoch)) return null;
  if (!desktopBotScheduler.current(scheduler)) return null;
  const entry = desktopBotDispatchStore.inbox.getById(ticket.inboxId);
  if (!entry || entry.ownerId !== LOCAL_BOT_OWNER || entry.botId !== scheduler.botId
      || entry.status !== 'claimed' || entry.leaseOwner !== ticket.leaseOwner
      || entry.leaseEpoch !== ticket.leaseEpoch || entry.deadlineMs === null || entry.deadlineMs <= Date.now()) return null;
  return { entry, leaseOwner: ticket.leaseOwner, leaseEpoch: ticket.leaseEpoch, deadlineMs: entry.deadlineMs };
}

export function lookupDesktopBotDispatch(ticket: BotDispatchTicket): DispatchReceipt | null {
  const grant = currentDesktopBotGrant(ticket);
  if (!grant || !desktopBotDispatchStore) return null;
  const row = desktopBotDispatchStore.inbox.lookupReceipt(`bot-inbox:${grant.entry.id}`);
  if (!row || row.botInboxId !== grant.entry.id) return null;
  return { dispatchKey: row.dispatchKey, runId: row.runId, botInboxId: grant.entry.id, state: row.state, acceptedAtMs: row.acceptedAtMs };
}

export function reserveDesktopBotDispatch(ticket: BotDispatchTicket, candidateRunId: string): DispatchReserveOutcome | null {
  const grant = currentDesktopBotGrant(ticket);
  if (!grant || !desktopBotDispatchStore || !desktopBotScheduler || typeof candidateRunId !== 'string' || !candidateRunId) return null;
  return desktopBotScheduler.withEpoch(ticket.scheduler, () =>
    desktopBotDispatchStore!.reserve(grant, `bot-inbox:${grant.entry.id}`, candidateRunId));
}

export function isDesktopBotDispatchCurrent(ticket: BotDispatchTicket): boolean {
  const grant = currentDesktopBotGrant(ticket);
  return grant !== null && desktopBotDispatchStore!.isCurrent(grant);
}

export function getDesktopHostResearchApi(): HostResearchApiV1 {
  if (!sessionApiClient) throw new Error('Desktop Host research API is not running');
  return sessionApiClient;
}

export async function stopDesktopHostApi(): Promise<void> {
  if (startup) {
    try {
      await startup;
    } catch {
      return;
    }
  }
  await runningHandle?.stop();
}
