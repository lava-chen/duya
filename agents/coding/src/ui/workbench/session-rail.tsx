import React, { useState } from "react";
import type { SessionProjection } from "../../presentation/projection.js";
import { getAgentCommands, isSessionRunning } from "../../presentation/index.js";
import { Button, Icon } from "@duya/ui/primitives";
import { latestRequestContext } from "../../presentation/context-usage.js";
import { ContextUsageDetails } from "./context-usage";
import styles from "./session-rail.module.css";

export function SessionRail({ projection, workspace, branch, locale, onRun }: {
  projection: SessionProjection; workspace?: string | null; branch: string | null; locale: string;
  onRun?: (name: string, argument: string) => Promise<void>;
}) {
  const [error, setError] = useState("");
  const zh = locale.toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => zh ? cn : en;
  const binding = projection.actor?.environment;
  const environment = binding?.environment;
  const environmentLabel = environment?.kind === "local" ? t("This computer", "这台电脑") : environment?.id;
  const roots = binding?.workspace.roots.map(root => root.path) ?? (workspace ? [workspace] : []);
  const usage = latestRequestContext(projection.entries);
  const compact = onRun && getAgentCommands(projection).some(command => command.name === "compact" && !command.clientAction);

  return <div className={styles.rail}>
    <section>
      <h2>{t("Environment", "运行环境")}</h2>
      {environmentLabel && <p><Icon name="computer" size="sm" /><span>{environmentLabel}</span></p>}
      {roots.map(path => <p key={path} title={path}><Icon name="folder" size="sm" />
        <span>{path.split(/[\\/]/).filter(Boolean).at(-1) || path}</span>
      </p>)}
      {branch && <p><Icon name="branch" size="sm" /><span>{branch}</span></p>}
      {!environmentLabel && !roots.length && !branch && <p className={styles.muted}>{t("No environment reported", "未报告运行环境")}</p>}
    </section>
    <section>
      <h2>{t("Context", "上下文")}</h2>
      <ContextUsageDetails usage={usage} locale={locale} />
      {compact && <Button disabled={isSessionRunning(projection)} onClick={() => {
        setError("");
        void onRun?.("compact", "").catch(error => setError(error instanceof Error ? error.message : String(error)));
      }}>{t("Compact session", "压缩会话")}</Button>}
      {error && <p role="alert">{error}</p>}
    </section>
  </div>;
}
