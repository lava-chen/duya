import { ArtifactReader, LocalArtifactActions } from "./artifact-reference";
import { CodingSettings } from "./coding-settings";
import { CodingTitles, titleFromEntries } from "./workbench/session-title";
import { SessionGitProvider } from "./workbench/session-git";
import {CodingMcpServices,CodingMentionSources, codingWorkspaceSources} from "./workbench/mention-sources";
import type { MentionBinding } from "@duya/plugin/session";
import { McpInventoryContext } from "./workbench/context-usage";
import "./workbench/workbench.css";
import type { NewSessionModel } from "./workbench/runtime/models";
import { CodingAttachmentDraftProvider, CodingAttachments, prepareCodingAttachments, uploadCodingAttachments, type CodingAttachmentDraft } from "./coding-attachments";
import styles from "./coding-view.module.css";
import { Button, Dialog } from "@duya/ui/primitives";
import { WorkbenchSurface } from "@duya/ui/workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HostContext, AgentUiPlugin, HostLocalEnvironmentInput, HostLocalEnvironmentPreset } from "@duya/ui";
import { createBuiltinUiExtensions, type UiFileEntry } from "./views";
import { activateUi, ModelCatalogProvider, UiExtensionProvider, UiShellHost } from "./workbench/runtime";
import type { SessionHubPort } from "@duya/plugin/session";
import { encodeCodingInput, selectSessionModelProfile, type CodingPlanInput } from "../presentation/index.js";
import { NewChatContext } from "./new-chat-context";
import { readLastWorkspace, rememberWorkspace } from "./last-workspace";
import { codingPresentation, type SessionProjection } from "../presentation/projection.js";
import type { JsonValue, PolicyOverrides, SecurityProfile } from "@duya-ai/protocol";
import type { UiHostAction } from "./extensions/types";
import { codingWorkbenchPoints, workbenchViewExtension } from "./workbench/installed-views";
import { createCodingUiExtension } from "./coding-extension";
import {
  buildCodingGrants,
  normalizePermissionMode,
  parsePermissionRuleList,
} from "../permissions.js";
import { CodingPermissionHostContext } from "./views";
import manifest from "../../duya-plugin.json" with { type: "json" };
import { CODING_PROTOCOL_ID } from "../protocol.js";
export { createCodingUiExtension } from "./coding-extension";

type LaunchBlocker = { reason: "stdio-conflict" | "stdio-unclean"; servers: string[] };
function parseLaunchBlocker(value: unknown): LaunchBlocker | null {
  const info = value as Partial<LaunchBlocker> | null | undefined;
  if (info?.reason !== "stdio-conflict" && info?.reason !== "stdio-unclean") return null;
  return { reason: info.reason, servers: Array.isArray(info.servers)
    ? info.servers.filter((id): id is string => typeof id === "string").slice(0, 4) : [] };
}

// Keep SessionHub instances warm across Harness switches within the same Kernel
// connection so returning to Coding avoids re-hydrating summaries and transcripts.
const retainedCodingHubs = new WeakMap<HostContext["sessions"], SessionHubPort<SessionProjection>>();

function CodingView({ host }: { host: HostContext }) {
  const [titleRevision, setTitleRevision] = useState(0);
  const refreshTitles = useCallback(() => setTitleRevision(value => value + 1), []);
  const client = useMemo(() => host.sessions.withPresentation(codingPresentation), [host.sessions]);
  const titleService = useMemo(() => host.pluginService
    ? {
        request: host.pluginService,
        revision: titleRevision,
        changed: refreshTitles,
        previewTitle: client.listEntries
          ? async (actorId: string) => {
              const entries = await client.listEntries!(actorId, { afterSeq: 0, limit: 16 });
              return titleFromEntries(entries);
            }
          : undefined,
      }
    : undefined, [host.pluginService, titleRevision, refreshTitles, client]);
  const mentionSources = useCallback((actorId:string|null)=>actorId?codingWorkspaceSources(client,actorId):[],[client]);
  const mcpServices=useMemo(()=>({list:host.config?.listMcpServices,
    prepare:host.pluginService ? (path:string)=>host.pluginService!("prepare-workspace-tools",path) : undefined,
    attach:host.pluginService ? (actorId:string,server:string)=>host.pluginService!("attach-app",{actorId,server}) : undefined,
    manage:host.openPluginCenter?()=>host.openPluginCenter?.("mcp"):undefined,
  }),[host.config?.listMcpServices,host.openPluginCenter,host.pluginService]);
  const readArtifact = useMemo(() => client.readWorkspaceArtifact?.bind(client), [client]);
  const readSession = useMemo(() => client.openSession.bind(client), [client]);
  const activated = useMemo(() => activateUi({
    includeBuiltins: false,
    extraExtensions: [...createBuiltinUiExtensions({
      review: client.listWorkspaceReview && client.readWorkspaceReview ? {
        async list(_workspace, actorId, query) {
          if (!await host.sessions.hasCapability("workspace-review-v1")) {
            throw new Error(host.locale.toLowerCase().startsWith("zh")
              ? "当前 Kernel 版本还不支持改动审查。请更新并重启 Kernel。"
              : "The connected Kernel does not support Git review yet. Update and restart it.");
          }
          return client.listWorkspaceReview!(actorId, query);
        },
        diff: (_workspace, path, actorId, query) => client.readWorkspaceReview!(actorId, path, query),
      } : undefined,
      files: {
        async list(_workspace, path, actorId) {
          const entries: UiFileEntry[] = [];
          let cursor: string | undefined;
          do {
            const page = await client.listWorkspaceFiles(actorId, path, cursor);
            for (const entry of page.entries) {
              if (entry.kind === "other") continue;
              entries.push({
                name: entry.name,
                path: path ? `${path}/${entry.name}` : entry.name,
                kind: entry.kind === "dir" ? "directory" : "file",
              });
            }
            cursor = page.next_cursor ?? undefined;
          } while (cursor && entries.length < 4096);
          return entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1);
        },
        read: (_workspace, path, actorId) => client.readWorkspaceFile(actorId, path),
      },
    }), createCodingUiExtension(), workbenchViewExtension(host.workbenchViews)],
  }), [client, host.sessions, host.locale, host.workbenchViews]);
  const chooseDirectory = host.bridge.chooseDirectory;
  const [hub, setHub] = useState<SessionHubPort<SessionProjection> | undefined>(() => retainedCodingHubs.get(host.sessions));
  const [openingInitial, setOpeningInitial] = useState(false);
  const [remembered] = useState(() => host.canCreateLocalSessions ? readLastWorkspace() : undefined);
  const [workspace, setWorkspace] = useState(() => remembered?.path ?? "");
  const environmentPort = host.config?.localEnvironments;
  const [environmentPresets, setEnvironmentPresets] = useState<readonly HostLocalEnvironmentPreset[]>([]);
  const [presetId, setPresetId] = useState(() => remembered?.presetId);
  const [presetsReady, setPresetsReady] = useState(false);
  const selectedPreset = environmentPresets.find(preset => preset.id === presetId);
  const restoringWorkspace = Boolean(presetId && !presetsReady);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [launchDraft, setLaunchDraft] = useState<{ id: string; text: string }>();
  useEffect(() => {
    const seed = host.newConversationDraft;
    if (!seed || !host.canCreateLocalSessions) return;
    setLaunchDraft({ id: seed.id, text: seed.text });
    setNewChatOpen(true);
    seed.acknowledge();
  }, [host.newConversationDraft, host.canCreateLocalSessions]);
  const launch = useRef<{ signature: string; id: string; modelConfirmedActorId?: string } | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const creating = useRef(false);
  const [pendingCreate, setPendingCreate] = useState(false);
  const [profile, setProfile] = useState<SecurityProfile>("workspace");
  const [sandboxConfig, setSandboxConfig] = useState<Partial<PolicyOverrides> | null>(null);
  const [configFile, setConfigFile] = useState("");
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [error, setError] = useState("");
  const [toolFailure, setToolFailure] = useState<{ path: string; full: boolean }>();
  const [workspaceTrust, setWorkspaceTrust] = useState<{ path: string; state: "ask" | "restricted" | "trusted" }>();
  const [trustBusy, setTrustBusy] = useState(false);
  const [launchBlocker, setLaunchBlocker] = useState<LaunchBlocker | null>(null);
  const pluginService = host.pluginService;
  const nativeArtifact = useMemo(() => pluginService && host.bridge.menu
    ? (actorId: string, entryId: string, action: "open" | "reveal") => pluginService("coding-artifact-local-action", { actorId, entryId, action })
    : undefined, [pluginService, host.bridge.menu]);
  const protectedSend = useRef<{ actorId: string; message: string; key: string }>();
  const drafting = Boolean(host.canCreateLocalSessions && hub && (newChatOpen || (!hub.getActive() && !openingInitial)));
  const prepareTools = useCallback(async (path: string) => {
    try {
      await pluginService?.("prepare-workspace-tools", path);
      setToolFailure(previous => previous?.path === path ? undefined : previous);
    } catch (error) {
      setToolFailure({ path, full: String(error).includes("512 MiB") });
    }
  }, [pluginService]);
  const checkLaunch = useCallback(async () =>
    parseLaunchBlocker(await pluginService?.("session-launch-blocker")), [pluginService]);
  useEffect(() => {
    if (!drafting || !pluginService) return;
    let live = true;
    let checking = false;
    const refresh = async () => {
      if (checking) return;
      checking = true;
      try {
        const next = await checkLaunch();
        if (live) setLaunchBlocker(current => current?.reason === next?.reason &&
          current?.servers.join("\0") === next?.servers.join("\0") ? current : next);
      } catch { /* Old Hosts may not expose advisory launch status. */ }
      finally { checking = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3000);
    window.addEventListener("focus", refresh);
    return () => { live = false; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [drafting, pluginService, checkLaunch]);
  useEffect(() => {
    if (!drafting || !workspace || !pluginService) return;
    let live = true;
    void pluginService("workspace-trust-status", workspace).then(state => {
      if (!live) return;
      // Warm the trusted binding during composition. Submit still rechecks trust and readiness.
      if (state === "trusted") void prepareTools(workspace);
      setWorkspaceTrust(state === "ask" || state === "restricted" || state === "trusted" ? { path: workspace, state } : undefined);
    }, () => {});
    return () => { live = false; };
  }, [drafting, workspace, pluginService, prepareTools]);
  const [isolationOpen, setIsolationOpen] = useState(false);
  const zh = host.locale.toLowerCase().startsWith("zh");

  useEffect(() => {
    let active = true;
    setError("");
    if (attempt === 0) {
      const cached = retainedCodingHubs.get(host.sessions);
      if (cached) {
        setHub(cached);
        setOpeningInitial(false);
        void cached.refreshSummaries().catch(() => {});
        const requested = host.sidebar?.initialSessionId;
        if (requested && cached.getActive()?.actorId !== requested) {
          void cached.openOrFocus(requested).catch(() => {});
        }
        return () => { active = false; };
      }
    } else {
      const previous = retainedCodingHubs.get(host.sessions);
      if (previous) {
        retainedCodingHubs.delete(host.sessions);
        void previous.dispose().catch(() => {});
      }
    }
    setHub(undefined); setOpeningInitial(false);
    const next = host.sessions.createHub(codingPresentation, {
      includeSession: s => s.protocol === CODING_PROTOCOL_ID,
    });
    void next.refreshSummaries().then(sessions => {
      if (!active) return;
      retainedCodingHubs.set(host.sessions, next);
      const target = sessions.find(session => session.actorId === host.sidebar?.initialSessionId)
        ?? sessions.find(session => !session.parentActorId) ?? sessions[0];
      // Show the shell and sidebar immediately instead of blocking on initial session hydration.
      setOpeningInitial(Boolean(target));
      setHub(next);
      if (target) {
        void next.openOrFocus(target.actorId)
          .catch(() => {})
          .finally(() => { if (active) setOpeningInitial(false); });
      }
    }).catch(() => {
      if (active) setError(zh ? "无法读取 Coding 会话。" : "Could not read Coding sessions.");
    });
    return () => {
      active = false;
      if (retainedCodingHubs.get(host.sessions) !== next) {
        void next.dispose().catch(() => {});
      }
    };
  }, [host.sessions, attempt, zh]);

  useEffect(() => {
    let current = true;
    setPresetsReady(false);
    const done = (presets: readonly HostLocalEnvironmentPreset[]) => {
      if (current) { setEnvironmentPresets(presets); setPresetsReady(true); }
    };
    if (environmentPort) void environmentPort.list().then(done, () => done([]));
    else done([]);
    return () => { current = false; };
  }, [environmentPort]);

  useEffect(() => {
    if (!presetId || !presetsReady) return;
    if (!selectedPreset || !selectedPreset.roots.some(root => root.path === workspace)) {
      // Never restore a removed preset's folder as an unrestricted local selection.
      setWorkspace("");
      setPresetId(undefined);
      rememberWorkspace("");
    }
  }, [presetId, presetsReady, selectedPreset, workspace]);

  const selectEnvironment = (preset?: HostLocalEnvironmentPreset) => {
    if (!preset && !presetId) return;
    setPresetId(preset?.id);
    setWorkspace(preset?.cwd ?? "");
    rememberWorkspace(preset?.cwd ?? "", preset?.id);
  };
  const saveEnvironment = async (input: HostLocalEnvironmentInput) => {
    if (!environmentPort) return;
    const saved = await environmentPort.save(input);
    setEnvironmentPresets(current => [...current.filter(item => item.id !== saved.id), saved]);
    selectEnvironment(saved);
  };

  const choose = useCallback(async () => {
    const result = await chooseDirectory?.();
    if (result) { setPresetId(undefined); setWorkspace(result); rememberWorkspace(result); }
  }, [chooseDirectory]);

  const [attachmentReady, setAttachmentReady] = useState(false);
  useEffect(() => {
    let live = true;
    setAttachmentReady(false);
    if (host.config?.attachments) void host.sessions.hasCapability("attachments-v1")
      .then(ready => { if (live) setAttachmentReady(ready); }).catch(() => {});
    return () => { live = false; };
  }, [host.config?.attachments, host.sessions]);
  const attachmentPort = attachmentReady ? host.config?.attachments : undefined;

  const create = useCallback(async (prompt: string, drafts: readonly CodingAttachmentDraft[] = [], mentions: readonly MentionBinding[] = [], model?: NewSessionModel, plan?: CodingPlanInput): Promise<boolean> => {
    if (!host.canCreateLocalSessions || !hub || creating.current || loadingConfig || restoringWorkspace ||
        (presetId && !selectedPreset?.roots.some(root => root.path === workspace)) || (configFile && !sandboxConfig)) return false;
    creating.current = true;
    setPendingCreate(true);
    setNewChatOpen(true);
    setError("");
    try {
      const knownDirectory = selectedPreset
        ? selectedPreset.roots.some(root => root.path === workspace) ? workspace : selectedPreset.cwd
        : workspace;
      let conflict: LaunchBlocker | null = null;
      let directory = knownDirectory;
      let trust: unknown;
      let loadedPermissions: unknown;
      let prepared: Map<string, Uint8Array>;
      let networkPolicyCapable = true;
      let toolsPromise: Promise<unknown> | undefined;

      if (directory) {
        const trustPromise = pluginService?.("workspace-trust-status", directory).catch(() => undefined);
        // Start preparing workspace tools as soon as trust is confirmed so it overlaps
        // with permissions loading, attachment preparation, and session startup.
        toolsPromise = trustPromise?.then(state =>
          state === "trusted" ? prepareTools(directory!) : undefined,
        );
        const [launchConflict, trustState, perms, preparedMap, hasNetCap] = await Promise.all([
          checkLaunch().catch(() => null),
          trustPromise,
          pluginService?.("coding-permissions-load", { workspace: directory }).catch(() => null),
          prepareCodingAttachments(drafts, zh),
          sandboxConfig ? host.sessions.hasCapability("network-policy-v1") : Promise.resolve(true),
        ]);
        conflict = launchConflict;
        trust = trustState;
        loadedPermissions = perms;
        prepared = preparedMap;
        networkPolicyCapable = hasNetCap;
      } else {
        conflict = await checkLaunch().catch(() => null);
        if (conflict) { setLaunchBlocker(conflict); return false; }
        directory = (await chooseDirectory?.()) ?? "";
        if (!directory) return false;
        const trustPromise = pluginService?.("workspace-trust-status", directory).catch(() => undefined);
        toolsPromise = trustPromise?.then(state =>
          state === "trusted" ? prepareTools(directory!) : undefined,
        );
        const [trustState, perms, preparedMap, hasNetCap] = await Promise.all([
          trustPromise,
          pluginService?.("coding-permissions-load", { workspace: directory }).catch(() => null),
          prepareCodingAttachments(drafts, zh),
          sandboxConfig ? host.sessions.hasCapability("network-policy-v1") : Promise.resolve(true),
        ]);
        trust = trustState;
        loadedPermissions = perms;
        prepared = preparedMap;
        networkPolicyCapable = hasNetCap;
      }

      if (conflict) { setLaunchBlocker(conflict); return false; }
      setWorkspace(directory);
      rememberWorkspace(directory, selectedPreset?.id);
      if (trust === "ask") { setWorkspaceTrust({ path: directory, state: "ask" }); return false; }

      const environment = host.sessions.workspaceBinding(directory, profile);
      if (selectedPreset) {
        environment.workspace.roots = [...selectedPreset.roots.filter(root => root.path === directory),
          ...selectedPreset.roots.filter(root => root.path !== directory)];
        environment.overrides.env_vars = { ...selectedPreset.envVars };
      }
      if (sandboxConfig) {
        if (!networkPolicyCapable) {
          throw new Error(zh ? "请重启 Kernel 以使用自定义隔离策略。" : "Restart the Kernel to use custom isolation settings.");
        }
        environment.overrides = {
          ...environment.overrides,
          ...sandboxConfig,
          deny_read: [...environment.overrides.deny_read, ...(sandboxConfig.deny_read ?? [])],
          env_vars: { ...environment.overrides.env_vars, ...sandboxConfig.env_vars },
        };
      }

      const loaded = loadedPermissions as { defaultMode?: unknown; rules?: unknown } | null | undefined;
      const mode = normalizePermissionMode(loaded?.defaultMode) ?? "auto";
      const persistedRules = parsePermissionRuleList(loaded?.rules);
      const metadata: Record<string, JsonValue> = {
        ...(model?.profileId ? { modelProfile: model.profileId } : {}),
        ...(model && model.effort !== "default" ? { reasoningEffort: model.effort } : {}),
        ...(mode !== "auto" || persistedRules.length > 0
          ? { initialPermissions: { mode, persistedRules } as unknown as JsonValue }
          : {}),
      };

      // Retry the same submit without spawning a duplicate on a lost response.
      const signature = JSON.stringify([environment, prompt, drafts.map(draft => draft.key), mentions, model, plan]);
      if (launch.current?.signature !== signature) {
        launch.current = { signature, id: crypto.randomUUID() };
      }
      const attempt = launch.current;
      const requestId = attempt.id;
      const created = await client.createSession({
        harnessSpec: { type: "template", name: manifest.agent.harnessName || manifest.agent.name },
        protocol: CODING_PROTOCOL_ID,
        traits: manifest.agent.protocol.traits,
        mounts: [{ virtual_path: "/workspace", host_path: directory, mode: environment.workspace.roots[0]?.mode ?? "read_write" }],
        environment,
        grants: buildCodingGrants("auto"),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        idempotencyKey: `new-chat:${requestId}`,
      });
      const openHandlePromise = (async () => {
        await hub.refreshSummaries();
        return hub.openOrFocus(created.actor_id);
      })();
      const attachmentsPromise = drafts.length > 0
        ? uploadCodingAttachments(attachmentPort, created.actor_id, drafts, prepared, zh)
        : Promise.resolve([]);
      const [handle, attachments] = await Promise.all([openHandlePromise, attachmentsPromise]);
      if (toolsPromise) await toolsPromise;
      // Spawn metadata drives the UI summary, not the Harness control state.
      // Confirm the real binding before sending the first prompt; do not resend
      // the model command when retrying an already admitted prompt.
      if (model?.profileId && attempt.modelConfirmedActorId !== created.actor_id) {
        await selectSessionModelProfile(handle, model.profileId);
        attempt.modelConfirmedActorId = created.actor_id;
      }
      await handle.send(encodeCodingInput(prompt, { attachments, mentions, plan }), `new-chat-send:${requestId}`);
      if (prompt.trim()) void pluginService?.("coding-title-generate", { id: created.actor_id })
        .then(refreshTitles).catch(() => {});
      launch.current = undefined;
      setLaunchDraft(undefined);
      setNewChatOpen(false);
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "";
      const reason = message.includes("Local stdio MCP and protected sessions cannot run concurrently") ? "stdio-conflict"
        : message.includes("Local stdio MCP did not shut down cleanly") ? "stdio-unclean" : undefined;
      if (reason) setLaunchBlocker(await checkLaunch().catch(() => null) ?? { reason, servers: [] });
      else setError(message || (zh ? "无法创建 Coding 会话。" : "Could not create a Coding session."));
      return false;
    } finally {
      creating.current = false;
      setPendingCreate(false);
    }
  }, [host, hub, client, workspace, presetId, restoringWorkspace, selectedPreset, profile, sandboxConfig, loadingConfig, configFile, chooseDirectory, zh, attachmentPort, checkLaunch, pluginService, refreshTitles]);

  const openNew = useCallback((_prompt?: string, groupWorkspace?: string) => {
    if (!creating.current) {
      if (groupWorkspace !== undefined) {
        const preset = selectedPreset?.roots.some(root => root.path === groupWorkspace) ? selectedPreset : undefined;
        setPresetId(preset?.id);
        setWorkspace(groupWorkspace);
        rememberWorkspace(groupWorkspace, preset?.id);
      }
      setError(""); setLaunchDraft(undefined); setNewChatOpen(true);
    }
  }, [selectedPreset]);

  const chooseWorkspace = useCallback(() => {
    void choose().catch(() => host.notify(zh ? "无法打开目录选择器" : "Directory picker unavailable"));
  }, [choose, host, zh]);

  // Low-frequency host operations live in the header overflow menu instead of a permanent toolbar.
  const hostActions = useMemo<UiHostAction[]>(() => {
    const actions: UiHostAction[] = [];
    if (host.canCreateLocalSessions) {
      actions.push({
        id: "host.new-session",
        label: pendingCreate ? (zh ? "创建中…" : "Creating…") : (zh ? "新建会话" : "New session"),
        icon: "plus",
        disabled: pendingCreate || loadingConfig || Boolean(configFile && !sandboxConfig),
        onSelect: openNew,
      });
      actions.push({
        id: "host.isolation",
        label: zh ? "新会话隔离…" : "New session isolation…",
        icon: "settings",
        onSelect: () => setIsolationOpen(true),
      });
    }
    if (chooseDirectory) {
      actions.push({
        id: "host.choose-workspace",
        label: zh ? "选择工作区…" : "Choose workspace…",
        icon: "folderPlus",
        onSelect: chooseWorkspace,
      });
    }
    actions.push({
      id: "host.refresh",
      label: zh ? "刷新" : "Refresh",
      icon: "refresh",
      onSelect: () => setAttempt(value => value + 1),
    });
    return actions;
  }, [host, pendingCreate, loadingConfig, configFile, sandboxConfig, openNew, chooseDirectory, chooseWorkspace, zh]);

  const recent = [...new Set((hub?.getSnapshot().summaries ?? []).map(session => session.workspace)
    .filter((path): path is string => Boolean(path?.startsWith("/"))))].slice(0, 12);
  const selectSession = async (actorId: string) => {
    if (!hub || creating.current) return;
    await hub.openOrFocus(actorId);
    setLaunchDraft(undefined);
    setNewChatOpen(false);
    setError("");
  };

  const trust = workspaceTrust?.path === workspace ? workspaceTrust : undefined;
  async function decideWorkspace(trusted: boolean) {
    if (!trust || !pluginService || trustBusy) return;
    setTrustBusy(true);
    try {
      await pluginService("workspace-trust-decide", { path: trust.path, trust: trusted });
      if (trusted) void prepareTools(trust.path);
      setWorkspaceTrust({ path: trust.path, state: trusted ? "trusted" : "restricted" });
      setError("");
    } catch {
      setError(zh ? "无法保存文件夹信任设置，请重试。" : "Could not save folder trust. Try again.");
    } finally { setTrustBusy(false); }
  }

  return <WorkbenchSurface className={styles.surface} theme={host.theme} aria-label={zh ? "Coding 工作台" : "Coding workspace"}>
    <ModelCatalogProvider host={host}>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {hub && <ArtifactReader.Provider value={readArtifact}><LocalArtifactActions.Provider value={nativeArtifact}><CodingAttachments.Provider value={attachmentPort}><CodingAttachmentDraftProvider locale={host.locale}>
      <CodingMcpServices.Provider value={mcpServices}><CodingMentionSources.Provider value={mentionSources}><McpInventoryContext.Provider value={host.config?.registeredMcpTools}><UiExtensionProvider activated={activated} locale={host.locale}>
        <SessionGitProvider host={host}><CodingTitles.Provider value={titleService}><CodingPermissionHostContext.Provider value={{ pluginService, workspace }}><UiShellHost theme={host.theme} hub={hub} readSession={readSession} hostActions={hostActions} sidebarHost={host.sidebar}
          projection={drafting ? null : undefined} onSelectSession={selectSession}
          onSend={pluginService && hub ? async (text, drafts = [], mentions = []) => {
            const handle = hub.getActive();
            if (!handle) throw new Error(zh ? "没有打开的会话，草稿仍在。" : "No active session. The draft is still here.");
            const spec = (handle.store.getSnapshot() as SessionProjection).actor?.harness_spec;
            const attachments = await uploadCodingAttachments(attachmentPort, handle.actorId, drafts, undefined, zh);
            const payload = encodeCodingInput(text, { attachments, mentions });
            if (spec?.type !== "template" || !/^duya-memory-[0-9a-f-]{36}$/u.test(spec.name)) {
              await handle.send(payload);
              return;
            }
            const message = JSON.stringify(payload);
            if (protectedSend.current?.actorId !== handle.actorId || protectedSend.current.message !== message) {
              protectedSend.current = { actorId: handle.actorId, message, key: "desktop-send:" + crypto.randomUUID() };
            }
            const attempt = protectedSend.current;
            try {
              const reply = await pluginService("protected-session-send", {
                actorId: attempt.actorId, key: attempt.key, payload,
              }) as { accepted?: boolean; address?: string };
              if (!reply?.accepted) throw new Error("Message not accepted.");
              if (protectedSend.current === attempt) protectedSend.current = undefined;
              if (reply.address) host.refreshLocalConnection?.(reply.address);
            } catch (error) {
              if (String(error).includes("DUYA_RECOVERY_BACKLOG")) {
                throw new Error(zh ? "这次未发送：旧会话有待处理的消息，为避免重复执行，没有自动重放。草稿仍在。"
                  : "Not sent: this session has older queued messages. Nothing was replayed; your draft is still here.");
              }
              throw new Error(zh ? "没能继续这个会话。草稿仍在，重试不会重复提交同一条消息。"
                : "Could not continue this session. The draft is still here; retrying uses the same message ID.");
            }
          } : undefined}
          newChat={drafting ? {
            pending: pendingCreate || loadingConfig || restoringWorkspace || Boolean(configFile && !sandboxConfig),
            submit: create,
            blocked: !!launchBlocker,
            notice: launchBlocker && <div role="status" className={styles.launchNotice}>
              <div>
                <strong>{zh ? "暂时无法开启带长期记忆的会话" : "A session with long-term memory can’t start yet"}</strong>
                <p>{launchBlocker.reason === "stdio-unclean"
                  ? (zh ? "上次本地 MCP 异常退出，Duya 无法确认它已经停止。请先排查残留进程，再用正常退出方式关闭相关 Duya 应用。不要删除锁文件。"
                    : "A local MCP process exited unexpectedly and Duya can’t verify that it stopped. Check for leftover processes and close the relevant Duya apps normally. Do not delete the lock files.")
                  : launchBlocker.servers.length
                    ? (zh ? `本地 MCP（${launchBlocker.servers.join("、")}）与 Dreaming 长期记忆目前不能在同一个 Duya Host 同时运行。请先停用这些未隔离的本地服务，再正常重启 Duya。`
                      : `Local MCP (${launchBlocker.servers.join(", ")}) and Dreaming memory can’t run in the same Duya Host yet. Disable these unsandboxed services, then restart Duya normally.`)
                    : (zh ? "仍有 Duya Host 在运行未隔离的本地 MCP。请正常退出并重开 Duya 后重试。"
                      : "A Duya Host is still running an unsandboxed local MCP. Quit Duya normally and reopen it.")}</p>
              </div>
              {launchBlocker.reason === "stdio-conflict" && launchBlocker.servers.length > 0 && pluginService
                ? <Button onClick={() => { void pluginService("open-local-mcp-config").catch(() => {
                  setError(zh ? "无法打开 MCP 配置文件。" : "Could not open the MCP configuration file.");
                  host.openPluginCenter?.("mcp");
                }); }}>{zh ? "打开 MCP 配置" : "Open MCP configuration"}</Button>
                : host.openPluginCenter && <Button onClick={() => host.openPluginCenter?.("mcp")}>
                  {zh ? "查看 MCP" : "View MCP"}</Button>}
            </div> || (trust?.state === "trusted" && toolFailure?.path === trust.path && <div role="alert" className={styles.launchNotice}>
              <div>{toolFailure.full ? (zh ? "CodeGraph 索引超过 512 MiB 限制。" : "CodeGraph index exceeds 512 MiB.")
                : (zh ? "CodeGraph 启动失败，请检查运行环境、bubblewrap 和项目大小。" : "CodeGraph failed to start. Check the runtime, bubblewrap and project size.")}</div>
              <Button onClick={() => void prepareTools(trust.path)}>{zh ? "重试" : "Retry"}</Button>
            </div>) || (trust?.state === "restricted" && <div role="status" className={styles.launchNotice}>
              <div>{zh ? "此文件夹下的本地项目工具未启用。" : "Local project tools are off for this folder."}</div>
              <Button onClick={() => setWorkspaceTrust({ path: trust.path, state: "ask" })}>
                {zh ? "信任此文件夹" : "Trust this folder"}</Button>
            </div>),
            initialDraft: launchDraft,
            mentionScope: JSON.stringify([workspace,selectedPreset?.id]),
            selectors: <NewChatContext zh={zh} workspace={workspace}
              recents={workspace ? [...new Set([workspace, ...recent])] : recent}
              chooseWorkspace={chooseDirectory ? chooseWorkspace : undefined} onWorkspace={path => {
                setWorkspace(path);
                rememberWorkspace(path, selectedPreset?.id);
              }}
              revokeTrust={trust?.state === "trusted" ? () => { void decideWorkspace(false); } : undefined}
              presets={environmentPresets} selectedPreset={selectedPreset} onPreset={selectEnvironment}
              chooseFolder={chooseDirectory} savePreset={environmentPort ? saveEnvironment : undefined} />,
          } : undefined}
          onChooseWorkspace={chooseDirectory ? chooseWorkspace : undefined}
          onCreateSession={host.canCreateLocalSessions ? openNew : undefined} /></CodingPermissionHostContext.Provider></CodingTitles.Provider></SessionGitProvider>
      </UiExtensionProvider></McpInventoryContext.Provider></CodingMentionSources.Provider></CodingMcpServices.Provider>
    </CodingAttachmentDraftProvider></CodingAttachments.Provider></LocalArtifactActions.Provider></ArtifactReader.Provider>}
    {drafting && trust?.state === "ask" && <Dialog title={zh ? "信任此文件夹？" : "Trust this folder?"}
      onClose={() => { if (!trustBusy) void decideWorkspace(false); }}>
      <div className={styles.isolationOptions}>
        <p>{zh ? "信任后，本地项目工具可以在隔离环境中读取这里的源码。不会获得其他文件夹、长期记忆或凭据的权限。"
          : "Trust lets local project tools read source code here in isolation. It does not grant access to other folders, memory, or credentials."}</p>
        <p>{trust.path}</p>
        <div className="duya-settings-actions">
          <Button disabled={trustBusy} onClick={() => void decideWorkspace(false)}>{zh ? "暂不信任" : "Continue without trust"}</Button>
          <Button disabled={trustBusy} onClick={() => void decideWorkspace(true)}>{zh ? "信任此文件夹" : "Trust this folder"}</Button>
        </div>
      </div>
    </Dialog>}
    {isolationOpen && <Dialog title={zh ? "新会话隔离" : "New session isolation"} onClose={() => setIsolationOpen(false)}>
      <div className={styles.isolationOptions}>
        <label>{zh ? "隔离模式" : "Isolation profile"} <select value={profile} onChange={event => setProfile(event.target.value as SecurityProfile)}>
          <option value="workspace">workspace</option>
          <option value="read_only">read_only</option>
          <option value="strict">strict</option>
          <option value="host">host</option>
        </select></label>
        {profile === "host" && <p>{zh ? "命令以当前系统用户权限运行，工具审批仍按会话策略生效。" : "Commands run with your OS user permissions. Tool approvals follow the session policy."}</p>}
        <label>{zh ? "隔离策略 JSON（根目录使用绝对路径）" : "Isolation JSON (use absolute roots)"} <input
          type="file"
          accept=".json,application/json"
          disabled={loadingConfig}
          onChange={async event => {
            const file = event.currentTarget.files?.[0];
            setConfigFile(file?.name ?? "");
            setSandboxConfig(null);
            if (!file) return;
            setError("");
            setLoadingConfig(true);
            try {
              const parsed = host.sessions.parseSandboxConfig(JSON.parse(await file.text()), (root) => {
                if (!root.startsWith("/")) throw new Error(zh ? "隔离配置需要绝对路径。" : "Use absolute paths in an isolation configuration.");
                return root;
              });
              setSandboxConfig(parsed);
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : String(cause));
            } finally {
              setLoadingConfig(false);
            }
          }}
        /></label>
      </div>
    </Dialog>}
    </ModelCatalogProvider>
  </WorkbenchSurface>;
}

export const codingUi: AgentUiPlugin = { id: manifest.id, name: manifest.name, shellMode: "compact", workbench: { points: codingWorkbenchPoints, themeTokens: true }, View: CodingView, SettingsView: CodingSettings };

export default codingUi;
