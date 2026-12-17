import React, { useEffect, useRef, useState } from "react";
import type { HostContext } from "@duya/ui";
import { Button, Icon, Input } from "@duya/ui/primitives";
import styles from "./coordinator.module.css";

type Translate = (en: string, zh: string) => string;
type Pull = { repo: string; number: number; title: string; state: "open" | "draft" | "closed" | "merged";
  url: string; checks?: "failing"; gate?: "review" | "landing" };
type Response = { branch?: string | null; detached?: boolean;
  state: "invalid-link" | "other-repo" | "unavailable" | "local" | "verified"; pull?: Pull };
const urlFor = (pull: Pull) => `https://github.com/${pull.repo}/pull/${pull.number}`;
function verifiedPull(value: unknown): value is Pull {
  if (!value || typeof value !== "object") return false;
  const row = value as Pull;
  return typeof row.repo === "string" && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/iu.test(row.repo) &&
    !/\/\.{1,2}$/u.test(row.repo) && Number.isSafeInteger(row.number) && row.number > 0 &&
    typeof row.title === "string" && row.url === urlFor(row) && ["open", "draft", "closed", "merged"].includes(row.state);
}

export function ProjectThreadGit({ projectId, workerId, service, open, t, onGate }: {
  projectId: string; workerId: string; service: NonNullable<HostContext["pluginService"]>;
  open: HostContext["bridge"]["openExternal"]; t: Translate;
  onGate?: (gate?: { kind: "review" | "landing"; repo: string; number: number }) => void;
}) {
  const key = `duya.coordinator.thread-pull.v1:${projectId}:${workerId}`;
  const [result, setResult] = useState<Response>();
  const [saved, setSaved] = useState(() => { try { return localStorage.getItem(key) ?? ""; } catch { return ""; } });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const serial = useRef(0);
  useEffect(() => {
    const epoch = ++serial.current;
    // Local metadata only. Never send a branch or URL to GitHub on mount.
    void service("coordinator-thread-git", { projectId, workerId }).then(value => {
      if (serial.current === epoch && value) setResult(value as Response);
    }, () => {});
    return () => { serial.current++; };
  }, [service, projectId, workerId]);

  const refresh = async (pullUrl: string) => {
    if (!pullUrl || busy) return;
    const epoch = ++serial.current;
    setBusy(true);
    onGate?.();
    setFailed(false);
    setResult(previous => previous?.pull ? { ...previous, pull: undefined } : previous);
    try {
      const value = await service("coordinator-thread-git", { projectId, workerId, pullUrl }) as Response | undefined;
      if (serial.current !== epoch) return;
      if (!value) { setFailed(true); return; }
      setResult(value);
      if (value.state === "verified" && verifiedPull(value.pull)) {
        if (value.pull.state === "open" && (value.pull.gate === "review" || value.pull.gate === "landing")) {
          onGate?.({ kind: value.pull.gate, repo: value.pull.repo, number: value.pull.number });
        }
        const next = urlFor(value.pull);
        setSaved(next);
        setDraft("");
        try { localStorage.setItem(key, next); } catch { /* The visible result remains usable. */ }
      }
    } catch { if (serial.current === epoch) setFailed(true); }
    finally { if (serial.current === epoch) setBusy(false); }
  };
  if (!result && !saved && !failed) return null;
  const pull = verifiedPull(result?.pull) ? result.pull : undefined;
  const state = pull && ({ open: t("Open", "开放"), draft: t("Draft", "草稿"),
    closed: t("Closed", "已关闭"), merged: t("Merged", "已合并") })[pull.state];
  const error = failed || result?.state === "unavailable" ? t("Status unavailable. Check GitHub access.", "状态暂不可查，请检查 GitHub 连接权限。")
    : result?.state === "other-repo" ? t("This PR is not in the project’s GitHub remotes.", "这个 PR 不在项目配置的 GitHub 仓库里。")
    : result?.state === "invalid-link" ? t("Enter a GitHub pull request URL.", "请输入 GitHub PR 链接。") : null;
  return <details className={styles.workerTools}>
    <summary><Icon name="branch" size="sm" /> {t("Git and pull request", "Git 与 Pull Request")}
      {(pull && ` · #${pull.number} ${state}`) || (result?.branch ? ` · ${result.branch}` : result?.detached ? t(" · detached HEAD", " · 分离 HEAD") : "")}
    </summary>
    {pull && <p><Button type="button" onClick={() => void open(urlFor(pull)).catch(() => {})}>
      {pull.repo} #{pull.number} {pull.title}
    </Button> {pull.checks === "failing" && <span>{t("Checks failing", "检查失败")}</span>}</p>}
    {!pull && saved && <p className={styles.panelMeta}>{t("Saved link · status not checked", "有已关联链接，尚未刷新状态")}</p>}
    {saved && <div className={styles.actions}>
      <Button type="button" disabled={busy} onClick={() => void refresh(saved)}>{t("Refresh PR status", "刷新 PR 状态")}</Button>
      <Button type="button" disabled={busy} onClick={() => {
        onGate?.();
        setSaved(""); setResult(previous => previous ? { ...previous, pull: undefined, state: "local" } : previous);
        try { localStorage.removeItem(key); } catch { /* No persisted link. */ }
      }}>{t("Unlink PR", "取消关联")}</Button>
    </div>}
    <div className={styles.actions}>
      <Input type="url" aria-label={t("GitHub PR URL", "GitHub PR 链接")} maxLength={220} value={draft}
        placeholder="https://github.com/org/repo/pull/1" onChange={event => setDraft(event.target.value)} />
      <Button type="button" disabled={busy || !draft.trim()} onClick={() => void refresh(draft)}>
        {busy ? t("Checking…", "查询中…") : t("Link and check", "关联并查询")}
      </Button>
    </div>
    {error && <p role="alert">{error}</p>}
  </details>;
}
