import { CodingSettings } from "./coding-settings";
import {CodingMcpServices,CodingMentionSources, codingWorkspaceSources} from "./workbench/mention-sources";
import type { MentionBinding } from "@duya/plugin/session";
import { McpInventoryContext } from "./workbench/context-usage";
import "./workbench/workbench.css";
import type { NewSessionModel } from "./workbench/runtime/models";
import { CodingAttachmentDraftProvider, CodingAttachments, prepareCodingAttachments, uploadCodingAttachments, type CodingAttachmentDraft } from "./coding-attachments";
import styles from "./coding-view.module.css";
import { Dialog } from "@duya/ui/primitives";
import { WorkbenchSurface } from "@duya/ui/workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HostContext, AgentUiPlugin, HostLocalEnvironmentInput, HostLocalEnvironmentPreset } from "@duya/ui";
import { createBuiltinUiExtensions, type UiFileEntry } from "./views";
import { activateUi, ModelCatalogProvider, UiExtensionProvider, UiShellHost } from "./workbench/runtime";
import type { SessionHubPort } from "@duya/plugin/session";
import { encodeCodingInput, selectSessionModelProfile, setSessionReasoningEffort, type CodingPlanInput } from "../presentation/index.js";
import { NewChatContext } from "./new-chat-context";
import { codingPresentation, type SessionProjection } from "../presentation/projection.js";
import type { PolicyOverrides, SecurityProfile } from "@duya-ai/protocol";
import type { UiHostAction } from "./extensions/types";
import { codingWorkbenchPoints, workbenchViewExtension } from "./workbench/installed-views";
import { createCodingUiExtension } from "./coding-extension";
import { buildCodingGrants } from "../permissions.js";
import manifest from "../../duya-plugin.json" with { type: "json" };
import { CODING_PROTOCOL_ID } from "../protocol.js";
export { createCodingUiExtension } from "./coding-extension";

function CodingView({ host }: { host: HostContext }) {
  const client = useMemo(() => host.sessions.withPresentation(codingPresentation), [host.sessions]);
  const mentionSources = useCallback((actorId:string|null)=>actorId?codingWorkspaceSources(client,actorId):[],[client]);
  const mcpServices=useMemo(()=>({list:host.config?.listMcpServices,
    manage:host.openPluginCenter?()=>host.openPluginCenter?.("mcp"):undefined,
  }),[host.config?.listMcpServices,host.openPluginCenter]);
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
  const [hub, setHub] = useState<SessionHubPort<SessionProjection>>();
  const [workspace, setWorkspace] = useState("");
  const environmentPort = host.config?.localEnvironments;
  const [environmentPresets, setEnvironmentPresets] = useState<readonly HostLocalEnvironmentPreset[]>([]);
  const [presetId, setPresetId] = useState<string>();
  const selectedPreset = environmentPresets.find(preset => preset.id === presetId);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [launchDraft, setLaunchDraft] = useState<{ id: string; text: string }>();
  useEffect(() => {
    const seed = host.newConversationDraft;
    if (!seed || !host.canCreateLocalSessions) return;
    setLaunchDraft({ id: seed.id, text: seed.text });
    setNewChatOpen(true);
    seed.acknowledge();
  }, [host.newConversationDraft, host.canCreateLocalSessions]);
  const launch = useRef<{ signature: string; id: string } | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const creating = useRef(false);
  const [pendingCreate, setPendingCreate] = useState(false);
  const [profile, setProfile] = useState<SecurityProfile>("workspace");
  const [sandboxConfig, setSandboxConfig] = useState<Partial<PolicyOverrides> | null>(null);
  const [configFile, setConfigFile] = useState("");
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [error, setError] = useState("");
  const [isolationOpen, setIsolationOpen] = useState(false);
  const zh = host.locale.toLowerCase().startsWith("zh");

  useEffect(() => {
    let active = true;
    setHub(undefined); setError("");
    const next = host.sessions.createHub(codingPresentation, {
      includeSession: s => s.protocol === CODING_PROTOCOL_ID,
    });
    void next.refreshSummaries().then(async sessions => {
      if (!active) return;
      const target = sessions.find(session => session.actorId === host.sidebar?.initialSessionId)
        ?? sessions.find(session => !session.parentActorId) ?? sessions[0];
      if (target) await next.openOrFocus(target.actorId);
      if (!active) { await next.dispose(); return; }
      setHub(next);
    }).catch(() => {
      if (active) setError(zh ? "无法读取 Coding 会话。" : "Could not read Coding sessions.");
    });
    return () => { active = false; void next.dispose().catch(() => {}); };
  }, [host.sessions, attempt, zh]);

  useEffect(() => {
    let current = true;
    setEnvironmentPresets([]);
    setPresetId(undefined);
    if (environmentPort) void environmentPort.list().then(presets => {
      if (current) setEnvironmentPresets(presets);
    }, () => {
      // Older Kernels do not expose the preset port. Local sessions still work.
    });
    return () => { current = false; };
  }, [environmentPort]);

  const selectEnvironment = (preset?: HostLocalEnvironmentPreset) => {
    setPresetId(preset?.id);
    if (preset) setWorkspace(preset.cwd);
  };
  const saveEnvironment = async (input: HostLocalEnvironmentInput) => {
    if (!environmentPort) return;
    const saved = await environmentPort.save(input);
    setEnvironmentPresets(current => [...current.filter(item => item.id !== saved.id), saved]);
    selectEnvironment(saved);
  };

  const choose = useCallback(async () => {
    const result = await chooseDirectory?.();
    if (result) { setPresetId(undefined); setWorkspace(result); }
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
    if (!host.canCreateLocalSessions || !hub || creating.current || loadingConfig || (configFile && !sandboxConfig)) return false;
    creating.current = true;
    setPendingCreate(true);
    setNewChatOpen(true);
    setError("");
    try {
      const directory = selectedPreset
        ? selectedPreset.roots.some(root => root.path === workspace) ? workspace : selectedPreset.cwd
        : workspace || await chooseDirectory?.();
      if (!directory) return false;
      setWorkspace(directory);
      const environment = host.sessions.workspaceBinding(directory, profile);
      if (selectedPreset) {
        environment.workspace.roots = [...selectedPreset.roots.filter(root => root.path === directory),
          ...selectedPreset.roots.filter(root => root.path !== directory)];
        environment.overrides.env_vars = { ...selectedPreset.envVars };
      }
      if (sandboxConfig) {
        if (!await host.sessions.hasCapability("network-policy-v1")) {
          throw new Error(zh ? "请重启 Kernel 以使用自定义隔离策略。" : "Restart the Kernel to use custom isolation settings.");
        }
        environment.overrides = {
          ...environment.overrides,
          ...sandboxConfig,
          deny_read: [...environment.overrides.deny_read, ...(sandboxConfig.deny_read ?? [])],
          env_vars: { ...environment.overrides.env_vars, ...sandboxConfig.env_vars },
        };
      }
      // Retry the same submit without spawning a duplicate on a lost response.
      const signature = JSON.stringify([environment, prompt, drafts.map(draft => draft.key), mentions, model, plan]);
      if (launch.current?.signature !== signature) {
        launch.current = { signature, id: crypto.randomUUID() };
      }
      const requestId = launch.current.id;
      const prepared = await prepareCodingAttachments(drafts, zh);
      const created = await client.createSession({
        harnessSpec: { type: "template", name: manifest.agent.harnessName || manifest.agent.name },
        protocol: CODING_PROTOCOL_ID,
        traits: manifest.agent.protocol.traits,
        mounts: [{ virtual_path: "/workspace", host_path: directory, mode: environment.workspace.roots[0]?.mode ?? "read_write" }],
        environment,
        grants: buildCodingGrants("ask"),
        idempotencyKey: `new-chat:${requestId}`,
      });
      await hub.refreshSummaries();
      const handle = await hub.openOrFocus(created.actor_id);
      if (model) {
        await selectSessionModelProfile(handle, model.profileId);
        if (model.effort !== "default") await setSessionReasoningEffort(handle, model.effort);
      }
      const attachments = await uploadCodingAttachments(attachmentPort, created.actor_id, drafts, prepared, zh);
      await handle.send(encodeCodingInput(prompt, { attachments, mentions, plan }), `new-chat-send:${requestId}`);
      launch.current = undefined;
      setLaunchDraft(undefined);
      setNewChatOpen(false);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (zh ? "无法创建 Coding 会话。" : "Could not create a Coding session."));
      return false;
    } finally {
      creating.current = false;
      setPendingCreate(false);
    }
  }, [host, hub, client, workspace, selectedPreset, profile, sandboxConfig, loadingConfig, configFile, chooseDirectory, zh, attachmentPort]);

  const openNew = useCallback(() => {
    if (!creating.current) { setError(""); setLaunchDraft(undefined); setNewChatOpen(true); }
  }, []);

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

  const drafting = Boolean(host.canCreateLocalSessions && hub && (newChatOpen || !hub.getActive()));
  const recent = [...new Set((hub?.getSnapshot().summaries ?? []).map(session => session.workspace)
    .filter((path): path is string => Boolean(path?.startsWith("/"))))].slice(0, 12);
  const selectSession = async (actorId: string) => {
    if (!hub || creating.current) return;
    await hub.openOrFocus(actorId);
    setLaunchDraft(undefined);
    setNewChatOpen(false);
    setError("");
  };

  return <WorkbenchSurface className={styles.surface} theme={host.theme} aria-label={zh ? "Coding 工作台" : "Coding workspace"}>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {hub && <CodingAttachments.Provider value={attachmentPort}><CodingAttachmentDraftProvider locale={host.locale}><ModelCatalogProvider host={host}>
      <CodingMcpServices.Provider value={mcpServices}><CodingMentionSources.Provider value={mentionSources}><McpInventoryContext.Provider value={host.config?.registeredMcpTools}><UiExtensionProvider activated={activated} locale={host.locale}>
        <UiShellHost theme={host.theme} hub={hub} readSession={readSession} hostActions={hostActions} sidebarHost={host.sidebar}
          projection={drafting ? null : undefined} onSelectSession={selectSession}
          newChat={drafting ? {
            pending: pendingCreate || loadingConfig || Boolean(configFile && !sandboxConfig),
            submit: create,
            initialDraft: launchDraft,
            mentionScope: JSON.stringify([workspace,selectedPreset?.id]),
            selectors: <NewChatContext zh={zh} workspace={workspace}
              recents={workspace ? [...new Set([workspace, ...recent])] : recent}
              chooseWorkspace={chooseDirectory ? chooseWorkspace : undefined} onWorkspace={setWorkspace}
              presets={environmentPresets} selectedPreset={selectedPreset} onPreset={selectEnvironment}
              chooseFolder={chooseDirectory} savePreset={environmentPort ? saveEnvironment : undefined} />,
          } : undefined}
          onChooseWorkspace={chooseDirectory ? chooseWorkspace : undefined}
          onCreateSession={host.canCreateLocalSessions ? openNew : undefined} />
      </UiExtensionProvider></McpInventoryContext.Provider></CodingMentionSources.Provider></CodingMcpServices.Provider>
    </ModelCatalogProvider></CodingAttachmentDraftProvider></CodingAttachments.Provider>}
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
  </WorkbenchSurface>;
}

export const codingUi: AgentUiPlugin = { id: manifest.id, name: manifest.name, shellMode: "compact", workbench: { points: codingWorkbenchPoints, themeTokens: true }, View: CodingView, SettingsView: CodingSettings };

export default codingUi;
