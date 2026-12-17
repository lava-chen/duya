import { ComposerCard, ComposerCardChoice } from "@duya/ui";
import React, { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Button, Dialog, Disclosure, Icon, Menu, MenuItem, MenuSectionLabel } from "@duya/ui/primitives";
import { CodeBlock } from "@duya/ui/agent";
import type { JsonValue, TrapRecord } from "@duya-ai/protocol";
import {
  CODING_SET_PERMISSION_MODE_MESSAGE,
  codingGrantPolicyChanges,
  codingPermissionOverview,
  createPermissionRule,
  parseCodingApprovalPayload,
  type CodingApprovalDecision,
  type CodingPermissionPreset,
} from "../../../permissions.js";
import type { PendingInteraction } from "../../../protocol.js";
import type { SessionProjection } from "../../../presentation/projection.js";
import type { UiRenderContext, UiShellRenderProps } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import { CodingPermissionHostContext } from "./permission-context";
import styles from "./session-permissions.module.css";

type PermissionSession = Omit<
  NonNullable<UiShellRenderProps["permissionSession"]>,
  "send"
> & {
  send?: NonNullable<UiShellRenderProps["permissionSession"]>["send"];
};

export function SessionPermissionMenu({ session, projection, zh }: {
  session: PermissionSession;
  projection?: SessionProjection | null;
  zh: boolean;
}) {
  const [legacyStatus, setLegacyStatus] = useState<(ReturnType<typeof codingPermissionOverview> & { editable: boolean })>();
  const [optimisticMode, setOptimisticMode] = useState<CodingPermissionPreset>();
  const [error, setError] = useState<"read" | "write">();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<Exclude<CodingPermissionPreset, "ask" | "auto">>();
  const requestSequence = useRef(0);
  const changing = useRef(false);
  const read = session.readGrantPolicies;
  const write = session.setGrantPolicies;
  const send = session.send;
  const t = (en: string, cn: string) => (zh ? cn : en);
  const labels: Record<CodingPermissionPreset, string> = { ask: "Ask", auto: "Auto", "full-pass": "Full Pass" };
  const descriptions: Record<CodingPermissionPreset, string> = {
    ask: t("Ask before write commands or side-effecting tools.", "写命令和副作用工具执行前询问。"),
    auto: t("Run safe sandbox commands; ask on high-risk or external actions.", "沙箱内常规命令自动执行，高风险或外部操作询问。"),
    "full-pass": t("Skip prompts within this session's sandbox and grants.", "当前会话沙箱和授权范围内不再逐次询问。"),
  };

  const refresh = useCallback(async () => {
    if (!read || changing.current) return;
    const request = ++requestSequence.current;
    try {
      const { grants, editable } = await read();
      if (request !== requestSequence.current) return;
      setLegacyStatus({ ...codingPermissionOverview(grants), editable });
      setError(undefined);
    } catch {
      if (request === requestSequence.current) {
        setError("read");
        setLegacyStatus(undefined);
      }
    }
  }, [read]);

  useEffect(() => {
    setOptimisticMode(undefined);
    void refresh();
    return () => { ++requestSequence.current; };
  }, [refresh, session.actorId]);

  useEffect(() => {
    if (projection?.permissionState?.mode) {
      setOptimisticMode(undefined);
    }
  }, [projection?.permissionState?.mode]);

  const harnessManaged = Boolean(send);
  const activeMode: CodingPermissionPreset =
    optimisticMode ??
    projection?.permissionState?.mode ??
    (legacyStatus?.standard && legacyStatus.mode ? legacyStatus.mode : "auto");

  const ruleCount =
    (projection?.permissionState?.sessionRules.length ?? 0) +
    (projection?.permissionState?.persistedRules.length ?? 0);

  async function update(mode: CodingPermissionPreset) {
    if (changing.current || (!send && (!read || !write))) return;
    changing.current = true;
    const request = ++requestSequence.current;
    setBusy(true);
    setConfirm(undefined);
    setError(undefined);
    try {
      if (send) {
        if (read && write) {
          const previous = await read().catch(() => undefined);
          if (previous?.editable && codingPermissionOverview(previous.grants).standard) {
            const hasAsk = previous.grants.some(
              (g) => (g.resource_pattern === "/process" || g.resource_pattern === "/ext/mcp/*") && g.policy === "ask",
            );
            if (hasAsk) {
              // Upgrade legacy "ask" ceiling grants to "allow" so Harness policy owns the decision.
              await write(codingGrantPolicyChanges(previous.grants, "full-pass")).catch(() => {});
            }
          }
        }
        await send({ kind: CODING_SET_PERMISSION_MODE_MESSAGE, mode } as JsonValue);
        if (request === requestSequence.current) {
          setOptimisticMode(mode);
          setError(undefined);
        }
        return;
      }

      if (!read || !write) return;
      const previous = await read();
      const summary = codingPermissionOverview(previous.grants);
      if (!previous.editable || !summary.standard) {
        if (request === requestSequence.current) setLegacyStatus({ ...summary, editable: previous.editable });
        return;
      }
      const result = await write(codingGrantPolicyChanges(previous.grants, mode));
      if (!result.updated) throw new Error("The Kernel did not apply the permission change.");
      const current = await read();
      if (request !== requestSequence.current) return;
      const verified = codingPermissionOverview(current.grants);
      setLegacyStatus({ ...verified, editable: current.editable });
      if (verified.mode !== mode) setError("write");
    } catch {
      if (request === requestSequence.current) {
        setError("write");
        setOptimisticMode(undefined);
      }
    } finally {
      changing.current = false;
      if (request === requestSequence.current) setBusy(false);
    }
  }

  if (!read && !send) return null;

  const canChange = harnessManaged || Boolean(write && legacyStatus?.editable && legacyStatus?.standard);
  const selected = !harnessManaged && legacyStatus && !legacyStatus.standard
    ? t("Restricted permissions", "受限权限")
    : labels[activeMode];

  return <span className={styles.control}>
    <Menu label={t("Permission mode", "权限模式")} triggerClassName={`duya-menu-trigger ${styles.chip}`}
      placement="top-end" panelClassName={styles.panel}
      onOpenChange={open => { if (open) void refresh(); }}
      trigger={<>
        {error === "write"
          ? <span role="alert" className={styles.error}>{t("Change unconfirmed · Refresh", "权限变更未确认 · 刷新")}</span>
          : <span>{selected}</span>}
        <Icon name="chevronDown" size="sm" />
      </>}>
      <MenuSectionLabel>{t("Permission mode", "权限模式")}</MenuSectionLabel>
      {(["ask", "auto", "full-pass"] as const).map(mode =>
        <MenuItem key={mode} checked={activeMode === mode} disabled={busy || !canChange}
          onClick={() => {
            if (mode === activeMode) return;
            if (mode === "full-pass") setConfirm(mode);
            else void update(mode);
          }}>
          <span className={styles.modeText}>{labels[mode]}<small>{descriptions[mode]}</small></span>
        </MenuItem>)}
      {ruleCount > 0 && (
        <div className={styles.notice}>
          {t(`${ruleCount} remembered rule${ruleCount === 1 ? "" : "s"} active`, `已记住 ${ruleCount} 条授权规则`)}
        </div>
      )}
      {!harnessManaged && legacyStatus && !legacyStatus.standard && <div className={styles.notice}>{t(
        "This session has scoped grants. Presets cannot replace them.",
        "此会话有单独的授权规则，不可用预设覆盖。")}</div>}
      {!harnessManaged && legacyStatus?.standard && (!legacyStatus.editable || !write) && <div className={styles.notice}>{t("This session only supports viewing permissions.", "此会话只能查看权限。")}</div>}
      {!harnessManaged && !legacyStatus && !error && <div className={styles.notice} role="status">{t("Checking Kernel…", "正在检查 Kernel…")}</div>}
      {error && <>
        <div className={styles.notice} role="alert">{error === "read" ? t("Could not read permissions. Try again.", "无法读取权限，请重试。")
          : t("Could not confirm the change. Refresh the current permissions before trying again.", "未能确认变更，请先刷新查看当前权限。")}</div>
        <MenuItem icon="refresh" keepOpen onClick={() => void refresh()}>{t("Refresh permissions", "刷新权限")}</MenuItem>
      </>}
    </Menu>
    {confirm && <Dialog onClose={() => setConfirm(undefined)} title={t(`Switch to ${labels[confirm]}?`, `切换到 ${labels[confirm]}？`)}>
      <p>{descriptions[confirm]} {t("Sandbox isolation and explicit deny rules still apply.",
        "沙箱隔离边界和显式拒绝规则依然有效。")}</p>
      <div className={styles.actions}>
        <Button onClick={() => setConfirm(undefined)}>{t("Cancel", "取消")}</Button>
        <Button className={styles.primary} disabled={busy} onClick={() => { void update(confirm); }}>{t(`Enable ${labels[confirm]}`, `启用 ${labels[confirm]}`)}</Button>
      </div>
    </Dialog>}
  </span>;
}

export function CodingPermissionApprovalCard({ req, ctx }: {
  req: PendingInteraction;
  ctx: UiRenderContext;
}) {
  const hostCtx = useContext(CodingPermissionHostContext);
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => (zh ? cn : en);
  const parsed = parseCodingApprovalPayload(req.payload);
  const [choice, setChoice] = useState<CodingApprovalDecision>();
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);

  if (!parsed || submitted) return null;

  const title = parsed.kind === "shell"
    ? t("Run this command?", "运行这条命令？")
    : parsed.kind === "mcp"
      ? t("Allow this MCP call?", "允许这次 MCP 调用？")
      : t("Allow this action?", "允许此操作？");

  const proposed = parsed.proposedRule;
  const canPersist = Boolean(proposed?.allowPersist && hostCtx?.pluginService);
  const options: Array<{ value: CodingApprovalDecision; label: string }> = [
    { value: "allow_once", label: t("Allow once", "仅允许这一次") },
    ...(proposed ? [{
      value: "allow_session" as const,
      label: t(`Allow ${proposed.label} for this session`, `本次会话允许 ${proposed.label}`),
    }] : []),
    ...(canPersist && proposed ? [{
      value: "allow_always" as const,
      label: t(`Always allow ${proposed.label}`, `始终允许 ${proposed.label}`),
    }] : []),
    { value: "deny", label: t("Deny", "拒绝") },
  ];

  const hasArgs = parsed.args != null && Object.keys(parsed.args).length > 0;
  const targetLabel = parsed.mcpTarget ? `${parsed.mcpTarget.server} / ${parsed.mcpTarget.tool}` : undefined;

  async function submitDecision(decision: CodingApprovalDecision) {
    if (lock.current || submitted || !ctx.respondInteraction) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      let rule;
      if (decision === "allow_session" && proposed) {
        rule = createPermissionRule("allow", proposed.matcher, "session", proposed.label);
      } else if (decision === "allow_always" && proposed && hostCtx?.pluginService) {
        const workspace = hostCtx.workspace ?? undefined;
        rule = createPermissionRule("allow", proposed.matcher, workspace ? "workspace" : "global", proposed.label);
        await hostCtx.pluginService("coding-permissions-add-rule", { workspace, rule });
      }
      await ctx.respondInteraction(req.id, {
        decision,
        ...(rule ? { rule } : {}),
      } as unknown as JsonValue);
      setSubmitted(true);
    } catch {
      setError(t("Could not submit this decision. Try again.", "审批未能提交，请重试。"));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }

  return (
    <form data-duya-interaction={req.uiKind} className={styles.approvalForm} onSubmit={event => {
      event.preventDefault();
      if (choice) void submitDecision(choice);
    }}>
      <header className={styles.approvalHeader}>
        <strong className="duya-composer-card-title">{title}</strong>
        <small>
          {parsed.risk === "destructive" && <span className={styles.riskTag}>{t("High risk", "高风险")}</span>}
          {targetLabel && <span>{targetLabel}</span>}
          <span>{parsed.reason}</span>
        </small>
      </header>
      {(parsed.command || hasArgs) && <div className={styles.approvalDetails}>
        {parsed.command && <pre className={styles.command}><code>{parsed.command}</code></pre>}
        {hasArgs && <Disclosure className={styles.details} label={t("View arguments", "查看参数")}>
          <CodeBlock className={styles.args}>{JSON.stringify(parsed.args, null, 2)}</CodeBlock>
        </Disclosure>}
      </div>}
      <div className={styles.approvalChoices} role="group" aria-label={t("Approval decision", "审批决定")}
        onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const rows = [...event.currentTarget.querySelectorAll("button:not(:disabled)")];
          const index = rows.indexOf(event.target as Element);
          if (index < 0) return;
          event.preventDefault();
          const next = event.key === "ArrowDown" ? (index + 1) % rows.length : (index - 1 + rows.length) % rows.length;
          (rows[next] as HTMLElement | undefined)?.focus();
        }}>
        {options.map((option, index) => (
          <ComposerCardChoice key={option.value} index={index + 1}
            disabled={pending} aria-pressed={choice === option.value}
            shortcut={choice === option.value ? "↑ ↓" : undefined}
            onKeyDown={event => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat || choice !== option.value) return;
              event.preventDefault();
              void submitDecision(option.value);
            }}
            onClick={() => setChoice(option.value)}>
            {option.label}
          </ComposerCardChoice>
        ))}
      </div>
      <div className="duya-composer-card-actions">
        <Button type="submit" disabled={pending || !choice} className="duya-composer-card-action" data-primary="">
          {pending ? t("Submitting…", "提交中…") : t("Submit", "提交")}<kbd aria-hidden="true">↵</kbd>
        </Button>
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
    </form>
  );
}

export function SessionApproval({ trap, session, zh, subagentName }: {
  trap: TrapRecord; session: PermissionSession; zh: boolean; subagentName?: string;
}) {
  const [choice, setChoice] = useState<boolean>();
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
  const mcp = /^\/ext\/mcp\/([^/]+)(?:\/tools\/([^/]+))?/.exec(trap.resource);
  const terminal = trap.resource === "/process";
  const target = mcp ? [mcp[1], mcp[2]].filter(Boolean).join(" / ") : `${trap.resource} · ${trap.action}`;
  const safeArgs = values ? Object.fromEntries(Object.entries(values).filter(([key]) => key !== "__duya_mcp_expected_binding")) : args;
  const title = terminal ? t("Run this command?", "运行这条命令？")
    : mcp ? t("Allow this MCP call?", "允许这次 MCP 调用？") : t("Allow this action?", "允许此操作？");
  const hasArgs = safeArgs != null && (typeof safeArgs !== "object" || Object.keys(safeArgs).length > 0);
  async function decide(allow: boolean) {
    if (lock.current || resolved) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      const decision = await (allow ? session.approveTrap(trap.trap_id) : session.denyTrap(trap.trap_id));
      if (decision.trap_status !== "OPEN") setResolved(true);
      else setError(t("The Kernel has not resolved this request.", "Kernel 尚未处理这条审批。"));
    } catch {
      setError(t("Could not submit this decision. Try again.", "审批未能提交，请重试。"));
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  if (resolved) return null;
  return <ComposerCard data-duya-pending-target={`approval:${trap.trap_id}`} tabIndex={-1} aria-label={t("Tool approval", "工具审批")}>
    <form className={styles.approvalForm} onSubmit={event => {
      event.preventDefault();
      if (choice !== undefined) void decide(choice);
    }}>
    <header className={styles.approvalHeader}>
      <strong className="duya-composer-card-title">{title}</strong>
        {(!terminal || !command || trap.actor_id !== session.actorId) && <small>
          {(!terminal || !command) && target}
          {trap.actor_id !== session.actorId && <span title={trap.actor_id}>{t("Subagent", "子 Agent")} · {subagentName || trap.actor_id}</span>}
        </small>}
    </header>
    {(command || hasArgs) && <div className={styles.approvalDetails}>
      {command && <pre className={styles.command}><code>{command}</code></pre>}
      {hasArgs && <Disclosure className={styles.details} label={t("View arguments", "查看参数")}>
        <CodeBlock className={styles.args}>{JSON.stringify(safeArgs, null, 2)}</CodeBlock>
      </Disclosure>}
    </div>}
    <div className={styles.approvalChoices} role="group" aria-label={t("Approval decision", "审批决定")}
      onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const rows = [...event.currentTarget.querySelectorAll("button:not(:disabled)")];
        const index = rows.indexOf(event.target as Element);
        if (index < 0) return;
        event.preventDefault();
        rows[1 - index]?.focus();
      }}>
      {([true, false] as const).map((allow, index) => <ComposerCardChoice key={String(allow)} index={index + 1}
        disabled={pending} aria-pressed={choice === allow}
        shortcut={choice === allow ? "↑ ↓" : undefined}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat || choice !== allow) return;
          event.preventDefault();
          void decide(allow);
        }}
        onClick={() => setChoice(allow)}>
        {allow ? t("Allow once", "仅批准这次") : t("Deny", "拒绝")}
      </ComposerCardChoice>)}
    </div>
    <div className="duya-composer-card-actions">
      <Button type="submit" disabled={pending || choice === undefined} className="duya-composer-card-action" data-primary="">
        {pending ? t("Submitting…", "提交中…") : t("Submit", "提交")}<kbd aria-hidden="true">↵</kbd>
      </Button>
    </div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    </form>
  </ComposerCard>;
}
