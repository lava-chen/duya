import React, { useMemo, useState } from "react";
import { Menu, MenuItem, MenuSeparator } from "@duya/ui/primitives";
import type { SessionProjection } from "../../presentation/projection.js";
import { getAgentCommands, isSessionRunning } from "../../presentation/index.js";
import { latestRequestContext } from "../../presentation/context-usage.js";
import styles from "./context-usage.module.css";

type Usage = ReturnType<typeof latestRequestContext>;

export function ContextUsageDetails({ usage, locale }: { usage: Usage; locale: string }) {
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
  const explain = {
    messages: t("Conversation and tool-result messages included in the last request.", "最近一次请求送出的会话消息及工具结果。"),
    mcpTools: t("MCP definitions sent with the last request. Per-tool token counts were not recorded.", "最近一次随请求发送的 MCP 工具定义；没有记录单个工具的 Token。"),
    tools: t("Non-MCP tool definitions. Per-tool token counts were not recorded.", "非 MCP 工具定义；没有记录单个工具的 Token。"),
    system: t("System prompt and any instructions included in it. Skills and memory were not recorded separately.", "系统提示词及并入其中的指令；技能和记忆文件没有单独计量。"),
    reserve: t("Window capacity outside the configured input budget, including output and safety margin.", "窗口中不分配给输入的空间，包括输出和安全余量。"),
    free: t("Configured input ceiling minus estimated input. Not a prediction of the next request.", "配置的输入上限减去本次估算用量，不代表下一轮一定还能用这么多。"),
  };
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
          <div className={styles.breakdown}>{parts.map(item => <details key={item.key}>
            <summary>
              <span><i data-category={item.key} />{labels[item.key]}</span>
              <span className={styles.categoryCount}>{format.format(item.tokens)}
                {denominator ? <small>{percent.format(item.tokens / denominator)}</small> : null}</span>
            </summary>
            <p>{explain[item.key]}</p>
          </details>)}</div>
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
  </div>;
}

export function ContextUsageMenu({ projection, locale, onRun }: {
  projection: SessionProjection; locale: string; onRun?: (name: string, argument: string) => Promise<void>;
}) {
  const [error, setError] = useState("");
  const usage = useMemo(() => latestRequestContext(projection.entries), [projection.entries]);
  const zh = locale.toLowerCase().startsWith("zh");
  const label = zh ? "上下文窗口" : "Context window";
  const canCompact = onRun && getAgentCommands(projection).some(command => command.name === "compact" && !command.clientAction);
  return <Menu label={label} placement="top-end" triggerClassName={`duya-icon-button ${styles.trigger}`} panelClassName={styles.panel}
    trigger={<span className={styles.ring} style={{
      "--context-progress": `${Math.max(0, Math.min(100, usage?.percent ?? 0))}%`,
    } as React.CSSProperties} aria-hidden="true" />}>
    <ContextUsageDetails usage={usage} locale={locale} />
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
