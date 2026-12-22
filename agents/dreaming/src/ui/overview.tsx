import React, { useEffect, useState } from "react";
import type { HostContext } from "@duya/ui";
import { Button, Icon } from "@duya/ui/primitives";
import { DreamingOnboarding } from "./onboarding.js";
import styles from "./published-files.module.css";

type Port = NonNullable<HostContext["pluginService"]>;
type Overview = {
  version: number;
  revocations: number;
  changes: { kind: "added" | "updated"; version: number; key: string; path: string; value: string;
    previous?: string; sources: { session: string; entry: string }[] }[];
  job?: { enabled: boolean; running: boolean; pending: boolean; outcome?: string; finished?: number; failure?: string; nextCheck?: number };
};

export function DreamingOverview({ scopeName, openScope, openNotes, port, scopeId, revision, locale, openFile, openReview, openSettings, chooseDirectory, onOnboardingChanged, openOnboardingReview }: {
  scopeName?: string; openScope(id: string): void; openNotes(): void; port: Port; scopeId: string; revision: number; locale: string;
  openFile(path: string): void; openReview(): void; openSettings?: () => void;
  chooseDirectory?: () => Promise<string | null>; onOnboardingChanged(): void; openOnboardingReview(scopeId: string): void;
}) {
  const zh = locale.toLowerCase().startsWith("zh");
  const t = (cn: string, en: string) => zh ? cn : en;
  const [result, setResult] = useState<Overview>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let live = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      try {
        const value = await port("overview", { scopeId }) as Overview;
        if (live) { setResult(value); setError(false); }
      } catch {
        if (live) { setResult(undefined); setError(true); }
      } finally { pending = false; }
    };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 15_000);
    return () => { live = false; clearInterval(timer); };
  }, [port, scopeId, revision, refresh]);

  const job = result?.job;
  const status = job?.running ? t("正在整理", "Reflecting")
    : job?.enabled ? t("自动整理已开启", "Automatic reflection is on") : t("自动整理未开启", "Automatic reflection is off");
  const outcome = job?.outcome === "candidate" ? t("生成审核候选", "Candidate generated")
    : job?.outcome === "empty" ? t("没有需要更新的记忆", "No changes needed")
    : job?.outcome === "failed" ? t("整理失败", "Reflection failed")
    : job?.outcome === "rejected" ? t("候选已拒绝", "Candidate rejected") : undefined;
  const date = (ms: number) => new Date(ms).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });

  return <section className={styles.overview} aria-label={t("Dreaming 概览", "Dreaming overview")}>
    <header className={styles.overviewHeader}>
      <div><h1>{t("记忆概览", "Memory overview")}</h1>
        {scopeName && <p>{scopeName}</p>}</div>
      <Button onClick={openNotes}>{t("管理记忆", "Manage memories")}</Button>
    </header>
    <DreamingOnboarding scopeId={scopeId} openScope={openScope} port={port} locale={locale} chooseDirectory={chooseDirectory} onChanged={onOnboardingChanged}
      openReview={openOnboardingReview} openSettings={openSettings} />
    {error ? <div role="alert" className={styles.overviewStatus}>
      <span>{t("无法读取概览。记忆文件仍可从侧栏打开。", "Could not load the overview. You can still open memory files from the sidebar.")}</span>
      <Button onClick={() => setRefresh(n => n + 1)}>{t("重试", "Retry")}</Button>
    </div> : !result ? <p role="status">{t("正在读取记忆概览…", "Loading memory overview…")}</p> : <>
      {job && <div className={styles.overviewStatus}>
        <strong data-running={job?.running || undefined}><i aria-hidden="true" />{status}</strong>
        {job?.finished !== undefined && job.finished !== null && <span title={job.failure ?? undefined}>
          {t("上次", "Last run")} {date(job.finished)}{outcome && " · " + outcome}
        </span>}
        {job?.nextCheck !== undefined && <span>{t("最早下次检查", "Next eligible check")} {date(job.nextCheck)}</span>}
      </div>}
      {job?.pending && <div className={styles.overviewReview}>
        <div><strong>{t("有一份记忆候选待审核", "A memory candidate is ready for review")}</strong>
          <p>{t("批准前不会写入已发布记忆。", "It won’t be published until you approve it.")}</p></div>
        <Button onClick={openReview}>{t("查看候选", "Review candidate")}</Button>
      </div>}
      <section className={styles.overviewChanges} aria-label={t("最近变更", "Recent changes")}>
        <header><h2>{scopeId === "personal" ? t("个人记忆", "Personal memory") : t("最近变更", "Recent changes")}</h2>
          <Button onClick={() => openFile("summary.md")}>{t("打开记忆摘要", "Open memory summary")}</Button>
        </header>
        {result.changes.length ? <ol>{result.changes.map(change => <li key={change.version + ":" + change.key}>
          <details>
            <summary>
              <span className={styles.changeKind} data-kind={change.kind}>{change.kind === "added" ? t("新增", "Added") : t("更新", "Updated")}</span>
              <div><p>{change.value}</p><strong>{/^rule\.[a-f0-9-]{36}$/.test(change.key) ? t("我的规则", "My rule") : change.key}</strong></div>
              <Icon name="chevronDown" />
            </summary>
            <div className={styles.changeDetail}>
              {change.previous !== undefined && <div><strong>{t("修改前", "Before")}</strong><p>{change.previous}</p></div>}
              <div><strong>{change.previous === undefined ? t("新增内容", "Added memory") : t("修改后", "After")}</strong><p>{change.value}</p></div>
              {!!change.sources.length && <div><strong>{t("来源证据", "Source evidence")}</strong><ul>{change.sources.map(ref =>
                <li key={ref.session + "/" + ref.entry}><code>{ref.session} / {ref.entry}</code></li>)}</ul></div>}
              <Button onClick={() => openFile(change.path)}>{t("打开记忆文件", "Open memory file")}</Button>
            </div>
          </details>
        </li>)}</ol> : <p className={styles.overviewEmpty}>{scopeId === "personal" ? t("还没有近期变更。可以在「管理记忆」里添加跨项目使用的个人规则。", "No recent changes. Add a personal rule in Manage memories to use it across projects.") : t("还没有近期发布的记忆。", "No recent published changes.")}</p>}
        {result.revocations > 0 && <p className={styles.overviewEmpty}>{t(
          `已执行 ${result.revocations} 次撤销。已撤销的内容不会在这里显示。`,
          `${result.revocations} revocation event(s). Revoked content isn’t shown here.`)}</p>}
      </section>
    </>}
  </section>;
}
