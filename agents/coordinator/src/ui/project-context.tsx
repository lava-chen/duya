import React, { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { MarkdownView } from "@duya/ui/agent";
import { Icon, IconButton, Input } from "@duya/ui/primitives";
import { TabBar } from "@duya/ui/workspace";
import styles from "./project-context.module.css";

type Document = readonly [path: string, body: string];
type Labels = (en: string, zh: string) => string;

const limit = 4;
const pinKey = (projectId: string) => `duya.coordinator.view-pins.v1:${projectId}`;
const docTab = (path: string) => `doc:${encodeURIComponent(path)}`;
const labelFor = (path: string) => path.split("/").at(-1) ?? path;

function loadPins(projectId: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(pinKey(projectId)) ?? "[]");
    return Array.isArray(value)
      ? [...new Set(value.filter((path): path is string => typeof path === "string"))].slice(0, limit)
      : [];
  } catch { return []; }
}

export function ProjectContext({ projectId, documents, children, onClose, t, onAdd, userDocuments, revealPath, onRevealed, artifacts, memory }: {
  projectId: string;
  documents: readonly Document[];
  children: (query: string) => ReactNode;
  onClose?: () => void;
  onAdd?: () => void;
  userDocuments?: readonly string[];
  revealPath?: string;
  onRevealed?: () => void;
  artifacts?: ReactNode;
  memory?: ReactNode;
  t: Labels;
}) {
  const [selected, setSelected] = useState("threads");
  const [query, setQuery] = useState("");
  const [preview, setPreview] = useState<string>();
  const [pins, setPins] = useState(() => loadPins(projectId));
  const id = useId();
  const toolbar = useRef<HTMLDivElement>(null);
  const projectDocuments = new Map(documents);
  useEffect(() => {
    if (!revealPath) return;
    setPreview(revealPath);
    setSelected("context");
    onRevealed?.();
  }, [revealPath, onRevealed]);
  // Local layout preferences never grant access to a missing document.
  const currentPins = pins.filter(path => projectDocuments.has(path));
  const pinnedPath = currentPins.find(path => docTab(path) === selected);
  const current = pinnedPath || selected === "context" ? selected : "threads";
  useEffect(() => {
    if (pinnedPath) toolbar.current?.querySelector('[role="tab"][aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [pinnedPath]);
  const previewPath = pinnedPath ?? (preview && projectDocuments.has(preview) ? preview : undefined);
  const savePins = (next: string[]) => {
    setPins(next);
    try { localStorage.setItem(pinKey(projectId), JSON.stringify(next)); } catch { /* The current view still works. */ }
  };
  const heading = (icon: "chat" | "files" | "pin", title: string, fullTitle?: string) =>
    <span className={styles.tabLabel} title={fullTitle}><Icon name={icon} size="sm" /><span>{title}</span></span>;
  const tabs = [
    { id: "threads", label: heading("chat", t("Threads", "线程")), panelId: id },
    { id: "context", label: heading("files", t("Context", "资料")), panelId: id },
    ...currentPins.map(path => ({ id: docTab(path), label: heading("pin", labelFor(path), path), panelId: id })),
  ];

  return <div className={styles.context}>
    <div className={styles.toolbar} ref={toolbar}>
      <TabBar label={t("Project views", "项目视图")} items={tabs} selected={current} onSelect={setSelected} />
      {current === "context" && onAdd && <IconButton icon="plus" label={t("Add project material", "添加项目资料")} onClick={onAdd} />}
      {onClose && <IconButton icon="panelRight" label={t("Close overview", "关闭概览")} onClick={onClose} />}
    </div>
    <div id={id} role="tabpanel" aria-label={current === "threads" ? t("Threads", "线程") : pinnedPath ?? t("Context", "资料")}>
      {current === "threads" ? <>
        <div className={styles.search}>
          <Icon name="search" size="sm" />
          <Input type="search" aria-label={t("Search threads", "搜索线程")} placeholder={t("Search threads", "搜索线程")}
            value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        {!query.trim() && documents.length > 0 && <section className={styles.documentStrip} aria-label={t("Project documents", "项目文档")}>
          <button type="button" className={styles.stripLabel} onClick={() => setSelected("context")}>
            {t("Project documents", "项目文档")} <Icon name="chevron" size="sm" />
          </button>
          <div className={styles.cards}>
            {documents.slice(-6).reverse().map(([path, body]) => <button type="button" key={path} title={path}
              onClick={() => { setPreview(path); setSelected("context"); }}>
              <div className={styles.cardPreview} aria-hidden="true">{body.trim().slice(0, 140)}</div>
              <span className={styles.cardTitle}><Icon name="files" size="sm" /> <span>{labelFor(path)}</span></span>
            </button>)}
          </div>
        </section>}
        {!query.trim() && artifacts}
        {children(query.trim())}
      </> : <>
        {!pinnedPath && memory}
        {!pinnedPath && (documents.length ? <ul className={styles.rows}>
          {documents.map(([path]) => <li key={path}>
            <button type="button" title={path} aria-pressed={previewPath === path} onClick={() => setPreview(path)}>
              <Icon name="files" size="sm" /><span>{userDocuments?.includes(path) ? labelFor(path) : path}</span>
              {userDocuments?.includes(path) && <small>{t("User input", "用户资料")}</small>}
            </button>
          </li>)}
        </ul> : <p className={styles.empty}>{t("No project documents yet.", "还没有项目文档。")}</p>)}
        {previewPath && <article className={styles.document}>
          <header>
            <strong title={previewPath}>{labelFor(previewPath)}</strong>
            {currentPins.includes(previewPath)
              ? <IconButton icon="pin" label={t("Unpin document", "取消固定文档")} aria-pressed="true"
                  onClick={() => { savePins(currentPins.filter(path => path !== previewPath)); setPreview(previewPath); setSelected("context"); }} />
              : <IconButton icon="pin" label={currentPins.length >= limit ? t("Up to 4 pinned documents", "最多固定 4 个文档") : t("Pin document", "固定文档")}
                  disabled={currentPins.length >= limit}
                  onClick={() => { savePins([...currentPins, previewPath]); setSelected(docTab(previewPath)); }} />}
          </header>
          <div className={styles.body}><MarkdownView inert source={projectDocuments.get(previewPath) ?? ""} /></div>
        </article>}
        {!pinnedPath && artifacts}
      </>}
    </div>
  </div>;
}
