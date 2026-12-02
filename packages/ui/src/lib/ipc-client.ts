/**
 * ipc-client.ts - IPC client for Electron renderer
 *
 * Provides typed wrappers around window.electronAPI database calls.
 * This module can be used in non-React contexts (e.g., Zustand stores).
 *
 * All IPC responses are converted from snake_case (database) to camelCase (frontend).
 */

import type { FileAttachment } from '@/types/message'
import type { ContentBlock } from '@/types/message'
import type { SendMessageCardMeta } from '@/types/message'
import type { MemoryEntry } from '@/types'
import type { UsageSummary } from '@/types/usage'
import type {
  HostMessageItem,
  HostSessionRecord,
  HostWorkspaceBinding,
  SessionEnvironment,
  SessionRunStatus,
  SessionSource,
} from '@duya/agent-protocol'
import type { HostProviderCatalog, HostProviderCatalogProvider } from '@duya/agent-protocol'
import { peekUiServices } from '@/services'

// Types matching the store's expected format (camelCase)
export interface Thread {
  id: string
  title: string
  workingDirectory: string | null
  projectName: string | null
  createdAt: number
  updatedAt: number
  model: string
  systemPrompt: string
  status: string
  mode: string
  permissionProfile: string
  providerId: string
  contextSummary: string
  contextSummaryUpdatedAt: number
  isDeleted: number
  generation: number
  agentProfileId: string | null
  parentId: string | null
  agentType: string
  agentName: string
  /** Plan 413e: 1 = plan-task session toggle on, 0 = off. */
  planModeEnabled?: number
  /** Plan 413e: 1 = goal mode session toggle on, 0 = off. */
  goalModeEnabled?: number
  /** Plan 331 Phase 4: 1 = pinned to sidebar top, 0 = normal. */
  pinned?: number
  // Plan 549 (Track A/B): archive metadata. `null` for active rows;
  // populated for rows returned from `db:session:listArchived`. Kept
  // optional so the existing Thread shape doesn't force every Thread
  // construction site to thread through three more fields.
  archivedAt?: number | null
  archivedPath?: string | null
  rolloutPath?: string | null
  /**
   * Plan 582 (G4): when the user last USED this session. Distinct from
   * `updatedAt`, which also moves on archiving, pinning and renaming — that
   * conflation is what let housekeeping reorder the sidebar. Optional so a
   * pre-G4 main process still yields a usable Thread.
   */
  recencyAt?: number | null
  /** Plan 582 (G4): start of the most recent turn. */
  lastTurnStartedAt?: number | null
  runStatus?: SessionRunStatus
  source?: SessionSource
  environment?: SessionEnvironment
  unreadAt?: number | null
}

export interface Message {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string | ContentBlock[]
  name: string | null
  toolCallId: string | null
  tokenUsage: string | null
  /** Token-accounting: model that produced this message (per-message). */
  model?: string | null
  /** Token-accounting: provider that produced this message (per-message). */
  providerId?: string | null
  msgType: string
  thinking: string | null
  toolName: string | null
  toolInput: string | null
  parentToolCallId: string | null
  vizSpec: string | null
  status: string
  seqIndex: number | null
  durationMs: number | null
  subAgentId: string | null
  attachments: FileAttachment[] | null
  createdAt: number
  /** Host-captured run identity, preserved for RunSession de-duplication. */
  runId?: string
  /** User-facing prompt (with pasted-content markers) for user messages. */
  displayContent?: string | ContentBlock[]
  /** Plan 491 P1.2: Source of the message for bot-direct filtering. */
  source?: string | null;
  /** Plan 489 P2.2: SendMessage card payload (parsed from send_message_meta). */
  sendMessageMeta?: SendMessageCardMeta | null;
  /** Plan 477 P4.4: bot→bot DM marker payload (parsed from agent_dm_meta). */
  agentDmMeta?: AgentDmCardMeta | null;
  /** Channel send/receive marker payload (parsed from channel_msg_meta). */
  channelMsgMeta?: import("@/types/message").ChannelActivityMeta | null;
  /** Routine lifecycle marker payload (parsed from routine_meta). */
  routineMeta?: import("@/types/message").RoutineActivityMeta | null;
  /** Plan 478: shared-room post payload (parsed from group_post_meta). */
  groupPostMeta?: import("@/types/message").RoomPostMeta | null;
  /** Compaction marker: true when this row is a compact summary. */
  isCompactSummary?: boolean;
  /** Compaction marker: compaction boundary id this summary belongs to. */
  compactBoundaryId?: string;
  /** Compaction marker: number of messages folded into this summary. */
  compactedMessageCount?: number;
}

/** Plan 477 P4.4: bot→bot DM marker card descriptor (metadata.agentDm).
 *  Mirrors `@/types/message` AgentDmCardMeta (kept in sync). */
export interface AgentDmCardMeta {
  direction: 'sent' | 'received'
  peerId: string
  peerName: string
  /** Raw DM body without the "→ peer: " transcript prefix (plan 497). */
  text?: string
  intent?: string | null
  priority?: boolean
  hops?: number
  clientMsgId?: string
}

export interface Provider {
  id: string
  name: string
  alias?: string
  providerType: string
  baseUrl: string
  apiKey: string
  /** @deprecated Use isDefault. The single-active concept is gone;
   *  this is kept as a transitional alias. */
  isActive?: boolean
  /** Soft default — implicit fallback for chat/vision/etc. */
  isDefault?: boolean
  hasApiKey: boolean
  sortOrder: number
  extraEnv: string
  protocol: string
  headers: string
  options: string
  notes: string
  createdAt: number
  updatedAt: number
  /** Provider default model from options */
  defaultModel?: string
  /** Memory worker model override (null = auto-resolve from provider). */
  memoryModelId?: string | null
}

/**
 * Model information from provider options
 */
export interface ModelInfo {
  displayName?: string
  description?: string
  capabilities?: {
    supportsVision?: boolean
    supportsFunctionCalling?: boolean
    supportsStreaming?: boolean
    maxTokens?: number
    contextWindow?: number
  }
  pricing?: {
    inputCost?: number
    outputCost?: number
    currency?: string
  }
}

export interface ProjectGroup {
  workingDirectory: string
  projectName: string
  threadCount: number
  lastActivity: number
  createdAt: number
  isExpanded?: boolean
}

export interface PermissionRequest {
  id: string
  sessionId: string | null
  toolName: string
  toolInput: string | null
  status: string
  decision: string | null
  message: string | null
  updatedPermissions: string | null
  updatedInput: string | null
  createdAt: number
  resolvedAt: number | null
}

// Database format (snake_case)
interface DbThread {
  id: string
  title: string
  working_directory: string
  project_name: string
  created_at: number
  updated_at: number
  model: string
  system_prompt: string
  status: string
  mode: string
  permission_profile: string
  provider_id: string
  context_summary: string
  context_summary_updated_at: number
  is_deleted: number
  generation: number
  agent_profile_id: string | null
  parent_id: string | null
  agent_type: string
  agent_name: string
  plan_mode_enabled?: number
  goal_mode_enabled?: number
  pinned: number
  // Plan 549 (Track A): archive metadata returned from
  // `db:session:listArchived` so the sidebar can render "归档于 X 天前".
  rollout_path?: string | null
  archived_at?: number | null
  archived_path?: string | null
  /**
   * Plan 582 (G4): when the user last USED this session, as opposed to
   * `updated_at` which moves on every row write. The sidebar sorts on this.
   * Optional so a pre-G4 main process (or a hand-built fixture) still maps.
   */
  recency_at?: number | null
  /** Plan 582 (G4): start of the most recent turn, for "last active" copy. */
  last_turn_started_at?: number | null
  run_status?: SessionRunStatus | null
  source?: SessionSource | string | null
  session_source?: SessionSource | null
  environment?: SessionEnvironment | null
  unread_at?: number | null
}

export interface DbMessage {
  id: string
  session_id: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  name: string | null
  tool_call_id: string | null
  token_usage: string | null
  /** Token-accounting: model that produced this message (per-message). */
  model?: string | null
  /** Token-accounting: provider that produced this message (per-message). */
  provider_id?: string | null
  msg_type: string
  thinking: string | null
  tool_name: string | null
  tool_input: string | null
  parent_tool_call_id: string | null
  viz_spec: string | null
  status: string
  seq_index: number | null
  duration_ms: number | null
  sub_agent_id: string | null
  attachments: string | null
  created_at: number
  /** User-facing prompt (with pasted-content markers) for user messages. */
  display_content: string | null
  /**
   * Plan 489 P0.1: message origin classifier. Null for legacy rows written
   * before the classifier existed.
   */
  source?: string | null
  /** Plan 489 P2.2: SendMessage card payload (JSON), from metadata.sendMessage. */
  send_message_meta?: string | null
  /** Plan 477 P4.4: bot→bot DM marker payload (JSON), mirrors MessageRow.agent_dm_meta. */
  agent_dm_meta?: string | null
  /** Channel send/receive marker payload (JSON), mirrors MessageRow.channel_msg_meta. */
  channel_msg_meta?: string | null
  /** Routine lifecycle marker payload (JSON), mirrors MessageRow.routine_meta. */
  routine_meta?: string | null
  /** Plan 478: shared-room post payload (JSON), mirrors MessageRow.group_post_meta. */
  group_post_meta?: string | null
  /** Compaction marker: true when this row is a compact summary. */
  is_compact_summary?: boolean | null
  /** Compaction marker: compaction boundary id this summary belongs to. */
  compact_boundary_id?: string | null
  /** Compaction marker: number of messages folded into this summary. */
  compacted_message_count?: number | null
}

// Backend returns camelCase (via maskProvider in agent-communicator.ts)
interface BackendProvider {
  id: string
  name: string
  alias?: string
  providerType: string
  baseUrl: string
  apiKey: string
  isActive: boolean
  hasApiKey: boolean
  sortOrder: number
  extraEnv: string
  protocol: string
  headers: string
  options: string
  notes: string
  createdAt: number
  updatedAt: number
}

function backendProviderToProvider(db: BackendProvider): Provider {
  return {
    id: db.id,
    name: db.name,
    alias: db.alias,
    providerType: db.providerType,
    baseUrl: db.baseUrl,
    apiKey: db.apiKey,
    isActive: db.isActive,
    hasApiKey: db.hasApiKey,
    sortOrder: db.sortOrder,
    extraEnv: db.extraEnv,
    protocol: db.protocol,
    headers: db.headers,
    options: db.options,
    notes: db.notes,
    createdAt: db.createdAt,
    updatedAt: db.updatedAt,
  }
}

interface DbProjectGroup {
  working_directory: string
  project_name: string
  thread_count: number
  last_activity: number
  created_at?: number
}

// Conversion helpers
function dbThreadToThread(db: DbThread | null | undefined): Thread | null {
  if (!db) return null;
  return {
    id: db.id,
    title: db.title,
    workingDirectory: db.working_directory || null,
    projectName: db.project_name || null,
    createdAt: db.created_at,
    updatedAt: db.updated_at,
    model: db.model,
    systemPrompt: db.system_prompt,
    status: db.status,
    mode: db.mode,
    permissionProfile: db.permission_profile,
    providerId: db.provider_id,
    contextSummary: db.context_summary,
    contextSummaryUpdatedAt: db.context_summary_updated_at,
    isDeleted: db.is_deleted,
    generation: db.generation,
    agentProfileId: db.agent_profile_id || null,
    parentId: db.parent_id || null,
    agentType: db.agent_type || 'main',
    agentName: db.agent_name || '',
    planModeEnabled: db.plan_mode_enabled,
    goalModeEnabled: db.goal_mode_enabled,
    pinned: db.pinned,
    // Plan 549 (Track A/B): archive metadata only meaningful when
    // the row comes from `db:session:listArchived`. Active threads
    // coming through the normal list path have `undefined` here.
    rolloutPath: db.rollout_path ?? null,
    archivedAt: db.archived_at ?? null,
    archivedPath: db.archived_path ?? null,
    // Plan 582 (G4): fall back to `updatedAt` when the main process predates
    // the recency column, so the sidebar keeps a total order either way
    // rather than dropping every thread to the bottom.
    recencyAt: db.recency_at ?? db.updated_at,
    lastTurnStartedAt: db.last_turn_started_at ?? null,
    ...(db.run_status ? { runStatus: db.run_status } : {}),
    ...(db.session_source
      ? { source: db.session_source }
      : db.source && db.source !== 'local'
        ? { source: db.source as SessionSource }
        : {}),
    ...(db.environment ? { environment: db.environment } : {}),
    unreadAt: db.unread_at ?? null,
  }
}

/**
 * Plan 497 legacy heal for agent_dm marker rows persisted before `agentDm`
 * joined the metadata whitelist: rebuild a degraded card meta from the
 * transcript row itself. Sender markers are assistant rows ("→ peer: text"),
 * receiver markers user rows ("peer: text"); the peer ID falls back to the
 * display name (chips group correctly; the overlay resolves what it can).
 */
function synthesizeLegacyAgentDmMeta(db: DbMessage): AgentDmCardMeta | null {
  if (db.source !== 'agent_dm') return null;
  const raw = typeof db.content === 'string' ? db.content.trim() : '';
  if (!raw) return null;
  const direction: AgentDmCardMeta['direction'] = db.role === 'assistant' ? 'sent' : 'received';
  let body = raw;
  let peerName = '';
  const arrowPrefix = '→ ';
  if (raw.startsWith(arrowPrefix)) body = raw.slice(arrowPrefix.length);
  const sep = body.indexOf(': ');
  if (sep > 0 && sep <= 60) {
    peerName = body.slice(0, sep);
    body = body.slice(sep + 2);
  } else {
    peerName = 'unknown';
  }
  return {
    direction,
    peerId: peerName,
    peerName,
    text: body,
  };
}

/**
 * DbMessage (snake_case wire row) → renderer-facing Message. Shared by the
 * fetch paths AND the `message:new` realtime broadcast, whose payload rows
 * are the same MessageRow shape (db-bridge → newEventToIpcMessage) and
 * MUST be converted before any consumer reads camelCase fields — reading
 * `m.createdAt` on an unconverted row yields `undefined`, which later
 * explodes as `RangeError: Invalid time value` in Intl date formatting.
 */
export function dbMessageToMessage(db: DbMessage): Message {
  let attachments: FileAttachment[] | null = null;
  if (db.attachments) {
    try {
      attachments = JSON.parse(db.attachments) as FileAttachment[];
    } catch {
      attachments = null;
    }
  }

  let content: string | ContentBlock[] = db.content;
  if (typeof content === 'string' && content.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        content = parsed as ContentBlock[];
      }
    } catch {
      // keep as string
    }
  }

  return {
    id: db.id,
    sessionId: db.session_id,
    role: db.role,
    content,
    name: db.name,
    toolCallId: db.tool_call_id,
    tokenUsage: db.token_usage,
    model: db.model ?? null,
    providerId: db.provider_id ?? null,
    msgType: db.msg_type || 'text',
    thinking: db.thinking,
    toolName: db.tool_name,
    toolInput: db.tool_input,
    parentToolCallId: db.parent_tool_call_id,
    vizSpec: db.viz_spec,
    status: db.status || 'done',
    seqIndex: db.seq_index,
    durationMs: db.duration_ms,
    subAgentId: db.sub_agent_id,
    attachments,
    createdAt: db.created_at,
    source: db.source ?? null,
    sendMessageMeta: db.send_message_meta
      ? (() => {
          try {
            return JSON.parse(db.send_message_meta) as SendMessageCardMeta;
          } catch {
            return null;
          }
        })()
      : null,
    agentDmMeta: db.agent_dm_meta
      ? (() => {
          try {
            return JSON.parse(db.agent_dm_meta) as AgentDmCardMeta;
          } catch {
            return null;
          }
        })()
      : // Plan 497 legacy heal: rows persisted before `agentDm` joined the
        // metadata whitelist lost their card payload on round-trip. Rebuild a
        // degraded meta from the transcript row (role encodes direction, the
        // content prefix carries the peer display name); peerId falls back to
        // that name, so chips group correctly and the overlay resolves what
        // it can.
        synthesizeLegacyAgentDmMeta(db),
    channelMsgMeta: db.channel_msg_meta
      ? (() => {
          try {
            return JSON.parse(db.channel_msg_meta) as import("@/types/message").ChannelActivityMeta;
          } catch {
            return null;
          }
        })()
      : null,
    routineMeta: db.routine_meta
      ? (() => {
          try {
            return JSON.parse(db.routine_meta) as import("@/types/message").RoutineActivityMeta;
          } catch {
            return null;
          }
        })()
      : null,
    groupPostMeta: db.group_post_meta
      ? (() => {
          try {
            return JSON.parse(db.group_post_meta) as import("@/types/message").RoomPostMeta;
          } catch {
            return null;
          }
        })()
      : null,
    // Surface the user-facing prompt (with pasted-content markers).
    // Falls back to `content` for legacy rows that pre-date the
    // `display_content` column — those rows had the prompt stored in
    // `content` directly.
    displayContent: db.display_content != null
      ? db.display_content
      : (typeof content === 'string' ? content : undefined),
    // Compaction markers (row columns → renderer Message fields) so the
    // reloaded compact-summary row survives `MessageItem`'s branch check.
    isCompactSummary: db.is_compact_summary === true ? true : undefined,
    compactBoundaryId: db.compact_boundary_id ?? undefined,
    compactedMessageCount: db.compacted_message_count ?? undefined,
  }
}

function backendProjectToProject(db: DbProjectGroup): ProjectGroup {
  return {
    workingDirectory: db.working_directory,
    projectName: db.project_name,
    threadCount: db.thread_count,
    lastActivity: db.last_activity,
    createdAt: db.created_at ?? db.last_activity,
    isExpanded: true,
  }
}

// Thread operations
export async function listThreadsIPC(): Promise<Thread[]> {
  const services = peekUiServices()
  if (services) {
    const page = await services.sessions.list()
    return page.sessions.map(({ session }) => hostSessionToThread(session))
  }
  const dbThreads = await window.electronAPI!.thread!.list() as DbThread[]
  return dbThreads.map(dbThreadToThread).filter((t): t is Thread => t !== null)
}

// Usage statistics — aggregated in the main process over core-db rollout
// files. Never aggregate renderer-side: the conversation store only holds
// transcripts of sessions opened during the current app run.
export async function getUsageSummaryIPC(): Promise<UsageSummary> {
  return window.electronAPI!.usage!.summary()
}

export async function getThreadIPC(id: string): Promise<{ thread: Thread; messages: Message[] } | null> {
  const services = peekUiServices()
  if (services) {
    const session = await services.sessions.get(id as HostSessionRecord['id'])
    if (!session) return null
    const messages = await readAllHostMessages(id, services)
    return { thread: hostSessionToThread(session), messages }
  }
  const dbThread = await window.electronAPI!.thread!.get(id) as DbThread | undefined
  if (!dbThread) return null
  // Plan 548: chat UI history view keeps pre-compaction turns visible.
  // The IPC handler defaults to `includeSuperseded: true` already, so we
  // pass it explicitly here to lock the contract at the call site: if
  // a future handler refactor flips the default, the renderer still gets
  // the full history.
  const dbMessages = await window.electronAPI!.message!.getBySession(id, {
    includeSuperseded: true,
  }) as DbMessage[]
  return {
    thread: dbThreadToThread(dbThread)!,
    messages: dbMessages.map(dbMessageToMessage),
  }
}

/**
 * The thread row WITHOUT its transcript.
 *
 * The chat view needs the session's model, permission profile, agent profile
 * and plan/goal flags -- all of which live on the thread row. Reading them
 * through `getThreadIPC` also reads the WHOLE history, because that function
 * is the one that fills the transcript.
 *
 * On a long session that is megabytes of JSON, read on every session switch,
 * for three fields. This function reads the row and nothing else.
 */
export async function getThreadMetadataIPC(id: string): Promise<Thread | null> {
  const services = peekUiServices()
  if (services) {
    const session = await services.sessions.get(id as HostSessionRecord['id'])
    if (!session) return null
    return hostSessionToThread(session)
  }
  const dbThread = await window.electronAPI!.thread!.get(id) as DbThread | undefined
  if (!dbThread) return null
  return dbThreadToThread(dbThread)
}

export async function createThreadIPC(data: {
  id: string
  title?: string
  workingDirectory?: string
  projectName?: string
  model?: string
  mode?: string
  providerId?: string
  parentId?: string | null
  agentType?: string
  agentName?: string
  /** Host-backed source whose registered workspace binding may be reused. */
  sourceSessionId?: string
  /**
   * A local directory to register as the session's workspace.
   *
   * The surface names a DIRECTORY and the Host resolves it into a workspace
   * BINDING; the binding is what the session carries. The browser never names
   * the path the worker runs in.
   */
  registerDirectory?: string
}): Promise<Thread | null> {
  const services = peekUiServices()
  if (services) {
    // Two ways to a workspace binding, and only two. A surface either
    // registers a directory of its own, or reuses the binding an existing
    // Host session already holds. Anything else would be a session with no
    // workspace, which the worker cannot run in.
    let workspace: HostWorkspaceBinding | undefined
    if (data.registerDirectory !== undefined) {
      if (services.registerWorkspace === undefined) {
        throw new Error('workspace_registration_unavailable: This surface cannot register a local directory.')
      }
      workspace = await services.registerWorkspace(data.registerDirectory)
    } else if (data.sourceSessionId !== undefined) {
      const sourceSession = await services.sessions.get(data.sourceSessionId as HostSessionRecord['id'])
      workspace = sourceSession?.workspace
    }
    if (workspace === undefined || workspace.state !== 'bound') {
      throw new Error('workspace_binding_required: The session has no registered workspace binding.')
    }
    const session = await services.sessions.create({
      id: data.id as HostSessionRecord['id'],
      workspaceId: workspace.workspaceId,
      workspaceRootId: workspace.rootId,
      workspaceRelativePath: workspace.relativePath,
      ...(data.title === undefined ? {} : { title: data.title }),
      ...(data.projectName === undefined ? {} : { projectName: data.projectName }),
      ...(data.model === undefined ? {} : { model: data.model }),
      ...(data.mode === undefined ? {} : { mode: data.mode }),
      ...(data.providerId === undefined ? {} : { providerId: data.providerId as HostSessionRecord['providerId'] }),
      ...(data.parentId === undefined ? {} : { parentSessionId: data.parentId as HostSessionRecord['parentSessionId'] }),
      ...(data.agentType === undefined ? {} : { agentType: data.agentType }),
      ...(data.agentName === undefined ? {} : { agentName: data.agentName }),
    })
    return hostSessionToThread(session)
  }
  // permissionProfile 不在前端传, 由后端 query 层 (resolvePermissionProfile) 统一 fallback.
  // 避免前端忘传 / 误传导致权限路径不一致.
  const dbThread = await window.electronAPI!.thread!.create({
    id: data.id,
    title: data.title,
    working_directory: data.workingDirectory ?? '',
    project_name: data.projectName ?? '',
    model: data.model,
    mode: data.mode,
    provider_id: data.providerId,
    parent_id: data.parentId ?? null,
    agent_type: data.agentType ?? 'main',
    agent_name: data.agentName ?? '',
  }) as DbThread
  return dbThreadToThread(dbThread)
}

export async function updateThreadIPC(id: string, data: {
  title?: string
  workingDirectory?: string
  projectName?: string
  model?: string
  mode?: string
  permissionProfile?: string
  status?: string
  contextSummary?: string
  providerId?: string
  agent_profile_id?: string | null
}): Promise<Thread | null> {
  const services = peekUiServices()
  if (services) {
    if (data.workingDirectory !== undefined || data.contextSummary !== undefined) {
      throw new Error('unsupported_session_update: Web cannot write local paths or legacy context summaries.')
    }
    const permissionMode = data.permissionProfile
    if (permissionMode !== undefined && permissionMode !== 'default' && permissionMode !== 'auto' && permissionMode !== 'full_access') {
      throw new Error('unsupported_permission_profile')
    }
    const result = await services.sessions.update(id as HostSessionRecord['id'], undefined, {
      ...(data.title === undefined ? {} : { title: data.title }),
      ...(data.projectName === undefined ? {} : { projectName: data.projectName }),
      ...(data.model === undefined ? {} : { model: data.model }),
      ...(data.mode === undefined ? {} : { mode: data.mode }),
      ...(data.status === undefined ? {} : { status: data.status }),
      ...(data.providerId === undefined ? {} : { providerId: data.providerId as HostSessionRecord['providerId'] }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(data.agent_profile_id === undefined ? {} : { agentProfileId: data.agent_profile_id as HostSessionRecord['agentProfileId'] }),
    })
    return result.updated ? hostSessionToThread(result.session) : null
  }
  const dbThread = await window.electronAPI!.thread!.update(id, {
    title: data.title,
    working_directory: data.workingDirectory,
    project_name: data.projectName,
    model: data.model,
    mode: data.mode,
    permission_profile: data.permissionProfile,
    status: data.status,
    context_summary: data.contextSummary,
    provider_id: data.providerId,
    agent_profile_id: data.agent_profile_id,
  }) as DbThread
  return dbThreadToThread(dbThread)
}

export async function listThreadsByParentIdIPC(parentId: string): Promise<Thread[]> {
  const services = peekUiServices()
  if (services) {
    const page = await services.sessions.list({ includeArchived: true })
    return page.sessions
      .filter(({ session }) => session.parentSessionId === parentId)
      .map(({ session }) => hostSessionToThread(session))
  }
  const dbThreads = await window.electronAPI!.thread!.listByParentId(parentId) as DbThread[]
  return dbThreads.map(dbThreadToThread).filter((t): t is Thread => t !== null)
}

export async function deleteThreadIPC(id: string): Promise<boolean> {
  const services = peekUiServices()
  if (services) {
    const session = await services.sessions.get(id as HostSessionRecord['id'])
    if (!session) return false
    const result = await services.sessions.delete(session.id, session.updatedAt)
    return result.deleted
  }
  return window.electronAPI!.thread!.delete(id) as Promise<boolean>
}

/**
 * Plan 582 (G2): the archive IPC reports why it refused, not just whether it
 * worked. `session_busy` is the actionable one — a turn is still running
 * somewhere in the session's spawn subtree, so nothing was archived and the
 * user can retry once it settles. Mirrors `ArchiveResult` in
 * `apps/desktop/src/preload/index.ts`.
 */
export type ArchiveResult =
  | { ok: true; archivedSessionIds: string[] }
  | {
      ok: false
      reason: 'not_found' | 'session_busy' | 'io'
      sessionId: string
      /** Subtree member that tripped the refusal, when known. */
      blockedId?: string
      /** Who holds the lock on `blockedId`: user | agent | background. */
      origin?: string | null
      /** Subtree member whose move or row update failed, when known. */
      failedId?: string
    }

export async function archiveThreadIPC(sessionId: string): Promise<ArchiveResult> {
  if (peekUiServices()) throw new Error('archive_not_supported: Host Web API does not expose safe rollout archival.')
  return window.electronAPI!.session!.archive(sessionId)
}

export async function unarchiveThreadIPC(sessionId: string): Promise<boolean> {
  if (peekUiServices()) throw new Error('unarchive_not_supported: Host Web API does not expose safe rollout restoration.')
  return window.electronAPI!.session!.unarchive(sessionId)
}

/**
 * Plan 549 (Track B): fetch the archived-session roster from the main
 * process. The renderer keeps its own copy in `conversation_store` so the
 * sidebar can render the section without re-issuing the IPC on every
 * render. Returns rows shaped like `Thread` so the section can render
 * with the existing `ThreadListItem` after re-mapping the optional
 * `archivedAt` / `archivedPath` columns.
 */
export async function listArchivedThreadsIPC(): Promise<Thread[]> {
  const services = peekUiServices()
  if (services) {
    const page = await services.sessions.list({ includeArchived: true })
    return page.sessions.filter(({ session }) => session.status === 'archived')
      .map(({ session }) => hostSessionToThread(session))
  }
  // The listArchived IPC returns rows shaped like a stripped-down
  // DbThread (only id, title, working_directory, project_name, status,
  // timestamps, archived_*); missing fields default to safe zeros via
  // the `DbThread | null | undefined` overload of dbThreadToThread.
  const rows = (await window.electronAPI!.session!.listArchived()) as unknown[];
  return rows
    .map((r) => dbThreadToThread(r as Partial<DbThread> as DbThread))
    .filter((t): t is Thread => t !== null);
}

/** Plan 506 (A1): export one session's complete rollout as a single JSONL. */
export async function exportRolloutIPC(sessionId: string): Promise<{
  absolutePath: string
  lines: number
  bytes: number
}> {
  return window.electronAPI!.rollout!.export(sessionId)
}

/** Plan 506 (B1): fork a new session from a historical checkpoint message. */
export async function forkAtMessageIPC(input: {
  sourceSessionId: string
  throughMessageId: string
  title?: string
}): Promise<{
  ok: boolean
  // Plan 582 (G3): `source_archived` — forking an archived session would
  // re-materialize its rollout file, which is an implicit unarchive.
  reason?: 'source_not_found' | 'message_not_found' | 'source_archived'
  sessionId?: string
  seedCount?: number
}> {
  return window.electronAPI!.session!.forkAt(input)
}

export async function saveDraftIPC(sessionId: string, draft: string): Promise<void> {
  return window.electronAPI!.session!.saveDraft(sessionId, draft) as Promise<void>
}

export async function getDraftIPC(sessionId: string): Promise<string> {
  return window.electronAPI!.session!.getDraft(sessionId) as Promise<string>
}

// Message operations
export async function addMessageIPC(data: {
  id: string
  sessionId: string
  role: string
  content: string
  name?: string
  toolCallId?: string
  tokenUsage?: string
  msgType?: string
  thinking?: string | null
  toolName?: string | null
  toolInput?: string | null
  parentToolCallId?: string | null
  vizSpec?: string | null
  status?: string
  seqIndex?: number | null
  durationMs?: number | null
  subAgentId?: string | null
  attachments?: FileAttachment[]
}): Promise<Message | null> {
  if (peekUiServices()) {
    throw new Error('durable_message_write_requires_run: Web transcript rows are written only by the Host run execution.')
  }
  const dbMessage = await window.electronAPI!.message!.add({
    id: data.id,
    session_id: data.sessionId,
    role: data.role,
    content: data.content,
    name: data.name,
    tool_call_id: data.toolCallId,
    token_usage: data.tokenUsage,
    msg_type: data.msgType,
    thinking: data.thinking,
    tool_name: data.toolName,
    tool_input: data.toolInput,
    parent_tool_call_id: data.parentToolCallId,
    viz_spec: data.vizSpec,
    status: data.status,
    seq_index: data.seqIndex,
    duration_ms: data.durationMs,
    sub_agent_id: data.subAgentId,
    attachments: data.attachments,
  }) as DbMessage
  return dbMessageToMessage(dbMessage)
}

export async function replaceMessagesIPC(
  sessionId: string,
  messages: unknown[],
  generation: number
): Promise<{ success: boolean; reason?: string }> {
  return window.electronAPI!.message!.replace(sessionId, messages, generation) as Promise<{
    success: boolean
    reason?: string
  }>
}

export async function getMessagesBySessionIPC(sessionId: string): Promise<Message[]> {
  const services = peekUiServices()
  if (services) return await readAllHostMessages(sessionId, services)
  const dbMessages = await window.electronAPI!.message!.getBySession(sessionId) as DbMessage[]
  return dbMessages.map(dbMessageToMessage)
}

/**
 * Plan 489 P0.1 / 497 — bot-direct visible sources, renderer mirror of
 * `@duya/agent-core/message` `BOT_DIRECT_VISIBLE_SOURCES`. The canonical filter
 * lives in the main-process projection; this copy guards INGESTION points
 * that receive raw broadcast rows (App's `message:new` handler) so hidden
 * sources (tool_use / thinking / system / scratchpad / wake prompts) never
 * enter the visible conversation store in the first place.
 */
export const BOT_DIRECT_VISIBLE_SOURCES: ReadonlySet<string> = new Set([
  'send_message',
  'user',
  'reaction',
  'agent_dm',
]);

export function isBotDirectVisibleSource(source: string | null | undefined): boolean {
  // Absent source on a broadcast row means the row was persisted before the
  // classifier existed — not visible by the same rule the projection uses.
  if (!source) return false;
  return BOT_DIRECT_VISIBLE_SOURCES.has(source);
}

function hostSessionToThread(session: HostSessionRecord): Thread {
  const workspace = session.workspace.state === 'bound' ? session.workspace : null
  const extensions = session.extensions
  const extensionFlag = (key: string): number | undefined => {
    const value = extensions[key]
    return value === 0 || value === 1 ? value : undefined
  }
  return {
    id: session.id,
    title: session.title,
    // This is Host's relative path, never the local absolute workspace root.
    workingDirectory: workspace?.relativePath ?? null,
    projectName: session.projectName || null,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    model: session.model,
    systemPrompt: '',
    status: session.status,
    mode: session.mode,
    permissionProfile: session.permissionMode,
    providerId: session.providerId,
    contextSummary: '',
    contextSummaryUpdatedAt: 0,
    isDeleted: 0,
    generation: 0,
    agentProfileId: session.agentProfileId,
    parentId: session.parentSessionId,
    agentType: session.agentType,
    agentName: session.agentName,
    planModeEnabled: extensionFlag('plan_mode_enabled'),
    goalModeEnabled: extensionFlag('goal_mode_enabled'),
    archivedAt: session.status === 'archived' ? session.updatedAt : null,
    recencyAt: session.recencyAt ?? session.updatedAt,
    lastTurnStartedAt: session.lastTurnStartedAt,
    ...(session.runStatus ? { runStatus: session.runStatus } : {}),
    ...(session.source ? { source: session.source } : {}),
    ...(session.environment ? { environment: session.environment } : {}),
    unreadAt: session.unreadAt ?? null,
  }
}

export async function markSessionReadIPC(sessionId: string): Promise<boolean> {
  const services = peekUiServices()
  if (services?.sessions.markRead) {
    try {
      return await services.sessions.markRead(sessionId as HostSessionRecord['id'])
    } catch {
      return false
    }
  }
  const api = (window as unknown as {
    electronAPI?: { session?: { markRead?: (id: string) => Promise<boolean> } }
  }).electronAPI
  if (api?.session?.markRead) {
    try {
      return await api.session.markRead(sessionId)
    } catch {
      return false
    }
  }
  return false
}

export async function markAllSessionsReadIPC(): Promise<{ cleared: number }> {
  const services = peekUiServices()
  if (services?.sessions.markAllRead) {
    try {
      return await services.sessions.markAllRead()
    } catch {
      return { cleared: 0 }
    }
  }
  const api = (window as unknown as {
    electronAPI?: { session?: { markAllRead?: () => Promise<{ cleared: number }> } }
  }).electronAPI
  if (api?.session?.markAllRead) {
    try {
      return await api.session.markAllRead()
    } catch {
      return { cleared: 0 }
    }
  }
  return { cleared: 0 }
}

export async function archiveAllSessionsIPC(): Promise<{ archived: number; skipped: number }> {
  const services = peekUiServices()
  if (services?.sessions.archiveAll) {
    return services.sessions.archiveAll()
  }
  const api = (window as unknown as {
    electronAPI?: { session?: { archiveAll?: () => Promise<{ archived: number; skipped: number }> } }
  }).electronAPI
  if (api?.session?.archiveAll) {
    return api.session.archiveAll()
  }
  throw new Error('Archive-all API is unavailable in this client (restart Electron if recently built)')
}

export async function deleteAllSessionsIPC(
  options: { includeArchived?: boolean } = { includeArchived: true },
): Promise<{ deleted: number }> {
  const services = peekUiServices()
  if (services?.sessions.deleteAll) {
    return services.sessions.deleteAll(options)
  }
  const api = (window as unknown as {
    electronAPI?: {
      session?: {
        deleteAll?: (opts?: { includeArchived?: boolean }) => Promise<{ deleted: number }>
      }
    }
  }).electronAPI
  if (api?.session?.deleteAll) {
    return api.session.deleteAll(options)
  }
  throw new Error('Delete-all API is unavailable in this client (restart Electron if recently built)')
}

export async function resetLocalSessionDataIPC(): Promise<{
  sessionsDeleted: number
  timelinesCleared: number
}> {
  const services = peekUiServices()
  if (services?.sessions.resetLocalData) {
    return services.sessions.resetLocalData()
  }
  const api = (window as unknown as {
    electronAPI?: {
      session?: {
        resetLocalData?: () => Promise<{ sessionsDeleted: number; timelinesCleared: number }>
      }
    }
  }).electronAPI
  if (api?.session?.resetLocalData) {
    return api.session.resetLocalData()
  }
  throw new Error('Reset-local-data API is unavailable in this client (restart Electron if recently built)')
}

export async function importRolloutFileIPC(input: {
  sourcePath: string
  mode: 'restore' | 'continue'
  targetSessionId?: string
}): Promise<{ sessionId: string; linesImported: number; linesSkipped: number; remapped: boolean }> {
  const api = (window as unknown as {
    electronAPI?: {
      rollout?: {
        import?: (arg: {
          sourcePath: string
          mode: 'restore' | 'continue'
          targetSessionId?: string
        }) => Promise<{ sessionId: string; linesImported: number; linesSkipped: number; remapped: boolean }>
      }
    }
  }).electronAPI
  if (!api?.rollout?.import) {
    throw new Error('Rollout import is only available in desktop mode')
  }
  return api.rollout.import(input)
}

/**
 * The whole transcript of a session, read ONCE.
 *
 * The Host's paged read projects the ENTIRE transcript on every page, so a
 * caller that pages to the end pays for the transcript once per page — on a
 * 10k-message session that is 100 projections of 10k rows. The Host's whole
 * read projects it once and hands back every row.
 */
async function readAllHostMessages(
  sessionId: string,
  services: NonNullable<ReturnType<typeof peekUiServices>>,
): Promise<Message[]> {
  const page = await services.sessions.readAllMessages(sessionId as HostSessionRecord['id'], {
    includeSuperseded: true,
  })
  const messages: Message[] = []
  for (const item of page.messages) {
    const message = hostMessageItemToMessage(item, sessionId)
    if (message !== null) messages.push(message)
  }
  return messages
}

function hostMessageItemToMessage(item: HostMessageItem, sessionId: string): Message | null {
  if (item.entry.type === 'compaction') {
    return {
      id: item.id,
      sessionId,
      role: 'assistant',
      content: item.entry.summary,
      name: null,
      toolCallId: null,
      tokenUsage: null,
      msgType: 'text',
      thinking: null,
      toolName: null,
      toolInput: null,
      parentToolCallId: null,
      vizSpec: null,
      status: 'done',
      seqIndex: item.sequence,
      durationMs: null,
      subAgentId: null,
      attachments: null,
      createdAt: item.createdAt,
      isCompactSummary: true,
      compactBoundaryId: item.entry.id,
      compactedMessageCount: item.entry.compactedMessageIds.length,
    }
  }
  if (item.entry.type !== 'message') return null
  const stored = item.entry.message
  if (stored.visibility === 'hidden') return null
  const role = stored.role
  if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') return null
  const content = stored.content
  const runId = item.entry.type === 'message' ? item.entry.runId : undefined
  // The durable row already carries the renderer identity in snake_case
  // (`msg_type`, `tool_call_id`, `parent_tool_call_id`, …). Dropping it made
  // every persisted tool result arrive as a plain text row with no id, so its
  // tool_use could never pair and the transcript showed the call as still
  // running after the run had completed.
  return {
    id: item.id,
    sessionId,
    role,
    content: typeof content === 'string' ? content : content as unknown as ContentBlock[],
    name: 'name' in stored && typeof stored.name === 'string' ? stored.name : null,
    toolCallId: typeof stored.tool_call_id === 'string' ? stored.tool_call_id : null,
    tokenUsage: null,
    msgType: typeof stored.msg_type === 'string' ? stored.msg_type : 'text',
    thinking: typeof stored.thinking === 'string' ? stored.thinking : null,
    toolName: typeof stored.tool_name === 'string' ? stored.tool_name : null,
    toolInput: typeof stored.tool_input === 'string' ? stored.tool_input : null,
    parentToolCallId: typeof stored.parent_tool_call_id === 'string' ? stored.parent_tool_call_id : null,
    vizSpec: typeof stored.viz_spec === 'string' ? stored.viz_spec : null,
    status: typeof stored.status === 'string' ? stored.status : 'done',
    seqIndex: item.sequence,
    durationMs: typeof stored.duration_ms === 'number' ? stored.duration_ms : null,
    subAgentId: typeof stored.sub_agent_id === 'string' ? stored.sub_agent_id : null,
    attachments: Array.isArray(stored.attachments) ? stored.attachments as FileAttachment[] : null,
    createdAt: item.createdAt,
    ...(runId === undefined ? {} : { runId }),
    ...(item.entry.source === undefined ? {} : { source: item.entry.source }),
  }
}

/**
 * Plan 489 P0.3: fetch the bot-direct transcript. The main process applies
 * the source allowlist (`['send_message', 'user']`) inside MessageLog, so
 * only user-typed and SendMessage rows are ever returned.
 */
export async function getBotDirectTranscriptIPC(
  sessionId: string
): Promise<{ messages: Message[] }> {
  const electronAPI = window.electronAPI as unknown as {
    message?: { botDirectGetTranscript?: (id: string) => Promise<unknown> }
  }
  if (!electronAPI.message?.botDirectGetTranscript) {
    // IPC not wired (jsdom test runner, web build) — the hook bails out
    // on the same guard, so an empty result keeps the contract observable.
    return { messages: [] }
  }
  const dbMessages = (await electronAPI.message.botDirectGetTranscript(sessionId)) as DbMessage[]
  return { messages: dbMessages.map(dbMessageToMessage) }
}

export async function truncateMessagesAfterIPC(
  sessionId: string,
  messageId: string
): Promise<{ deletedCount: number; restoredFiles?: string[] }> {
  return window.electronAPI!.message!.truncateAfter(sessionId, messageId) as Promise<{
    deletedCount: number
    restoredFiles?: string[]
  }>
}

export async function truncateMessagesFromInclusiveIPC(
  sessionId: string,
  messageId: string
): Promise<{ deletedCount: number; restoredFiles?: string[] }> {
  return window.electronAPI!.message!.truncateFromInclusive(sessionId, messageId) as Promise<{
    deletedCount: number
    restoredFiles?: string[]
  }>
}

// Provider operations

/**
 * The Host's provider roster, when this surface has a Host that has one.
 *
 * `null` means "no roster to read here": the Desktop, whose roster is its own
 * provider rows, or a Host composed without the local provider catalog. The
 * caller then falls back to the surface's own source, which is the truth
 * about where the roster comes from.
 */
async function readHostProviderCatalog(): Promise<HostProviderCatalog | null> {
  const services = peekUiServices()
  if (services?.providers === undefined) return null
  return await services.providers.catalog()
}

/**
 * One catalog provider as the renderer's provider row.
 *
 * The catalog is the Host's own view of the configuration; the renderer's row
 * is a wider display shape. The fields the catalog does NOT carry are left
 * empty rather than invented — `apiKey` is never in a catalog, and a row that
 * pretended to hold one would be a row holding a secret the Host
 * deliberately did not send.
 *
 * The model list travels in `options`, which is where the model picker reads
 * it from — the same place the Desktop's provider rows keep it.
 */
function hostCatalogProviderToProvider(
  provider: HostProviderCatalogProvider,
  catalog: HostProviderCatalog,
  index: number,
): Provider {
  const options: Record<string, unknown> = {
    enabled_models: provider.models.map((model) => model.modelId),
  };
  if (provider.defaultModel !== undefined) options['defaultModel'] = provider.defaultModel;
  return {
    id: provider.providerId,
    name: provider.name,
    providerType: provider.providerType,
    baseUrl: provider.baseUrl ?? '',
    apiKey: '',
    isDefault: provider.providerId === catalog.activeProviderId,
    hasApiKey: provider.hasApiKey,
    sortOrder: index,
    extraEnv: '',
    protocol: '',
    headers: '',
    options: JSON.stringify(options),
    notes: '',
    createdAt: 0,
    updatedAt: 0,
    ...(provider.defaultModel === undefined ? {} : { defaultModel: provider.defaultModel }),
  };
}

export async function listProvidersIPC(): Promise<Provider[]> {
  // A Host-backed surface reads the HOST's catalog. It is the roster the Host
  // adjudicates a turn's model against, so the picker and the Host agree on
  // what may be picked — a browser offering a model the Host would refuse
  // would be offering a lie.
  const catalog = await readHostProviderCatalog()
  if (catalog !== null) {
    return catalog.providers.map((provider, index) => hostCatalogProviderToProvider(provider, catalog, index))
  }
  if (window.electronAPI?.provider === undefined) return []
  const raw = await window.electronAPI!.provider!.list() as BackendProvider[]
  return raw.map(backendProviderToProvider)
}

export async function getProviderIPC(id: string): Promise<Provider | null> {
  const raw = await window.electronAPI!.provider!.get(id) as BackendProvider | null
  return raw ? backendProviderToProvider(raw) : null
}

export async function getActiveProviderIPC(): Promise<Provider | null> {
  // The active provider is the one the configuration selected, and on a
  // Host-backed surface the configuration is the Host's. Without this the
  // browser had no default model at all: every new conversation started with
  // an empty model, and the Host silently used its own.
  const catalog = await readHostProviderCatalog()
  if (catalog !== null) {
    const active = catalog.providers.find((provider) => provider.providerId === catalog.activeProviderId)
    return active === undefined
      ? null
      : hostCatalogProviderToProvider(active, catalog, catalog.providers.indexOf(active))
  }
  if (window.electronAPI?.provider === undefined) return null
  const raw = await window.electronAPI!.provider!.getActive() as BackendProvider | null
  return raw ? backendProviderToProvider(raw) : null
}

export async function upsertProviderIPC(data: {
  id: string
  name: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  isActive?: boolean
  options?: Record<string, unknown>
  notes?: string
}): Promise<Provider | null> {
  const raw = await window.electronAPI!.provider!.upsert({
    id: data.id,
    name: data.name,
    providerType: data.providerType,
    baseUrl: data.baseUrl,
    apiKey: data.apiKey,
    isActive: data.isActive,
    options: data.options,
    notes: data.notes,
  }) as BackendProvider | null
  return raw ? backendProviderToProvider(raw) : null
}

export async function updateProviderIPC(id: string, data: {
  name?: string
  providerType?: string
  baseUrl?: string
  apiKey?: string
  isActive?: boolean
  extraEnv?: string
  headers?: Record<string, string>
  options?: Record<string, unknown>
  notes?: string
}): Promise<Provider | null> {
  const raw = await window.electronAPI!.provider!.update(id, data) as BackendProvider | null
  return raw ? backendProviderToProvider(raw) : null
}

export async function deleteProviderIPC(id: string): Promise<boolean> {
  return window.electronAPI!.provider!.delete(id) as Promise<boolean>
}

export async function activateProviderIPC(id: string): Promise<Provider | null> {
  const raw = await window.electronAPI!.provider!.activate(id) as BackendProvider | null
  // Re-initialize agent with the new provider
  await window.electronAPI!.agent!.reinitProvider()
  return raw ? backendProviderToProvider(raw) : null
}

// =============================================================================
// Phase 2: LlmProvider-aware IPC wrappers
// =============================================================================
//
// These all return masked DTOs (no apiKey / accessToken). `provider:test`,
// `provider:testModel`, and `provider:syncModels` are used by the
// ProviderManager / ProviderModelEditor to integrate with the new
// ProviderHealthService and ModelSyncService. The `provider` field in
// the active config carries the runtime config so the agent runtime
// can adopt it incrementally.

export interface ProviderHealthDTO {
  providerId: string
  ok: boolean
  latencyMs?: number
  checkedAt: number
  errorKind?: 'auth' | 'network' | 'rate_limit' | 'invalid_model' | 'invalid_config' | 'unknown'
  message?: string
}

export interface ModelCapabilityDTO {
  providerId: string
  modelId: string
  displayName?: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsToolUse?: boolean
  supportsVision?: boolean
  supportsReasoning?: boolean
  supportsPromptCache?: boolean
  /**
   * Per-model reasoning-effort options (LM Studio
   * `capabilities.reasoning.allowed_options` normalized). The chat
   * effort dropdown uses this list when non-empty, falling back to
   * the static catalog default. Empty / undefined means "no per-model
   * list — use the global options".
   */
  reasoningEffortOptions?: string[]
  /**
   * Whether the model is currently loaded into a local runtime (LM
   * Studio `loaded_instances.length > 0` or Ollama loaded state).
   * Surfaced as a small dot in model lists.
   */
  isLoaded?: boolean
  pricing?: Record<string, unknown>
  source: 'preset' | 'models-api' | 'user' | 'probe'
  updatedAt: number
}

export async function listLlmProvidersIPC(): Promise<BackendProvider[]> {
  return (await window.electronAPI!.provider!.listLlm()) as BackendProvider[]
}

export async function getLlmProviderIPC(id: string): Promise<BackendProvider | null> {
  return (await window.electronAPI!.provider!.getLlm(id)) as BackendProvider | null
}

export async function upsertLlmProviderIPC(
  data: Record<string, unknown>,
): Promise<{ ok: boolean; provider?: BackendProvider; code?: string; message?: string }> {
  return (await window.electronAPI!.provider!.upsertLlm(data)) as {
    ok: boolean
    provider?: BackendProvider
    code?: string
    message?: string
  }
}

export async function deleteLlmProviderIPC(id: string): Promise<boolean> {
  return (await window.electronAPI!.provider!.deleteLlm(id)) as boolean
}

export async function setDefaultLlmProviderIPC(id: string | null): Promise<boolean> {
  return (await window.electronAPI!.provider!.setDefaultLlm({ id })) as boolean
}

export async function getDefaultLlmProviderIPC(): Promise<Provider | null> {
  return (await window.electronAPI!.provider!.getDefault()) as Provider | null
}

export interface ProviderOAuthSessionDTO {
  sessionId: string
  oauthProviderId: 'openai-codex' | 'openrouter'
  method: 'browser' | 'device_code'
  state: 'pending' | 'completed' | 'failed' | 'cancelled'
  authorizeUrl?: string
  redirectUri?: string
  userCode?: string
  verificationUri?: string
  message?: string
  error?: string
  providerId?: string
  injectedModels?: string[]
  accountId?: string
}

export async function startProviderOAuthIPC(input: {
  oauthProviderId: 'openai-codex' | 'openrouter'
  method?: 'browser' | 'device_code'
  setAsDefault?: boolean
  openBrowser?: boolean
}): Promise<ProviderOAuthSessionDTO> {
  return (await window.electronAPI!.provider!.oauthStart!(input)) as unknown as ProviderOAuthSessionDTO
}

export async function getProviderOAuthStatusIPC(
  sessionId: string,
): Promise<ProviderOAuthSessionDTO> {
  return (await window.electronAPI!.provider!.oauthStatus!({ sessionId })) as unknown as ProviderOAuthSessionDTO
}

export async function submitProviderOAuthInputIPC(input: {
  sessionId: string
  input: string
}): Promise<ProviderOAuthSessionDTO> {
  return (await window.electronAPI!.provider!.oauthSubmit!(input)) as unknown as ProviderOAuthSessionDTO
}

export async function cancelProviderOAuthIPC(
  sessionId: string,
): Promise<ProviderOAuthSessionDTO> {
  return (await window.electronAPI!.provider!.oauthCancel!({ sessionId })) as unknown as ProviderOAuthSessionDTO
}

export async function logoutProviderOAuthIPC(
  providerId: string,
): Promise<{ ok: true; providerId: string }> {
  return await window.electronAPI!.provider!.oauthLogout!({ providerId })
}

/**
 * Set the memory worker provider and optional model override.
 * When provider id is null, the memory worker falls back to the default
 * provider. When modelId is null/empty, the model is auto-resolved from
 * the provider's configured model list.
 */
export async function setMemoryLlmProviderIPC(
  id: string | null,
  modelId?: string | null,
): Promise<boolean> {
  return (await window.electronAPI!.provider!.setMemory({ id, modelId: modelId ?? null })) as boolean
}

/** Get the memory worker provider (masked DTO) + model override. */
export async function getMemoryLlmProviderIPC(): Promise<Provider | null> {
  return (await window.electronAPI!.provider!.getMemory()) as Provider | null
}

export function testProviderIPC(
  payload: { providerId: string; presetKey?: string },
): Promise<ProviderHealthDTO>
export function testProviderIPC(body: {
  provider_type?: string
  base_url?: string
  api_key?: string
  model?: string
  auth_style?: string
}): Promise<ProviderTestResult>
export async function testProviderIPC(
  payload:
    | { providerId: string; presetKey?: string }
    | {
        provider_type?: string
        base_url?: string
        api_key?: string
        model?: string
        auth_style?: string
      },
): Promise<ProviderHealthDTO | ProviderTestResult> {
  if ('providerId' in payload) {
    return (await window.electronAPI!.provider!.test(payload)) as ProviderHealthDTO
  }

  return window.electronAPI!.net.testProvider(payload)
}

export async function testModelIPC(
  payload: { providerId: string; modelId: string },
): Promise<ProviderHealthDTO> {
  return (await window.electronAPI!.provider!.testModel(payload)) as ProviderHealthDTO
}

export async function syncProviderModelsIPC(
  payload: { providerId: string; presetKey?: string },
): Promise<{ ok: boolean; models: ModelCapabilityDTO[]; source: string; message?: string }> {
  return (await window.electronAPI!.provider!.syncModels(payload)) as {
    ok: boolean
    models: ModelCapabilityDTO[]
    source: string
    message?: string
  }
}

export async function upsertModelCapabilityIPC(
  capability: Partial<ModelCapabilityDTO> & { providerId: string; modelId: string },
): Promise<{ ok: boolean; capability: ModelCapabilityDTO }> {
  const raw = (await window.electronAPI!.provider!.upsertModelCapability(capability)) as unknown as {
    ok: boolean
    capability: ModelCapabilityDTO
  };
  return raw;
}

// Phase 3: persistent model capability reads.
export async function listModelCapabilitiesIPC(
  payload: { providerId: string },
): Promise<ModelCapabilityDTO[]> {
  return (await window.electronAPI!.provider!.listModelCapabilities(payload)) as ModelCapabilityDTO[];
}

export async function getModelCapabilityIPC(
  payload: { providerId: string; modelId: string },
): Promise<ModelCapabilityDTO | null> {
  return (await window.electronAPI!.provider!.getModelCapability(payload)) as ModelCapabilityDTO | null;
}

export async function deleteModelCapabilityIPC(
  payload: { providerId: string; modelId: string },
): Promise<boolean> {
  return (await window.electronAPI!.provider!.deleteModelCapability(payload)) as boolean;
}

// Output Style operations
export async function listOutputStylesIPC(): Promise<Array<{ id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean; isBuiltin?: boolean }>> {
  return await window.electronAPI!.outputStyle!.list() as Array<{ id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean; isBuiltin?: boolean }>
}

export async function getOutputStyleIPC(id: string): Promise<{ id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean; isBuiltin?: boolean } | null> {
  return await window.electronAPI!.outputStyle!.get(id) as { id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean; isBuiltin?: boolean } | null
}

export async function upsertOutputStyleIPC(data: { id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean }): Promise<{ id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean; isBuiltin?: boolean } | null> {
  return await window.electronAPI!.outputStyle!.upsert(data) as { id: string; name: string; description?: string; prompt: string; keepCodingInstructions?: boolean; isBuiltin?: boolean } | null
}

export async function deleteOutputStyleIPC(id: string): Promise<boolean> {
  return window.electronAPI!.outputStyle!.delete(id) as Promise<boolean>
}

// Project operations

/**
 * Canonical path of the shared no-project workspace (`~/.duya/workspace`).
 * Returns empty string when the IPC is unavailable (e.g. browser dev mode).
 */
export async function getNoProjectWorkspaceIPC(): Promise<string> {
  if (!window.electronAPI?.app?.getNoProjectWorkspace) return '';
  return window.electronAPI.app.getNoProjectWorkspace();
}

export async function getProjectGroupsIPC(): Promise<ProjectGroup[]> {
  // A project is a local directory, and the browser surface has neither a
  // project table nor local file access. Answering with an empty roster
  // keeps the session list loadable; throwing here would fail the whole
  // read and leave the surface with no sessions at all.
  if (window.electronAPI?.project === undefined) return [];
  const [dbProjectsRaw, noProjectWorkspace] = await Promise.all([
    window.electronAPI!.project.getGroups() as Promise<DbProjectGroup[]>,
    getNoProjectWorkspaceIPC(),
  ]);
  // No-project sessions share ~/.duya/workspace; they must not show up as a
  // regular project group — they are rendered in the flat "无项目" list.
  const isNoProject = (wd: string) => !wd || (noProjectWorkspace !== '' && wd === noProjectWorkspace);
  const dbProjects = dbProjectsRaw.filter((p) => !isNoProject(p.working_directory));
  const projects = dbProjects.map(backendProjectToProject)

  if (!window.electronAPI?.projects?.getRecentFolders) {
    return projects
  }

  // Plan 525: a multi-path project entity is ONE group anchored at its
  // canonical root; a recent folder that is ANY path of an already-listed
  // entity must not appear as a second entry.
  const entityPaths = new Set<string>()
  const normalizePathKey = (p: string) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase()
  if (window.electronAPI?.projects?.list) {
    try {
      const entities = await window.electronAPI.projects.list()
      if (entities.success) {
        for (const entity of entities.projects) {
          for (const entry of entity.paths) entityPaths.add(normalizePathKey(entry.path))
        }
      }
    } catch {
      // entity IPC unavailable — fall back to group paths only
    }
  }
  const existingPaths = new Set(projects.map((project) => project.workingDirectory))
  const isCovered = (wd: string) =>
    existingPaths.has(wd) || entityPaths.has(normalizePathKey(wd))
  const recentFolders = (await window.electronAPI.projects.getRecentFolders())
    .filter((wd) => !isNoProject(wd))
  const recentProjects = recentFolders
    .filter((workingDirectory) => workingDirectory && !isCovered(workingDirectory))
    .map((workingDirectory, index) => ({
      workingDirectory,
      projectName: workingDirectory.split(/[\\/]/).pop() || 'Untitled',
      threadCount: 0,
      lastActivity: Date.now() - index,
      createdAt: Date.now() - index,
      isExpanded: true,
    }))

  return [...projects, ...recentProjects]
}

export async function addRecentFolderIPC(workingDirectory: string): Promise<ProjectGroup[]> {
  if (window.electronAPI?.projects?.addRecentFolder) {
    await window.electronAPI.projects.addRecentFolder(workingDirectory)
  }
  return getProjectGroupsIPC()
}

// Lock operations
export async function acquireLockIPC(
  sessionId: string,
  lockId: string,
  owner: string,
  ttlSec = 300
): Promise<boolean> {
  return window.electronAPI!.lock.acquire(sessionId, lockId, owner, ttlSec) as Promise<boolean>
}

export async function releaseLockIPC(sessionId: string, lockId: string): Promise<boolean> {
  return window.electronAPI!.lock.release(sessionId, lockId) as Promise<boolean>
}

export async function isLockedIPC(sessionId: string): Promise<boolean> {
  return window.electronAPI!.lock.isLocked(sessionId) as Promise<boolean>
}

// Settings operations
export async function getAllSettingsIPC(): Promise<Record<string, string>> {
  return window.electronAPI!.settingsDb.getAll() as Promise<Record<string, string>>
}

// Memory system toggle: persists config.toml `memory.memory_enabled` and
// hot-pauses/resumes (or hot-starts) the memory worker. Use alongside
// useSettings.save({ memoryEnabled }) which only writes the SQLite mirror.
export async function setMemoryEnabledIPC(
  enabled: boolean,
): Promise<{ ok: boolean; worker?: string; error?: string }> {
  return window.electronAPI!.settings.setMemoryEnabled(enabled)
}

export async function getMemoryEnabledIPC(): Promise<{
  success: boolean
  enabled: boolean
  error?: string
}> {
  return window.electronAPI!.settings.getMemoryEnabled()
}

// Permission operations
export async function createPermissionRequestIPC(data: {
  id: string
  sessionId?: string
  toolName: string
  toolInput?: Record<string, unknown>
}): Promise<PermissionRequest | null> {
  return window.electronAPI!.permission.create(data) as Promise<PermissionRequest>
}

export async function resolvePermissionIPC(
  id: string,
  status: string,
  extra?: {
    message?: string
    updatedPermissions?: unknown[]
    updatedInput?: Record<string, unknown>
    sessionId?: string
  }
): Promise<PermissionRequest | null> {
  return window.electronAPI!.permission.resolve(id, status, extra) as Promise<PermissionRequest>
}

// Migration operations
export interface MigrationCheckResult {
  needed: boolean
  sourcePath: string | null
  targetExists: boolean
}

export async function checkMigrationNeededIPC(newDbPath: string): Promise<MigrationCheckResult> {
  return window.electronAPI!.migration.checkNeeded(newDbPath)
}

export async function migrateDatabaseIPC(sourcePath: string, targetPath: string): Promise<{ success: boolean }> {
  return window.electronAPI!.migration.migrate(sourcePath, targetPath)
}

// Network operations (external API calls via Electron main process)
export interface ProviderTestResult {
  success: boolean
  message?: string
  error?: {
    code: string
    message: string
    suggestion?: string
  }
}

export interface OllamaModel {
  id: string
  name: string
  size?: number
  modified_at?: string
}

export interface OllamaModelsResult {
  success: boolean
  models?: OllamaModel[]
  error?: string
}

export async function getOllamaModelsIPC(baseUrl: string): Promise<OllamaModelsResult> {
  return window.electronAPI!.net.getOllamaModels(baseUrl)
}

/**
 * Plan 205 Phase H1: list available models for a provider. Used
 * by `ProviderEditView` so the user can pick a model from a
 * dropdown (the OpenAI-compatible `/v1/models` shape, normalized
 * across vendors).
 */
export interface FetchedModel {
  id: string;
  ownedBy: string | null;
  /**
   * Active context window (tokens) for the model. LM Studio distinguishes
   * the model's absolute cap (`max_context_length`) from the currently
   * loaded instance's config (`loaded_instances[0].config.context_length`).
   * We prefer the loaded value so the renderer can show what is actually
   * hot, and fall back to `max_context_length` when the model is not
   * loaded. Lets the renderer seed a per-model context window instead of
   * assuming 200K/1M.
   */
  contextLength?: number;
  /**
   * Absolute context-window ceiling of the model (tokens), independent of
   * whether it is currently loaded. Sourced from LM Studio
   * `max_context_length`. When this is larger than `contextLength`, the
   * user can increase the loaded context up to this limit. `undefined`
   * when the source API does not expose it (e.g. plain OpenAI `/v1/models`).
   */
  contextWindowMax?: number;
  /**
   * Per-request output ceiling (tokens), when the source API exposes it
   * (e.g. OpenRouter `top_provider.max_completion_tokens`). Persisted to
   * the capability table so the agent can size max_tokens correctly
   * instead of falling back to the built-in default — critical for
   * reasoning models whose thinking shares the output budget.
   */
  maxOutputTokens?: number;
  /**
   * Whether the model accepts image input. Sourced from LM Studio
   * `capabilities.vision`. `undefined` when the source does not expose
   * it (e.g. plain OpenAI `/v1/models`).
   */
  supportsVision?: boolean;
  /**
   * Whether the model is trained for function/tool calling. Sourced from
   * LM Studio `capabilities.trained_for_tool_use`. `undefined` when the
   * source does not expose it. Critical for agent mode — a text-only
   * chat model MUST NOT be wired with the tool-use loop.
   */
  supportsToolUse?: boolean;
  /**
   * Whether the model emits a separate reasoning/thinking stream.
   * Sourced from LM Studio `capabilities.reasoning.allowed_options`
   * (when at least one non-`off` option is listed) or
   * `capabilities.reasoning.default` (when no `allowed_options`). Used
   * by the agent loop to decide whether to surface `<thinking>` blocks
   * and whether to send `reasoning_effort` in the request.
   */
  supportsReasoning?: boolean;
  /**
   * Model quantization/format family (e.g. `'gguf'`, `'mlx'` for LM
   * Studio). Display-only — surfaced as a small badge in the settings
   * model list so users can tell CPU-optimized GGUF from Apple-Silicon
   * MLX variants at a glance.
   */
  format?: string | null;
  /**
   * Whether the model is currently loaded into the LM Studio / Ollama
   * runtime. Sourced from `loaded_instances.length > 0` (with at least
   * one valid numeric `context_length`). Lets the user tell "this
   * model is hot and ready" from "this is a known model that the user
   * has to load first". Surfaced as a small dot in the chat dropdown.
   */
  isLoaded?: boolean;
  /**
   * The actual reasoning-effort options the model accepts, sourced from
   * LM Studio `capabilities.reasoning.allowed_options` (after
   * normalization: lowercased / trimmed / deduped, excluding `'off'`
   * and `'on'` which are binary toggles not effort levels). Drives the
   * chat-side effort dropdown so e.g. a model with `[low, medium]`
   * shows only those two options instead of the static `[minimal,
   * low, medium, high, xhigh, max]` fallback. Empty array when the
   * source did not enumerate options or the model does not reason.
   */
  reasoningEffortOptions?: string[];
}

export interface FetchProviderModelsResult {
  success: boolean;
  models?: FetchedModel[];
  error?: {
    code: string;
    message: string;
    suggestion?: string;
  };
}

export interface FetchProviderModelsBody {
  protocol?: string;
  base_url?: string;
  api_key?: string;
  auth_style?: 'api_key' | 'auth_token' | 'env_only' | 'custom_header';
  /**
   * Plan 209 fix-up: when the renderer is editing an existing
   * provider and the user has NOT typed a new key, the on-disk
   * key is used to drive the fetch. The renderer never sees the
   * raw key, so it has to ask the main process to look it up.
   *
   * The IPC handler resolves this in priority order:
   *   1. If `api_key` is a non-empty, non-masked string, use it
   *      (the user retyped).
   *   2. Else if `provider_id` is set and the on-disk provider
   *      has a real key, use the on-disk key.
   *   3. Else fall back to whatever was sent (likely empty →
   *      NO_CREDENTIALS).
   */
  provider_id?: string;
}

export async function fetchProviderModelsIPC(
  body: FetchProviderModelsBody,
): Promise<FetchProviderModelsResult> {
  return window.electronAPI!.net.getProviderModels(body);
}

export interface BridgeTestResult {
  success: boolean
  message: string
  details?: string
}

export async function testBridgeChannelIPC(channel: string): Promise<BridgeTestResult> {
  return window.electronAPI!.net.testBridgeChannel(channel)
}

// Weixin QR Login
export interface WeixinQrStartResult {
  success: boolean
  sessionId?: string
  qrImage?: string
  error?: string
}

export interface WeixinQrPollResult {
  success: boolean
  status?: string
  qr_image?: string
  account_id?: string
  error?: string
}

export async function weixinQrStartIPC(): Promise<WeixinQrStartResult> {
  return window.electronAPI!.net.weixinQrStart()
}

export async function weixinQrPollIPC(sessionId: string): Promise<WeixinQrPollResult> {
  return window.electronAPI!.net.weixinQrPoll(sessionId)
}

export async function weixinQrCancelIPC(sessionId: string): Promise<{ success: boolean }> {
  return window.electronAPI!.net.weixinQrCancel(sessionId)
}

// Weixin Account Management
export interface WeixinAccount {
  account_id: string
  user_id: string
  name: string
  base_url: string
  cdn_base_url: string
  token: string
  enabled: number
  last_login_at: number
}

export async function getWeixinAccountsIPC(): Promise<WeixinAccount[]> {
  return window.electronAPI!.weixin.getAccounts() as Promise<WeixinAccount[]>
}

export async function upsertWeixinAccountIPC(data: {
  accountId: string
  userId?: string
  name?: string
  baseUrl?: string
  cdnBaseUrl?: string
  token: string
  enabled?: boolean
}): Promise<WeixinAccount> {
  return window.electronAPI!.weixin.upsertAccount(data) as Promise<WeixinAccount>
}

export async function updateWeixinAccountIPC(accountId: string, data: {
  enabled?: boolean
  name?: string
}): Promise<WeixinAccount | null> {
  return window.electronAPI!.weixin.updateAccount(accountId, data) as Promise<WeixinAccount | null>
}

export async function deleteWeixinAccountIPC(accountId: string): Promise<boolean> {
  return window.electronAPI!.weixin.deleteAccount(accountId) as Promise<boolean>
}

export async function listMemoryIPC(): Promise<{ entries: MemoryEntry[]; enabled: boolean }> {
  return window.electronAPI!.memory.list()
}

/**
 * Fetch the memory system log (Phase 1 + Phase 2 activity) for the
 * Settings → Memory → Activity view.
 */
export interface MemorySystemLogEntry {
  ts: number;
  phase: 'phase1' | 'phase2' | 'phase3' | 'system';
  event_type: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  detail: Record<string, unknown> | null;
  rollout_id?: string | null;
  run_id?: string | null;
  session_id?: string | null;
}

export interface ListMemorySystemLogIPCArgs {
  limit?: number;
  phase?: 'phase1' | 'phase2' | 'phase3' | 'system';
  runId?: string;
  since?: number;
}

export interface RagRebuildIPCResult {
  ok: boolean;
  error?: string;
  documents?: number;
  embedded?: number;
  scanRoots?: string[];
  durationMs?: number;
}

/** Trigger an on-demand rebuild of the retrievable memory (RAG) index. */
export async function ragRebuildMemoryIPC(): Promise<RagRebuildIPCResult> {
  return window.electronAPI!.memory.ragRebuild()
}

export async function listMemorySystemLogIPC(
  opts?: ListMemorySystemLogIPCArgs
): Promise<{ entries: MemorySystemLogEntry[]; total: number }> {
  return window.electronAPI!.memory.systemLog({ ...(opts ?? {}) })
}
