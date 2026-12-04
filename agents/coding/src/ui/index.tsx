import "./workbench/workbench.css";
import styles from "./coding-view.module.css";
import { Button } from "@duya/ui/primitives";
import { EmptyState, WorkbenchSurface } from "@duya/ui/workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HostContext, AgentUiPlugin } from "@duya/ui";
import { createBuiltinUiExtensions, type UiFileEntry } from "./views";
import { activateUi, UiExtensionProvider, UiShellHost } from "./workbench/runtime";
import type { SessionHubPort } from "@duya/plugin/session";
import { codingPresentation, type SessionProjection } from "../presentation/projection.js";
import type { PolicyOverrides, SecurityProfile } from "@duya/protocol";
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
  }), [client]);
  const chooseDirectory = host.bridge.chooseDirectory;
  const [hub, setHub] = useState<SessionHubPort<SessionProjection>>();
  const [workspace, setWorkspace] = useState("");
  const [empty, setEmpty] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const requestedActor = useRef<string | undefined>(undefined);
  const creating = useRef(false);
  const isolationMenu = useRef<HTMLDetailsElement>(null);
  const [pendingCreate, setPendingCreate] = useState(false);
  const [profile, setProfile] = useState<SecurityProfile>("workspace");
  const [sandboxConfig, setSandboxConfig] = useState<Partial<PolicyOverrides> | null>(null);
  const [configFile, setConfigFile] = useState("");
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [error, setError] = useState("");
  const zh = host.locale.toLowerCase().startsWith("zh");
  useEffect(() => {
    let active = true;
    setHub(undefined); setEmpty(false); setError("");
    const next = host.sessions.createHub(codingPresentation, {
      includeSession: s => s.protocol === CODING_PROTOCOL_ID && (!workspace || s.workspace === workspace),
    });
    void next.refreshSummaries().then(async sessions => {
      if (!active) return;
      const target = sessions.find(session => session.actorId === requestedActor.current) ?? sessions[0];
      if (target) await next.openOrFocus(target.actorId);
      requestedActor.current = undefined;
      if (!active) { await next.dispose(); return; }
      setEmpty(sessions.length === 0);
      if (sessions.length) setHub(next);
    }).catch(() => {
      if (active) setError(zh ? "无法读取 Coding 会话。" : "Could not read Coding sessions.");
    });
    return () => { active = false; void next.dispose().catch(() => {}); };
  }, [host.sessions, workspace, attempt, zh]);

  const choose = useCallback(async () => {
    const result = await chooseDirectory?.();
    if (result) setWorkspace(result);
  }, [chooseDirectory]);

  const create = async () => {
    if (!host.canCreateLocalSessions || creating.current) return;
    creating.current = true;
    if (isolationMenu.current) isolationMenu.current.open = false;
    setPendingCreate(true);
    try {
      const directory = workspace || await chooseDirectory?.();
      if (!directory) return;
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
      const created = await client.createSession({
        harnessSpec: { type: "template", name: manifest.agent.harnessName || manifest.agent.name },
        protocol: CODING_PROTOCOL_ID,
        traits: manifest.agent.protocol.traits,
        mounts: [{ virtual_path: "/workspace", host_path: directory, mode: "read_write" }],
        environment,
        grants: buildCodingGrants("ask"),
      });
      requestedActor.current = created.actor_id;
      setWorkspace(directory);
      setAttempt(value => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : (zh ? "无法创建 Coding 会话。" : "Could not create a Coding session."));
    } finally {
      creating.current = false;
      setPendingCreate(false);
    }
  };

  return <WorkbenchSurface className={styles.surface} theme={host.theme} aria-label={zh ? "Coding 工作台" : "Coding workspace"}>
    <header className={styles.toolbar}>
      {host.canCreateLocalSessions && <details ref={isolationMenu}>
        <summary>{zh ? "新会话隔离" : "New session isolation"}</summary>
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
      </details>}
      {host.canCreateLocalSessions && <Button disabled={pendingCreate || loadingConfig || Boolean(configFile && !sandboxConfig)} onClick={() => void create()}>
        {pendingCreate ? (zh ? "创建中…" : "Creating…") : (zh ? "新建会话" : "New session")}
      </Button>}
      {chooseDirectory && <Button onClick={() => void choose().catch(() => host.notify(zh ? "无法打开目录选择器" : "Directory picker unavailable"))}>{zh ? "选工作区" : "Choose workspace"}</Button>}
      {workspace && <><output title={workspace}>{workspace.split(/[\\/]/).filter(Boolean).at(-1) || workspace}</output> <Button onClick={() => setWorkspace("")}>{zh ? "全部会话" : "All sessions"}</Button></>}
      <Button onClick={() => setAttempt(n => n + 1)}>{zh ? "刷新" : "Refresh"}</Button>
    </header>
    {error && <p role="alert">{error}</p>}
    {empty && <EmptyState>{host.canCreateLocalSessions ? (zh ? "当前没有会话。选一个工作区来新建会话。" : "No sessions yet. Choose a workspace to start one.") : zh ? "当前没有 Coding 会话。可先在 Duya CLI 启动一个，再点刷新。" : "No Coding sessions. Start one in the Duya CLI, then refresh."}</EmptyState>}
    {hub && <UiExtensionProvider activated={activated} locale={host.locale}>
      <UiShellHost theme={host.theme} hub={hub} />
    </UiExtensionProvider>}
  </WorkbenchSurface>;
}

export const codingUi: AgentUiPlugin = { id: manifest.id, name: manifest.name, View: CodingView };
