import "@duya/ui/workbench.css";
import styles from "./coding-view.module.css";
import { Button } from "@duya/ui/primitives";
import { EmptyState, WorkbenchSurface } from "@duya/ui/workspace";
import React, { useCallback, useEffect, useState } from "react";
import { createBuiltinUiExtensions, type AgentUiHost, type AgentUiPlugin } from "@duya/ui/extensions";
import { UiWorkbenchLoader } from "@duya/ui/runtime";
import { UiSessionHub, type DuyaSessionClient } from "@duya/client";
import type { ClientActivationPayload } from "@duya/plugin";
import { createCodingUiExtension } from "./coding-extension";
import { CODING_PROTOCOL_ID } from "../protocol.js";
export { createCodingUiExtension } from "./coding-extension";

const options = {
  includeBuiltins: false,
  extraExtensions: [...createBuiltinUiExtensions(), createCodingUiExtension()],
};
const activation: ClientActivationPayload = { plan: { target: "desktop" }, resolvedThemes: [], sandboxPlugins: [], diagnostics: [] };
const loadPayload = async () => activation;

function CodingView({ host }: { host: AgentUiHost<DuyaSessionClient> }) {
  const [hub, setHub] = useState<UiSessionHub>();
  const [workspace, setWorkspace] = useState("");
  const [empty, setEmpty] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const zh = host.locale.toLowerCase().startsWith("zh");
  useEffect(() => {
    let active = true;
    setHub(undefined); setEmpty(false); setError("");
    const next = new UiSessionHub({
      client: host.client,
      includeSession: s => s.protocol === CODING_PROTOCOL_ID && (!workspace || s.workspace === workspace),
    });
    void next.refreshSummaries().then(async sessions => {
      if (!active) return;
      if (sessions[0]) await next.openOrFocus(sessions[0].actorId);
      if (!active) { await next.dispose(); return; }
      setEmpty(sessions.length === 0);
      if (sessions.length) setHub(next);
    }).catch(() => {
      if (active) setError(zh ? "无法读取 Coding 会话。" : "Could not read Coding sessions.");
    });
    return () => { active = false; void next.dispose().catch(() => {}); };
  }, [host.client, workspace, attempt, zh]);

  const choose = useCallback(async () => {
    const result = await host.chooseDirectory();
    if (result) setWorkspace(result);
  }, [host.chooseDirectory]);

  return <WorkbenchSurface theme={host.theme} aria-label={zh ? "Coding 工作台" : "Coding workspace"}>
    <header className={styles.toolbar}>
      <Button onClick={() => void choose().catch(() => host.notify(zh ? "无法打开目录选择器" : "Directory picker unavailable"))}>{zh ? "选工作区" : "Choose workspace"}</Button>
      {workspace && <><output>{workspace}</output> <Button onClick={() => setWorkspace("")}>{zh ? "全部会话" : "All sessions"}</Button></>}
      <Button onClick={() => setAttempt(n => n + 1)}>{zh ? "刷新" : "Refresh"}</Button>
    </header>
    {error && <p role="alert">{error}</p>}
    {empty && <EmptyState>{zh ? "当前没有 Coding 会话。可先在 Duya CLI 启动一个，再点刷新。" : "No Coding sessions. Start one in the Duya CLI, then refresh."}</EmptyState>}
    {hub && <UiWorkbenchLoader loadPayload={loadPayload} activateOptions={options} locale={host.locale} hub={hub} />}
  </WorkbenchSurface>;
}

export const codingUi: AgentUiPlugin<DuyaSessionClient> = { id: "builtin:duya-coding", name: "Coding", View: CodingView };
