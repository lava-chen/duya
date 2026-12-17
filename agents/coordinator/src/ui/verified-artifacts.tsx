import React, { useState } from "react";
import type { SessionPort } from "@duya/plugin/session";
import type { CoordinatorSessionProjection } from "../presentation.js";
import { validArtifactPath } from "../artifact-evidence.js";
import styles from "./verified-artifacts.module.css";

type Props = {
  project: CoordinatorSessionProjection;
  client: Pick<SessionPort, "readWorkspaceFile">;
  t: (en: string, zh: string) => string;
};

export function VerifiedArtifacts({ project, client, t }: Props) {
  const [selection, setSelection] = useState<string>();
  const items = Object.values(project.agents).flatMap(agent => (agent.jobs ?? []).flatMap(job => {
    const evidence = job.artifactEvidence;
    if (!evidence || evidence.actorId !== agent.id || evidence.jobId !== job.jobId ||
        (job.status !== "verified" && job.status !== "closed")) return [];
    return evidence.paths.filter(path => validArtifactPath(path) && path.startsWith(evidence.root + "/")).map(path => ({
      key: JSON.stringify([project.actorId, agent.id, job.jobId, evidence.receiptEntryId, path]),
      agent, job, path,
    }));
  })).sort((a, b) => b.job.updatedAtMs - a.job.updatedAtMs);
  if (!items.length) return null;
  const selected = items.find(item => item.key === selection && !item.agent.worktreeCleaned);
  const label = t("Files found at verification", "核验时存在的文件");
  return <section className={styles.files} aria-label={label}>
    <h3>{label}</h3>
    <div className={styles.list}>
      {items.map(({ key, path, agent, job }) => <button key={key} type="button"
        disabled={agent.worktreeCleaned} aria-expanded={key === selected?.key}
        title={agent.label + " · " + job.goal + " · " + path}
        onClick={() => setSelection(key === selection ? undefined : key)}>
        <span>{path.split("/").at(-1)}</span>
        <small>{agent.label} · {agent.worktreeCleaned ? t("Worktree removed", "工作树已清理")
          : job.status === "closed" ? t("Job accepted", "任务已验收") : t("Receipt checked", "已核对回执")}</small>
      </button>)}
    </div>
    {selected && <Preview key={selected.key} actorId={project.actorId} path={selected.path} client={client} t={t} />}
  </section>;
}

// Mount only on explicit selection. Never reuse receipt-time data as content or authority.
// Changing the project/receipt or cleaning the worktree unmounts the old preview.
function Preview({ actorId, path, client, t }: Pick<Props, "client" | "t"> & { actorId: string; path: string }) {
  const [content, setContent] = useState<string | null>();
  React.useEffect(() => {
    let active = true;
    void client.readWorkspaceFile(actorId, path.slice("/workspace/".length)).then(
      text => { if (active) setContent(text); },
      () => { if (active) setContent(null); },
    );
    return () => { active = false; };
  }, [client, actorId, path]);
  return <div className={styles.preview}>
    <code>{path}</code>
    {content === undefined ? <p role="status">{t("Reading current file…", "正在读取当前文件…")}</p>
      : content === null ? <p role="alert">{t("Preview unavailable. Check access, file existence and format (UTF-8, ≤1 MiB).",
        "无法预览，请检查读取权限、文件是否存在及格式（UTF-8，最多 1 MiB）。")}</p>
      : <><p>{t("Current contents, not a verified snapshot.", "当前内容，并非核验时的快照。")}</p><pre>{content}</pre></>}
  </div>;
}
