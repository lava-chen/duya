import React, { createContext, useContext, useEffect, useMemo, useState } from "react";
import { Menu, MenuItem, MenuSeparator } from "@duya/ui/primitives";
import type { SessionProjection } from "../../presentation/projection.js";
import { getAgentCommands, isSessionRunning } from "../../presentation/index.js";
import { latestRequestContext } from "../../presentation/context-usage.js";
import styles from "./context-usage.module.css";

type Usage = ReturnType<typeof latestRequestContext>;
type McpServers = readonly { id: string; toolNames: readonly string[] }[];
export const McpInventoryContext = createContext<(() => Promise<McpServers>) | undefined>(undefined);

export function observedRuleFiles(entries: SessionProjection["entries"]): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "coding.runtime_context") continue;
    const data = entry.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.notices)) continue;
    for (const notice of data.notices) {
      if (typeof notice !== "string") continue;
      const path = /^(?:<system-reminder>\r?\n)?Directory-scoped instructions loaded from ([^\r\n]+) \(override broader project rules for this path\):/u.exec(notice)?.[1];
      if (path) paths.add(path);
    }
  }
  return [...paths].sort();
}

function McpInventory({ load, zh }: { load: () => Promise<McpServers>; zh: boolean }) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<McpServers>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    let current = true;
    setFailed(false);
    setServers(undefined);
    void load().then(result => { if (current) setServers(result); })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [open, load]);
  const rows = servers?.flatMap(toolServer => toolServer.toolNames.map(name => ({ server: toolServer.id, name })));
  return <details className={styles.inventory} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{zh ? "已注册 MCP 工具" : "Registered MCP tools"}{rows && <span>{rows.length}</span>}</summary>
    <p>{zh ? "这是当前注册清单，不代表最近请求发送了这些工具。" : "Current inventory, not the tools sent in the last request."}</p>
    {failed ? <p role="status">{zh ? "无法读取 MCP 注册清单。" : "Could not load MCP inventory."}</p>
      : !rows ? <p role="status">{zh ? "正在读取…" : "Loading…"}</p>
      : !rows.length ? <p>{zh ? "没有已注册工具。" : "No registered tools."}</p>
      : <ul>{rows.map(({ server, name }) => <li key={JSON.stringify([server, name])} title={`${server} · ${name}`}>{server} · {name}</li>)}</ul>}
  </details>;
}


export function ContextUsageDetails({ usage, locale, ruleFiles = [] }: {
  usage: Usage; locale: string; ruleFiles?: readonly string[];
}) {
  const loadMcp = useContext(McpInventoryContext);
  const zh = locale.toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => zh ? cn : en;
  const format = new Intl.NumberFormat(locale);
  const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const labels = {
    messages: t("Messages", "消息"),
    mcpTools: t("MCP tool definitions", "MCP 工具定义"),
    tools: t("System tool definitions", "内置工具定义"),
    system: t("System instructions", "系统指令"),
    reserve: t("Reserved capacity", "预留容量"),
    free: t("Available input space", "剩余输入空间"),
  };
  const window = usage?.window;
  const estimate = usage?.estimatedInput;
  const limit = usage?.inputLimit;
  const bounded = window !== undefined && estimate !== undefined && limit !== undefined && limit <= window;
  const parts = [
    ...(usage?.categories ?? []),
    ...(bounded ? [
      { key: "reserve" as const, tokens: Math.max(0, window - Math.max(limit, estimate)) },
      { key: "free" as const, tokens: Math.max(0, limit - estimate) },
    ] : []),
  ];
  const denominator = window ?? estimate;
  return <div className={styles.details}>
    <header>
      <strong>{t("Last model request", "最近一次模型请求")}</strong>
      {usage?.input !== undefined && <span role="status">{compact.format(usage.input)}{usage.window ? ` / ${compact.format(usage.window)} (${usage.percent}%)` : " tokens"}</span>}
    </header>
    {usage?.input !== undefined || usage?.reportedOutput !== undefined ? (
      <>
        <dl>
          {usage.input !== undefined && <div><dt>{usage.reportedInput !== undefined ? t("Input (reported)", "输入（模型实测）") : t("Input (estimated)", "输入（估算）")}</dt><dd>{format.format(usage.input)}</dd></div>}
          {usage.reportedInput !== undefined && <div>
            <dt>{t("Prompt cache hit rate", "输入缓存命中率")}</dt>
            <dd>{usage.cache.hitRate !== undefined ? percent.format(usage.cache.hitRate) : t("Not reported", "未报告")}</dd>
          </div>}
          {usage.cache.cacheReadTokens !== undefined && <div><dt>{t("Cache reads", "缓存读取")}</dt><dd>{format.format(usage.cache.cacheReadTokens)}</dd></div>}
          {usage.cache.cacheWriteTokens !== undefined && <div><dt>{t("Cache writes", "缓存写入")}</dt><dd>{format.format(usage.cache.cacheWriteTokens)}</dd></div>}
          {usage.reportedOutput !== undefined && <div><dt>{t("Output (reported)", "输出（模型实测）")}</dt><dd>{format.format(usage.reportedOutput)}</dd></div>}
        </dl>
        {usage.categories.length > 0 && <>
          <h3>{t("Estimated input breakdown", "估算的输入构成")}</h3>
          <div className={styles.bar} aria-hidden="true">{parts.filter(item => item.tokens > 0).map(item =>
            <span key={item.key} data-category={item.key} style={{ flexGrow: item.tokens }} />)}</div>
          <dl className={styles.breakdown}>{parts.map(item => <div key={item.key}>
            <dt><i data-category={item.key} />{labels[item.key]}</dt>
            <dd className={styles.categoryCount}>{format.format(item.tokens)}
              {denominator ? <small>{percent.format(item.tokens / denominator)}</small> : null}</dd>
          </div>)}</dl>
          <p>{window ? t("Percentages use the full model window.", "占比以整个模型窗口为分母。")
            : t("Percentages use estimated input because the window size is unknown.", "未记录窗口大小，占比以估算输入为分母。")}</p>
        </>}
        {usage.inputLimit !== undefined && <dl className={styles.limits}>
          <div><dt>{t("Configured input ceiling", "输入预算上限")}</dt><dd>{format.format(usage.inputLimit)}</dd></div>
          {usage.outputLimit !== undefined && <div><dt>{t("Output cap", "输出上限")}</dt><dd>{format.format(usage.outputLimit)}</dd></div>}
          {usage.safetyTokens !== undefined && <div><dt>{t("Safety reserve", "安全余量")}</dt><dd>{format.format(usage.safetyTokens)}</dd></div>}
        </dl>}
        {!usage.window && <p>{t("Context window not reported for this request.", "此请求未报告模型上下文窗口。")}</p>}
      </>
    ) : <p>{t("Token usage appears after a model request completes.", "模型请求完成后会显示 Token 用量。")}</p>}
    {loadMcp && <McpInventory load={loadMcp} zh={zh} />}
    {ruleFiles.length > 0 ? <details className={styles.inventory}>
      <summary>{t("Injected rule files", "已注入的规则文件")}<span>{ruleFiles.length}</span></summary>
      <p>{t("Files recorded in this session. Per-file token counts are not recorded.", "以下是本会话记录过的文件，未单独计量 Token。")}</p>
      <ul>{ruleFiles.map(path => <li key={path} title={path}>{path}</li>)}</ul>
    </details> : <p>{t("Rule files are not itemized in this request's usage.", "这次请求没有逐项记录注入的规则文件。")}</p>}

  </div>;
}

export function ContextUsageMenu({ projection, locale, onRun }: {
  projection: SessionProjection; locale: string; onRun?: (name: string, argument: string) => Promise<void>;
}) {
  const [error, setError] = useState("");
  const usage = useMemo(() => latestRequestContext(projection.entries), [projection.entries]);
  const ruleFiles = useMemo(() => observedRuleFiles(projection.entries), [projection.entries]);
  const zh = locale.toLowerCase().startsWith("zh");
  const label = zh ? "上下文窗口" : "Context window";
  const canCompact = onRun && getAgentCommands(projection).some(command => command.name === "compact" && !command.clientAction);
  return <Menu label={label} placement="top-end" triggerClassName={`duya-icon-button ${styles.trigger}`} panelClassName={styles.panel}
    trigger={<span className={styles.ring} style={{
      "--context-progress": `${Math.max(0, Math.min(100, usage?.percent ?? 0))}%`,
    } as React.CSSProperties} aria-hidden="true" />}>
    <ContextUsageDetails usage={usage} locale={locale} ruleFiles={ruleFiles} />
    {canCompact && <>
      <MenuSeparator />
      <MenuItem keepOpen disabled={isSessionRunning(projection)} onClick={() => {
        setError("");
        void onRun("compact", "").catch(reason => setError(reason instanceof Error ? reason.message : String(reason)));
      }}>{zh ? "压缩会话" : "Compact session"}</MenuItem>
    </>}
    {error && <div className={styles.error} role="alert">{error}</div>}
  </Menu>;
}
