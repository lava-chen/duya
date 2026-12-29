import React, { useEffect, useRef, useState } from "react";
import { Button, Dialog, Icon, IconButton, Input, Menu, MenuItem } from "@duya/ui/primitives";
import { PluginHubItem } from "@duya/ui/shell";
import { SettingsGroup, SettingsRow } from "@duya/ui/settings";
import type { RemoteMcpAccount, RemoteMcpPort, RemoteMcpTool } from "./mcp-connection-port";
import { McpToolList } from "./mcp-tool-list";
import { officialMarketplaceIcon } from "./marketplace-icons";

export function RemoteMcpSettings({ port, zh, revision, onChanged, onlyPreset, displayName, installRequiresRegistry, installing, onInstall, onCancelInstall }: {
  port: RemoteMcpPort; zh: boolean; revision: number; onChanged(): void; onlyPreset: string;
  displayName?: string;
  installRequiresRegistry?: boolean;
  installing?: boolean; onInstall?(): void; onCancelInstall?(): void;
}) {
  const t = (en: string, cn: string) => zh ? cn : en;
  const [inventory, setInventory] = useState<Awaited<ReturnType<RemoteMcpPort["list"]>>>();
  const [panel, setPanel] = useState<"tools" | "accounts" | "permissions">();
  const installStarted = useRef(false);
  const operation = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [detail, setDetail] = useState<RemoteMcpAccount>();
  const [preset, setPreset] = useState<string>();
  const [label, setLabel] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [listError, setListError] = useState(false);
  const [refreshState, setRefreshState] = useState<"busy" | "failed">();
  const refreshTools = async () => {
    if (refreshState === "busy") return;
    setRefreshState("busy");
    try {
      const result = await port.list(onlyPreset);
      if (alive.current) { setInventory(result); setRefreshState(undefined); }
    } catch {
      if (alive.current) setRefreshState("failed");
    }
  };
  useEffect(() => {
    let live = true;
    void port.list().then(result => { if (live) { setInventory(result); setListError(false); } }, () => {
      if (live) setListError(true);
    });
    return () => { live = false; };
  }, [port, revision]);
  const open = (id: string) => {
    setDetail(undefined); setLabel(""); setToken(""); setError(""); setPreset(id);
  };
  const close = () => {
    if (busy) return;
    setDetail(undefined); setPreset(undefined); setToken(""); setError(""); onCancelInstall?.();
  };
  const onAction = async (work: () => Promise<void>, after?: () => void) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true); setError("");
    try {
      await work();
      if (!alive.current) return;
      setDetail(undefined); setPreset(undefined); setToken("");
      onChanged();
      after?.();
    } catch (failure) {
      setToken("");
      const message = failure instanceof Error ? failure.message : "";
      // Only show reviewed messages, never raw IPC diagnostics or credentials.
      setError(message.includes("Unlock the system keyring")
        ? t("Duya couldn’t access the system keyring. Unlock it and try again.", "Duya 无法访问系统密钥环。请解锁后重试。")
        : message.includes("Could not open the sign-in page")
          ? t("Duya couldn’t open your default browser. Check your default browser and try again.", "Duya 无法打开默认浏览器。请检查默认浏览器设置后重试。")
          : message.includes("Another Duya process owns")
            ? t("Another Duya process owns these connections.", "另一个 Duya 进程正在管理这些连接。")
            : message.includes("EADDRINUSE")
            ? t("Another sign-in is using the local callback port. Close that Duya window and retry.", "另一个登录流程占用了本地回调端口。关闭对应的 Duya 窗口后重试。")
            : message.includes("Connector writes were not enabled")
              ? t("Write access was not enabled.", "未启用写入权限。")
              : t("Couldn’t complete this connection. Try again, or install without connecting.", "连接未完成。可以重试，或先安装后连接。"));
    } finally { operation.current = false; setBusy(false); }
  };
  const status = (account: RemoteMcpAccount) => account.state === "connected" ? t("Connected", "已连接")
    : account.state === "needs-sign-in" ? t("Sign-in required", "需要重新授权") : t("Unavailable", "暂不可用");
  const name = (id: string) => id === onlyPreset && displayName ? displayName : inventory?.presets.find(row => row.id === id)?.name ?? id;
  const browserLogin = inventory?.presets.find(row => row.id === preset)?.browserLogin;
  const addLabel = (id: string) => t(`Connect ${name(id)}`, `连接 ${name(id)}`);
  const presets = inventory?.presets.filter(row => row.id === onlyPreset) ?? [];
  const accounts = inventory?.accounts.filter(row => row.preset === onlyPreset) ?? [];
  const connected = accounts.filter(row => row.state === "connected");
  const signInRequired = accounts.some(row => row.state === "needs-sign-in");
  const availableTools = [...new Map(connected.flatMap(row => row.tools ?? [])
    .map(tool => [tool.name, tool] as const)).values()].sort((a, b) => a.name.localeCompare(b.name));
  const hasWrites = connected.some(account => account.writeMode === "read-write");
  const previewTools: RemoteMcpTool[] = connected.length ? [] : (presets[0]?.readOnlyToolNames ?? []).map(name => ({ name }));
  const displayedTools = connected.length ? availableTools : previewTools;
  const defaultLabel = (id: string) => {
    const used = new Set(accounts.filter(row => row.preset === id).map(row => row.label));
    let i = 1;
    while (used.has(i === 1 ? name(id) : `${name(id)} ${i}`)) i++;
    return i === 1 ? name(id) : `${name(id)} ${i}`;
  };
  useEffect(() => {
    if (!installing) { installStarted.current = false; return; }
    if (installStarted.current || (!inventory && !listError)) return;
    installStarted.current = true;
    if (connected.length > 0) { onInstall?.(); return; }
    const provider = presets.find(row => row.id === onlyPreset);
    if (!provider) { installStarted.current = false; if (!installRequiresRegistry) onInstall?.(); return; }
    open(onlyPreset);
    if (provider.browserLogin) {
      const previous = installRequiresRegistry
        ? accounts.find(account => account.auth === "oauth" && account.state === "needs-sign-in") : undefined;
      void onAction(() => previous ? port.reconnect(previous.id) : port.connect({ preset: onlyPreset, label: defaultLabel(onlyPreset) }), onInstall);
    }
  }, [installing, inventory, listError, onlyPreset]);
  const selectAccount = (row: RemoteMcpAccount) => { setDetail(row); setToken(""); setError(""); };
  const appName = name(onlyPreset);
  const closeButton = (onClick: () => void) => <IconButton icon="close" label={t("Close", "关闭")} onClick={onClick} />;
  const hidePanel = () => setPanel(undefined);
  const openAccount = (id: string) => {
    open(id);
    if (presets.some(row => row.id === id && row.browserLogin) && accounts.length === 0) {
      void onAction(() => port.connect({ preset: id, label: defaultLabel(id) }));
    }
  };
  return <>
    {listError && <p className="duya-hub-empty" role="alert">{t("Could not read remote MCP connections.", "无法读取远程 MCP 连接。")}</p>}
    <div className="duya-hub-list">
      <PluginHubItem title={appName} image={officialMarketplaceIcon(`duya-official.${onlyPreset}`)}
        label={t(`View ${appName} tools`, `查看 ${appName} 工具`)}
        description={connected.length ? t(`${availableTools.length} ${availableTools.length === 1 ? "tool" : "tools"} · ${hasWrites ? "Every call requires approval" : "Read-only"}`, `${availableTools.length} 个工具 · ${hasWrites ? "每次调用需确认" : "只读"}`) : undefined}
        status={busy && preset ? t("Authorizing…", "正在授权…")
          : !inventory ? undefined : connected.length ? t("Connected", "已连接")
            : signInRequired ? t("Sign-in required", "需要重新授权")
              : accounts.length ? t("Unavailable", "暂不可用") : t("Not connected", "未连接")}
        onDetails={() => setPanel("tools")} actions={[<Menu key="app-menu" label={t(`${appName} options`, `${appName} 更多选项`)} placement="bottom-end">
          <MenuItem onClick={() => setPanel("accounts")}>{t("Manage accounts", "管理账户")}</MenuItem>
          <MenuItem onClick={() => setPanel("permissions")}>{t("Manage permissions", "权限管理")}</MenuItem>
        </Menu>]} />
    </div>
    {!panel && !preset && !detail && !busy && !installing && presets.some(row => row.browserLogin) && (
      <div className="duya-hub-dialog-actions">
        {onlyPreset === "github" && connected.length > 0 && port.manageRepositories &&
          <Button onClick={() => void port.manageRepositories!().catch(() => setError(t("Could not open GitHub.", "无法打开 GitHub。")))}>
            {t("Manage repositories", "管理仓库")}
          </Button>}
        <Button onClick={() => accounts.length ? setPanel("accounts") : openAccount(onlyPreset)}>
          {accounts.length ? t("Manage accounts", "管理账户") : addLabel(onlyPreset)}
        </Button>
      </div>
    )}
    {panel && !preset && !detail && <Dialog title={panel === "tools" ? t(`${appName} App`, `${appName} 应用`)
      : panel === "accounts" ? t("Connected accounts", "已连接的账户") : t("Permissions", "权限")}
      onClose={hidePanel} trailing={closeButton(hidePanel)} className={panel === "tools" ? "duya-connector-tools" : panel === "accounts" ? "duya-connector-accounts" : undefined}
      leading={panel === "tools" && <span className="duya-hub-mark">
        <img src={officialMarketplaceIcon(`duya-official.${onlyPreset}`)} alt="" />
      </span>}>
      {panel === "tools" && (displayedTools.length ? <>
        {previewTools.length > 0 && <p className="duya-settings-description">{t("Supported tools. The available list is confirmed after sign-in.", "这是应用支持的工具，实际可用项以登录后的列表为准。")}</p>}
        <McpToolList tools={displayedTools} github={onlyPreset === "github"} readOnly zh={zh} />
      </> : <p role="status" className="duya-settings-description">{!inventory && !listError
        ? t("Loading tools…", "正在加载工具…") : connected.length ? t("No tools are currently available.", "当前没有可用工具。")
          : t("Connect an account to see its available tools.", "连接账户后即可查看可用工具。")}</p>)}
      {panel === "tools" && connected.length > 0 && <>
        <Button disabled={refreshState === "busy"} onClick={() => void refreshTools()}>
          {refreshState === "busy" ? t("Refreshing…", "正在刷新…") : t("Refresh tools", "刷新工具")}
        </Button>
        {refreshState === "failed" && <p role="alert">{t("Couldn’t refresh the tool list.", "无法刷新工具列表。")}</p>}
      </>}
      {panel === "tools" && !connected.length && <Button onClick={() => setPanel("accounts")}>{t("Manage accounts", "管理账户")}</Button>}
      {panel === "accounts" && <div className="duya-hub-list">
        {accounts.map(row => <PluginHubItem key={row.id} title={row.label} status={status(row)}
          image={officialMarketplaceIcon(`duya-official.${onlyPreset}`)}
          label={t(`Manage account ${row.label}`, `管理账户 ${row.label}`)} onDetails={() => selectAccount(row)}
          actions={[undefined, undefined, <IconButton key="account-options" icon="more"
            label={t(`Options for ${row.label}`, `${row.label} 的更多选项`)} onClick={() => selectAccount(row)} />]} />)}
        {presets.some(row => row.browserLogin) && <PluginHubItem icon="plus"
          title={accounts.length ? t("Connect another account", "连接另一个账户") : addLabel(onlyPreset)}
          label={accounts.length ? t("Connect another account", "连接另一个账户") : addLabel(onlyPreset)}
          onDetails={() => openAccount(onlyPreset)} />}
        {!presets.length && <p className="duya-settings-description" role="status">{!inventory && !listError
          ? t("Loading accounts…", "正在读取账号…")
          : t("This connection is unavailable on this host.", "此宿主不支持该连接。")}</p>}
      </div>}
      {panel === "permissions" && <SettingsGroup>
        <p className="duya-settings-description">{t(`${appName} controls account access. Duya still applies the current session’s approval rules.`, `访问范围由 ${appName} 授权决定；调用工具遵循当前会话的审批规则。`)}</p>
        <SettingsRow title={hasWrites ? t("Read-write mode", "读写模式") : t("Read-only tools", "仅限只读工具")}
          description={hasWrites
            ? t("Writes are limited by the provider grants for that account.", "写入范围取决于服务方为该账号授予的权限。")
            : t("No write tools are currently exposed.", "当前没有开放写入工具。")}
          control={<Icon name="check" />} />
      </SettingsGroup>}
    </Dialog>}
    {preset && <Dialog title={addLabel(preset)} className="duya-connector-accounts duya-connector-sign-in" onClose={close} trailing={busy ? undefined : closeButton(close)}>
      <form className="duya-settings-fields" onSubmit={event => {
        event.preventDefault();
        if (!browserLogin) return;
        void onAction(() => port.connect({ preset, label: label.trim() || defaultLabel(preset) }), installing ? onInstall : undefined);
      }}>
        {browserLogin && !busy && !error && <p className="duya-settings-description">
          {t("Authorize Duya in your browser.", "请在浏览器里授权 Duya。")}
        </p>}
        {accounts.length > 0 && !installing && <label>{t("Account label (optional)", "账号标签（选填）")}<Input value={label} maxLength={80}
          placeholder={defaultLabel(preset)} disabled={busy} onChange={event => setLabel(event.currentTarget.value)} /></label>}
        {busy && <p role="status">{t(`Waiting for ${appName} authorization…`, `正在等待 ${appName} 授权…`)}</p>}
        {!browserLogin && <p className="duya-settings-description">
          {t("Browser sign-in is unavailable in this Duya installation.", "当前 Duya 不支持浏览器授权。")}
        </p>}
        {error && <p className="duya-connector-sign-in-feedback" role="alert">{error}</p>}
        {!busy && browserLogin && <Button className="duya-hub-primary duya-connector-sign-in-primary" type="submit">
          {error ? t("Try browser sign-in again", "重试浏览器登录") : t("Sign in with browser", "在浏览器中登录")}
        </Button>}
        {!busy && installing && (error || !browserLogin) && <div className="duya-connector-sign-in-secondary">
          <Button onClick={() => { setPreset(undefined); setToken(""); setError(""); onInstall?.(); }}>
            {t("Continue without connecting", "暂不连接，继续安装")}
          </Button>
        </div>}
      </form>
    </Dialog>}
    {detail && <Dialog title={`${name(detail.preset)} · ${detail.label}`} className="duya-connector-accounts" onClose={close} trailing={busy ? undefined : closeButton(close)}>
      <SettingsGroup>
        <SettingsRow title={t("Status", "状态")} control={status(detail)} />
        <SettingsRow title={t("Disconnect from Duya", "在 Duya 中断开")}
          description={t("Removes the stored credential and unmounts this account’s tools.", "删除此账号的本地凭据并撤掉它的工具。")}
          control={<Button disabled={busy} onClick={() => void onAction(() => port.disconnect(detail.id))}>{t("Disconnect", "断开连接")}</Button>} />
        {detail.auth === "oauth" && <SettingsRow title={t("Refresh authorization", "更新授权")}
          control={<Button disabled={busy} onClick={() => void onAction(() => port.reconnect(detail.id))}>{t("Sign in again", "重新登录")}</Button>} />}
        {detail.auth === "pat" && <SettingsRow title={t("Check connection", "检查连接")}
          control={<Button disabled={busy} onClick={() => void onAction(() => port.reconnect(detail.id))}>{t("Check now", "立即检查")}</Button>} />}
      </SettingsGroup>
      {detail.writeMode && port.setWriteMode && <SettingsGroup>
        <SettingsRow title={detail.writeMode === "read-write" ? t("Write tools enabled in Duya", "Duya 已开放写入工具") : t("Read only", "只读模式")}
          description={detail.preset === "github"
            ? t("GitHub manages repository access and permissions. Duya can limit tools to reads. Every call in read-write mode needs confirmation.",
              "请在 GitHub 管理仓库范围和读写权限。Duya 可限制为仅读取，开放写入工具后每次调用都需确认。")
            : t("The provider controls account access. Session permissions still apply. Calls in read-write mode require confirmation.", "服务方管理账号访问范围。会话权限仍然有效；读写模式下每次调用都需要确认。")}
          control={<Button disabled={busy} onClick={() => void onAction(() =>
            port.setWriteMode!(detail.id, detail.writeMode === "read-write" ? "read-only" : "read-write"))}>
            {detail.writeMode === "read-write" ? t("Switch to read only", "切换为只读") : t("Enable write tools", "开放写入工具")}
          </Button>} />
      </SettingsGroup>}
      {detail.auth === "pat" && <form className="duya-settings-fields" onSubmit={event => {
        event.preventDefault();
        if (!token.trim()) return;
        const replacement = token.trim();
        setToken("");
        void onAction(() => port.reconnect(detail.id, replacement));
      }}>
        <label>{t("New personal access token", "新的个人访问令牌")}<Input type="password" autoComplete="off" required
          maxLength={4096} value={token} disabled={busy} onChange={event => setToken(event.currentTarget.value)} /></label>
        <Button type="submit" disabled={busy || !token.trim()}>{t("Replace token", "更换令牌")}</Button>
      </form>}
      {error && <p role="alert">{error}</p>}
    </Dialog>}
  </>;
}
