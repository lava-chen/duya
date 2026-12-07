import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button, Dialog, Icon, Menu, MenuItem, MenuSectionLabel } from "@duya/ui/primitives";
import { CodeBlock } from "@duya/ui/agent";
import type { CapabilityGrant, TrapRecord } from "@duya-ai/protocol";
import { codingGrantPolicyChanges, type CodingPermissionMode } from "../../../permissions.js";
import type { UiShellRenderProps } from "../../extensions/types";
import styles from "./session-permissions.module.css";

type PermissionSession = NonNullable<UiShellRenderProps["permissionSession"]>;

function readMode(grants: CapabilityGrant[]): CodingPermissionMode | null {
  const ids = Object.keys(codingGrantPolicyChanges(grants, "ask"));
  const current = grants.filter(grant => ids.includes(grant.grant_id));
  if (current.every(grant => grant.policy === "ask")) return "ask";
  if (current.every(grant => grant.policy === "allow")) return "auto-approve";
  return null;
}

const causeMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function SessionPermissionMenu({ session, zh, blocked }: {
  session: PermissionSession; zh: boolean; blocked: boolean;
}) {
  const [status, setStatus] = useState<{ mode: CodingPermissionMode | null; editable: boolean }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const requestSequence = useRef(0);
  const changing = useRef(false);
  const read = session.readGrantPolicies;
  const write = session.setGrantPolicies;
  const t = (en: string, cn: string) => zh ? cn : en;
  const labels = { ask: t("Ask for approval", "询问批准"), "auto-approve": t("Auto-approve", "自动批准") };

  const refresh = useCallback(async () => {
    if (!read || changing.current) return;
    const request = ++requestSequence.current;
    try {
      const { grants, editable } = await read();
      if (request !== requestSequence.current) return;
      setStatus({ mode: readMode(grants), editable });
      setError("");
    } catch (error) {
      if (request === requestSequence.current) {
        setError(causeMessage(error));
        setStatus(undefined);
      }
    }
  }, [read]);
  useEffect(() => {
    void refresh();
    return () => { ++requestSequence.current; };
  }, [refresh]);

  async function update(mode: CodingPermissionMode) {
    if (!read || !write || changing.current || blocked || status?.editable !== true) return;
    changing.current = true;
    const request = ++requestSequence.current;
    setBusy(true);
    setConfirm(false);
    setError("");
    try {
      const previous = await read();
      if (!previous.editable) throw new Error(t("The connected Kernel does not support changing permissions.", "当前 Kernel 不支持切换权限模式。"));
      const result = await write(codingGrantPolicyChanges(previous.grants, mode));
      if (!result.updated) throw new Error(t("The Kernel did not apply the permission change.", "Kernel 未应用权限变更。"));
      const current = await read();
      if (request === requestSequence.current) setStatus({ mode: readMode(current.grants), editable: current.editable });
    } catch (error) {
      if (request === requestSequence.current) { setError(causeMessage(error)); setStatus(undefined); }
    } finally {
      changing.current = false;
      if (request === requestSequence.current) setBusy(false);
    }
  }

  if (!read) return null;
  const selected = status ? status.mode ? labels[status.mode] : t("Mixed permissions", "混合权限") : error ? t("Permissions unavailable", "权限不可用") : t("Permissions", "权限");
  return <span className={styles.control} onFocusCapture={() => void refresh()}>
    <Menu label={t("Permission mode", "权限模式")} triggerClassName={`duya-menu-trigger ${styles.chip}`}
      placement="top-end" panelClassName={styles.panel}
      trigger={<><span>{selected}</span><Icon name="chevronDown" size="sm" /></>}>
      <MenuSectionLabel>{t("Permission mode", "权限模式")}</MenuSectionLabel>
      {(["ask", "auto-approve"] as const).map(mode =>
        <MenuItem key={mode} checked={status?.mode === mode} disabled={busy || blocked || !write || status?.editable !== true}
          onClick={() => { if (mode !== status?.mode) mode === "auto-approve" ? setConfirm(true) : void update(mode); }}>
          <span className={styles.modeText}>{labels[mode]}<small>{mode === "ask"
            ? t("Ask before running Shell or MCP tools.", "运行终端命令或 MCP 工具前询问。")
            : t("Run Shell and MCP tools without asking.", "运行终端命令或 MCP 工具时不再询问。")}</small></span>
        </MenuItem>)}
      {blocked && <div className={styles.notice}>{t("Finish this turn before changing the mode.", "本轮结束后可以切换模式。")}</div>}
      {status?.editable === false && <div className={styles.notice}>{t("This Kernel does not support changing modes.", "当前 Kernel 不支持切换模式。")}</div>}
      {!status && !error && <div className={styles.notice} role="status">{t("Checking Kernel…", "正在检查 Kernel…")}</div>}
      {error && <div className={styles.notice} role="alert">{error}</div>}
    </Menu>
    {confirm && <Dialog onClose={() => setConfirm(false)} title={t("Enable auto-approval?", "启用自动批准？")}>
      <p>{t("Shell and MCP tools in this session will run without asking. The Kernel sandbox and other restrictions remain in effect.",
        "此会话中的终端命令和 MCP 工具将不再逐次询问。Kernel 沙箱及其他限制仍然生效。")}</p>
      <div className={styles.actions}>
        <Button onClick={() => setConfirm(false)}>{t("Cancel", "取消")}</Button>
        <Button disabled={blocked || busy} onClick={() => { void update("auto-approve"); }}>{t("Enable auto-approval", "启用自动批准")}</Button>
      </div>
    </Dialog>}
  </span>;
}

export function SessionApproval({ trap, session, zh }: {
  trap: TrapRecord; session: PermissionSession; zh: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const t = (en: string, cn: string) => zh ? cn : en;
  const prompt = trap.prompt && typeof trap.prompt === "object" && !Array.isArray(trap.prompt) ? trap.prompt : undefined;
  const args = prompt?.args;
  const values = args && typeof args === "object" && !Array.isArray(args) ? args : undefined;
  const command = typeof values?.command === "string" ? values.command
    : values?.program === "/bin/sh" && Array.isArray(values.args)
      && values.args[0] === "-c" && typeof values.args[1] === "string" ? values.args[1] : undefined;
  async function decide(allow: boolean) {
    if (lock.current || resolved) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      const decision = await (allow ? session.approveTrap(trap.trap_id) : session.denyTrap(trap.trap_id));
      if (decision.trap_status !== "OPEN") setResolved(true);
      else setError(t("The Kernel has not resolved this request.", "Kernel 尚未处理这条审批。"));
    } catch (error) {
      setError(causeMessage(error));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  if (resolved) return null;
  return <section className={styles.approval} aria-label={t("Tool approval", "工具审批")}>
    <strong>{t("Approval required", "需要批准")}</strong>
    <span>{trap.resource} · {trap.action}</span>
    {trap.actor_id !== session.actorId && <small>{t("Subagent", "子 Agent")} · {trap.actor_id}</small>}
    {command && <CodeBlock className={styles.args}>{command}</CodeBlock>}
    {args != null && <details className={styles.details} open={!command || undefined}>
      <summary>{t("Tool arguments", "工具参数")}</summary>
      <CodeBlock className={styles.args}>{JSON.stringify(args, null, 2)}</CodeBlock>
    </details>}
    <div className={styles.actions}>
      <Button disabled={pending} onClick={() => { void decide(false); }}>{t("Deny", "拒绝")}</Button>
      <Button disabled={pending} onClick={() => { void decide(true); }}>{t("Allow once", "仅批准这次")}</Button>
    </div>
    {error && <p className={styles.error} role="alert">{error}</p>}
  </section>;
}
