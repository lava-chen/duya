import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { MarkdownView, type HostContext } from "@duya/ui";
import { Button, ListItemLabel, ListRow, ListSectionHeader } from "@duya/ui/primitives";
import styles from "./published-files.module.css";

type Port = NonNullable<HostContext["pluginService"]>;
type Index = { version: number; epoch: number; entries: number; paths: string[]; nextOffset: number | null };

export function PublishedMemoryFiles({ port, scopeId, revision, zh, sidebarMount, overview, initialPath, onOpenFile }: {
  port: Port; scopeId: string; revision: number; zh: boolean; sidebarMount?: HTMLElement;
  overview?: React.ReactNode; initialPath?: string; onOpenFile?: (path: string) => void;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [refresh, setRefresh] = useState(0);
  const [index, setIndex] = useState<Index>();
  const [selected, setSelected] = useState(initialPath ?? "summary.md");
  const [raw, setRaw] = useState(false);
  const [file, setFile] = useState<{ path: string; content: string }>();
  const [error, setError] = useState<"index" | "file" | "unsupported">();
  const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => {
    let live = true;
    setIndex(undefined);
    setFile(undefined);
    setError(undefined);
    setLoadingMore(false);
    void port("published-files", { scopeId }).then(result => {
      if (!live) return;
      const next = result as Index;
      setIndex(next);
      setSelected(name => initialPath ?? (next.paths.includes(name) ? name : (next.paths[0] ?? "")));
    }, (cause: unknown) => { if (live) setError(cause instanceof Error && cause.message.includes("Unknown memory operation") ? "unsupported" : "index"); });
    return () => { live = false; };
  }, [port, scopeId, revision, refresh, initialPath]);

  const version = index?.version;
  const epoch = index?.epoch;
  useEffect(() => {
    if (version === undefined || epoch === undefined || !selected || overview) return;
    let live = true;
    setFile(undefined);
    setError(undefined);
    void port("published-file", { scopeId, path: selected, version, epoch }).then(result => {
      if (live) setFile(result as NonNullable<typeof file>);
    }, () => { if (live) setError("file"); });
    return () => { live = false; };
  }, [port, scopeId, selected, version, epoch, revision, refresh, Boolean(overview)]);

  async function more() {
    if (!index || index.nextOffset === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const offset = index.nextOffset;
      const page = await port("published-files", { scopeId, offset, version: index.version, epoch: index.epoch }) as Index;
      setIndex(previous => previous?.version === page.version && previous.epoch === page.epoch && previous.nextOffset === offset
        ? { ...page, paths: [...previous.paths, ...page.paths] } : previous);
    } catch {
      setFile(undefined); setError("index");
    } finally { setLoadingMore(false); }
  }

  const groups: { title: string; description: string; match: (name: string) => boolean }[] = [
    { title: t("启动摘要", "Startup summary"), description: t("授权的新会话会先看到这一层。", "The first layer an authorized new session can see."), match: name => name === "summary.md" },
    { title: t("主题 Wiki", "Topic Wiki"), description: t("按主题汇总的项目知识。", "Project knowledge organized by topic."), match: name => name.startsWith("wiki/") },
    { title: t("记忆笔记与规则", "Notes and rules"), description: t("可追溯的约定、踩坑记录、阶段状态与用户规则。", "Traceable conventions, pitfalls, statuses and user rules."), match: name => name.startsWith("notes/") || name === "rules.md" },
    { title: t("索引与清单", "Index and manifest"), description: t("完整目录、发布版本与文件校验信息。", "Full index, published version and file checksums."), match: name => name === "MEMORY.md" || name === "MANIFEST.json" },
  ];
  const group=groups.find(item=>item.match(selected));
  const visibleFile=file?.path===selected?file:undefined;
  const canRender=selected.endsWith(".md");
  // Remove only the generated metadata header. Keep the original unchanged in source view.
  const markdown=visibleFile?.content.replace(/^<!-- READ-ONLY MATERIALIZED VIEW [^\n]* -->\r?\n/, "");
  const navigation=index && <nav className={sidebarMount ? styles.hostSidebar : styles.sidebar} aria-label={t("记忆文件导航", "Memory files navigation")}>
        {groups.map(({ title, description, match }) => {
          const paths=index.paths.filter(match);
          return <section key={title} className={styles.layer} aria-label={title}>
            <ListSectionHeader><span title={description}>{title}</span></ListSectionHeader>
            {paths.length ? <ul>{paths.map(path => <li key={path}><ListRow selected={!overview && selected === path}>
              <button type="button" title={path} className={styles.railButton}
                aria-pressed={!overview && selected === path} onClick={() => {
                  if (overview) onOpenFile?.(path);
                  else { setSelected(path); setRaw(false); }
                }}>
                <ListItemLabel icon={path.endsWith(".md") ? "files" : "file"}>{path.split("/").at(-1)}</ListItemLabel>
              </button>
            </ListRow></li>)}</ul> : <p className={styles.empty}>{index.nextOffset === null
              ? t("暂无文件", "No files yet") : t("已加载列表中暂无文件", "No files in the loaded list")}</p>}
          </section>;
        })}
        {index.nextOffset !== null && <Button disabled={loadingMore} onClick={() => void more()}>{t("加载更多", "Load more")}</Button>}
  </nav>;
  if (overview) return <>
    {sidebarMount && navigation ? createPortal(navigation, sidebarMount) : null}
    {overview}
  </>;
  return <section className={styles.browser} data-hosted={!!sidebarMount} aria-label={t("生成文件", "Generated files")}>
    <header className={styles.toolbar}>
      <div><h1>{t("已发布文件", "Published files")}</h1>
        <div className={styles.meta}>{index
          ? t(`版本 ${index.version} · ${index.entries} 条已批准记忆`, `Version ${index.version} · ${index.entries} approved entries`)
          : t("只读视图", "Read-only view")}</div>
      </div>
      <Button onClick={() => setRefresh(n => n + 1)}>{t("刷新", "Refresh")}</Button>
    </header>
    {error && <p className={styles.notice} role="alert">{error === "index"
      ? t("无法读取文件列表。请确认 Dreaming 已启用，再刷新。", "Could not list files. Ensure Dreaming is enabled and refresh.")
      : error === "unsupported" ? t("当前桌面 Host 不支持记忆文件预览，请更新后重新打开。",
        "The current Desktop Host does not support memory file previews. Reopen after updating.")
      : t("无法预览此版本的文件。文件可能已更新，请刷新。", "Could not preview this version. The file may have changed; refresh to continue.")}</p>}
    {!index && !error && <p className={styles.notice} role="status">{t("正在读取已发布文件…", "Loading published files…")}</p>}
    {index && index.entries === 0 && <p className={styles.notice}>
      {t("尚未发布记忆。待审核的候选发布后，才会出现在这里。", "No published memory yet. Candidates appear here after approval.")}
    </p>}
    {index && <div className={sidebarMount ? undefined : styles.layout}>
      {sidebarMount ? createPortal(navigation, sidebarMount) : navigation}
      <div className={styles.document}>
        <header className={styles.documentHeader}>
          <div className={styles.location}>
            <div className={styles.meta}>{group?.title} · {t("只读", "Read only")}</div>
            <h2>{selected || t("选一个文件查看", "Select a file to preview")}</h2>
          </div>
          {visibleFile && canRender && <Button aria-pressed={raw}
            onClick={() => setRaw(previous => !previous)}>{raw ? t("预览", "Preview") : t("查看源码", "View source")}</Button>}
        </header>
        {visibleFile ? <div role="region" aria-label={t("文件内容", "File contents")} className={styles.reader} tabIndex={0}>
          {canRender && !raw ? <MarkdownView source={markdown ?? ""} inert /> : <pre>{visibleFile.content}</pre>}
        </div> : !error && <p className={styles.notice} role="status">{t("正在读取文件…", "Loading file…")}</p>}
      </div>
    </div>}
  </section>;
}
