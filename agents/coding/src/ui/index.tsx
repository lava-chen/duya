import "@duya/client/host/workbench.css";
import styles from "./coding-view.module.css";
import { Button } from "@duya/ui/primitives";
import { EmptyState, WorkbenchSurface } from "@duya/ui/workspace";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createBuiltinUiExtensions, type HostContext, type AgentUiPlugin, type UiFileEntry } from "@duya/client/host";
import { UiWorkbenchLoader } from "@duya/client/host";
import { createLocalWorkspaceBinding, UiSessionHub, DuyaSessionClient } from "@duya/client";
import type { ClientActivationPayload } from "@duya/plugin";
import { createCodingUiExtension } from "./coding-extension";
import { buildCodingGrants } from "../permissions.js";
import manifest from "../../agent.json" with { type: "json" };
import { CODING_PROTOCOL_ID } from "../protocol.js";
export { createCodingUiExtension } from "./coding-extension";

const activation: ClientActivationPayload = { plan: { target: "desktop" }, resolvedThemes: [], sandboxPlugins: [], diagnostics: [] };
const loadPayload = async () => activation;

function CodingView({ host }: { host: HostContext }) {
  const client = useMemo(() => new DuyaSessionClient(host.kernel), [host.kernel]);
  const options = useMemo(() => ({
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
  const [hub, setHub] = useState<UiSessionHub>();
  const [workspace, setWorkspace] = useState("");
  const [empty, setEmpty] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const requestedActor = useRef<string | undefined>(undefined);
  const creating = useRef(false);
  const [pendingCreate, setPendingCreate] = useState(false);
  const [error, setError] = useState("");
  const zh = host.locale.toLowerCase().startsWith("zh");
  useEffect(() => {
    let active = true;
    setHub(undefined); setEmpty(false); setError("");
    const next = new UiSessionHub({
      client: client,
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
  }, [client, workspace, attempt, zh]);

  const choose = useCallback(async () => {
    const result = await chooseDirectory?.();
    if (result) setWorkspace(result);
  }, [chooseDirectory]);

  const create = async () => {
    if (!host.canCreateLocalSessions || creating.current) return;
    creating.current = true;
    setPendingCreate(true);
    try {
      const directory = workspace || await chooseDirectory?.();
      if (!directory) return;
      const created = await client.createSession({
        harnessSpec: { type: "template", name: manifest.harnessName || manifest.name },
        protocol: CODING_PROTOCOL_ID,
        traits: manifest.protocol.traits,
        mounts: [{ virtual_path: "/workspace", host_path: directory, mode: "read_write" }],
        environment: createLocalWorkspaceBinding(directory, "workspace"),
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

  return <WorkbenchSurface theme={host.theme} aria-label={zh ? "Coding 工作台" : "Coding workspace"}>
    <header className={styles.toolbar}>
      {host.canCreateLocalSessions && <Button disabled={pendingCreate} onClick={() => void create()}>
        {pendingCreate ? (zh ? "创建中…" : "Creating…") : (zh ? "新建会话" : "New session")}
      </Button>}
      {chooseDirectory && <Button onClick={() => void choose().catch(() => host.notify(zh ? "无法打开目录选择器" : "Directory picker unavailable"))}>{zh ? "选工作区" : "Choose workspace"}</Button>}
      {workspace && <><output>{workspace}</output> <Button onClick={() => setWorkspace("")}>{zh ? "全部会话" : "All sessions"}</Button></>}
      <Button onClick={() => setAttempt(n => n + 1)}>{zh ? "刷新" : "Refresh"}</Button>
    </header>
    {error && <p role="alert">{error}</p>}
    {empty && <EmptyState>{host.canCreateLocalSessions ? (zh ? "当前没有会话。选一个工作区来新建会话。" : "No sessions yet. Choose a workspace to start one.") : zh ? "当前没有 Coding 会话。可先在 Duya CLI 启动一个，再点刷新。" : "No Coding sessions. Start one in the Duya CLI, then refresh."}</EmptyState>}
    {hub && <UiWorkbenchLoader loadPayload={loadPayload} activateOptions={options} locale={host.locale} hub={hub} />}
  </WorkbenchSurface>;
}

export const codingUi: AgentUiPlugin = { id: "builtin:duya-coding", name: "Coding", View: CodingView };
