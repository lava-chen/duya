import "./workbench/workbench.css";
import styles from "./coding-view.module.css";
import { Dialog } from "@duya/ui/primitives";
import { WorkbenchSurface } from "@duya/ui/workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HostContext, AgentUiPlugin } from "@duya/ui";
import { createBuiltinUiExtensions, type UiFileEntry } from "./views";
import { activateUi, ModelCatalogProvider, UiExtensionProvider, UiShellHost } from "./workbench/runtime";
import type { SessionHubPort } from "@duya/plugin/session";
import { encodeCodingInput } from "../presentation/index.js";
import { NewChatContext } from "./new-chat-context";
import { codingPresentation, type SessionProjection } from "../presentation/projection.js";
import type { PolicyOverrides, SecurityProfile } from "@duya/protocol";
import type { UiHostAction } from "./extensions/types";
import { createCodingUiExtension } from "./coding-extension";
import { buildCodingGrants } from "../permissions.js";
import manifest from "../../duya-plugin.json" with { type: "json" };
import { CODING_PROTOCOL_ID } from "../protocol.js";
export { createCodingUiExtension } from "./coding-extension";

function CodingView({ host }: { host: HostContext }) {
  const client = useMemo(() => host.sessions.withPresentation(codingPresentation), [host.sessions]);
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
    }), createCodingUiExtension()],
  }), [client, host.sessions, host.locale]);
  const chooseDirectory = host.bridge.chooseDirectory;
  const [hub, setHub] = useState<SessionHubPort<SessionProjection>>();
  const [workspace, setWorkspace] = useState("");
  const [newChatOpen, setNewChatOpen] = useState(false);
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
      const target = sessions.find(session => session.actorId === host.sidebar?.initialSessionId) ?? sessions[0];
      if (target) await next.openOrFocus(target.actorId);
      if (!active) { await next.dispose(); return; }
      setHub(next);
    }).catch(() => {
      if (active) setError(zh ? "无法读取 Coding 会话。" : "Could not read Coding sessions.");
    });
    return () => { active = false; void next.dispose().catch(() => {}); };
  }, [host.sessions, attempt, zh]);

  const choose = useCallback(async () => {
    const result = await chooseDirectory?.();
    if (result) setWorkspace(result);
  }, [chooseDirectory]);

  const create = useCallback(async (prompt: string): Promise<boolean> => {
    if (!host.canCreateLocalSessions || !hub || creating.current || loadingConfig || (configFile && !sandboxConfig)) return false;
    creating.current = true;
    setPendingCreate(true);
    setNewChatOpen(true);
    setError("");
    try {
      const directory = workspace || await chooseDirectory?.();
      if (!directory) return false;
      setWorkspace(directory);
      const environment = host.sessions.workspaceBinding(directory, profile);
      if (sandboxConfig) {
        if (!await host.sessions.hasCapability("network-policy-v1")) {
          throw new Error(zh ? "请重启 Kernel 以使用自定义隔离策略。" : "Restart the Kernel to use custom isolation settings.");
        }
        environment.overrides = {
          ...environment.overrides,
          ...sandboxConfig,
          deny_read: [...environment.overrides.deny_read, ...(sandboxConfig.deny_read ?? [])],
        };
      }
      // Retry the same submit without spawning a duplicate on a lost response.
      const signature = JSON.stringify([environment, prompt]);
      if (launch.current?.signature !== signature) {
        launch.current = { signature, id: crypto.randomUUID() };
      }
      const requestId = launch.current.id;
      const created = await client.createSession({
        harnessSpec: { type: "template", name: manifest.agent.harnessName || manifest.agent.name },
        protocol: CODING_PROTOCOL_ID,
        traits: manifest.agent.protocol.traits,
        mounts: [{ virtual_path: "/workspace", host_path: directory, mode: "read_write" }],
        environment,
        grants: buildCodingGrants("ask"),
        idempotencyKey: `new-chat:${requestId}`,
      });
      await hub.refreshSummaries();
      const handle = await hub.openOrFocus(created.actor_id);
      await handle.send(encodeCodingInput(prompt), `new-chat-send:${requestId}`);
      launch.current = undefined;
      setNewChatOpen(false);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (zh ? "无法创建 Coding 会话。" : "Could not create a Coding session."));
      return false;
    } finally {
      creating.current = false;
      setPendingCreate(false);
    }
  }, [host, hub, client, workspace, profile, sandboxConfig, loadingConfig, configFile, chooseDirectory, zh]);

  const openNew = useCallback(() => {
    if (!creating.current) { setError(""); setNewChatOpen(true); }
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
    setNewChatOpen(false);
    setError("");
  };

  return <WorkbenchSurface className={styles.surface} theme={host.theme} aria-label={zh ? "Coding 工作台" : "Coding workspace"}>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {hub && <ModelCatalogProvider host={host}>
      <UiExtensionProvider activated={activated} locale={host.locale}>
        <UiShellHost theme={host.theme} hub={hub} hostActions={hostActions} sidebarHost={host.sidebar}
          projection={drafting ? null : undefined} onSelectSession={selectSession}
          newChat={drafting ? {
            pending: pendingCreate || loadingConfig || Boolean(configFile && !sandboxConfig),
            submit: create,
            selectors: <NewChatContext zh={zh} workspace={workspace}
              recents={workspace ? [...new Set([workspace, ...recent])] : recent}
              chooseWorkspace={chooseDirectory ? chooseWorkspace : undefined} onWorkspace={setWorkspace} />,
          } : undefined}
          onChooseWorkspace={chooseDirectory ? chooseWorkspace : undefined}
          onCreateSession={host.canCreateLocalSessions ? openNew : undefined} />
      </UiExtensionProvider>
    </ModelCatalogProvider>}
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

export const codingUi: AgentUiPlugin = { id: manifest.id, name: manifest.name, shellMode: "compact", View: CodingView };
