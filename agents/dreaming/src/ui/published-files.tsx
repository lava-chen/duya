import React, { useEffect, useState } from "react";
import type { HostContext } from "@duya/ui";
import { Button } from "@duya/ui/primitives";
import { SettingsGroup, SettingsRow, SettingsSection } from "@duya/ui/settings";

type Port = NonNullable<HostContext["pluginService"]>;
type Index = { version: number; epoch: number; entries: number; paths: string[]; nextOffset: number | null };

export function PublishedMemoryFiles({ port, scopeId, revision, zh }: {
  port: Port; scopeId: string; revision: number; zh: boolean;
}) {
  const t = (cn: string, en: string) => zh ? cn : en;
  const [refresh, setRefresh] = useState(0);
  const [index, setIndex] = useState<Index>();
  const [selected, setSelected] = useState("summary.md");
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
      setSelected(name => next.paths.includes(name) ? name : (next.paths[0] ?? ""));
    }, (cause: unknown) => { if (live) setError(cause instanceof Error && cause.message.includes("Unknown memory operation") ? "unsupported" : "index"); });
    return () => { live = false; };
  }, [port, scopeId, revision, refresh]);

  const version = index?.version;
  const epoch = index?.epoch;
  useEffect(() => {
    if (version === undefined || epoch === undefined || !selected) return;
    let live = true;
    setFile(undefined);
    setError(undefined);
    void port("published-file", { scopeId, path: selected, version, epoch }).then(result => {
      if (live) setFile(result as NonNullable<typeof file>);
    }, () => { if (live) setError("file"); });
    return () => { live = false; };
  }, [port, scopeId, selected, version, epoch, revision, refresh]);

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

  const groups: [string, (name: string) => boolean][] = [
    [t("启动摘要", "Startup summary"), name => name === "summary.md"],
    [t("主题 Wiki", "Topic Wiki"), name => name.startsWith("wiki/")],
    [t("记忆笔记与规则", "Notes and rules"), name => name.startsWith("notes/") || name === "rules.md"],
    [t("索引与清单", "Index and manifest"), name => name === "MEMORY.md" || name === "MANIFEST.json"],
  ];
  return <SettingsSection title={t("生成文件", "Generated files")}>
    <SettingsGroup>
      <SettingsRow title={t("已发布文件（只读）", "Published files (read only)")}
        description={index && (zh ? `版本 ${index.version}，${index.entries} 条已批准记忆`
          : `Version ${index.version}, ${index.entries} approved entries`)}
        control={<Button onClick={() => setRefresh(n => n + 1)}>{t("刷新", "Refresh")}</Button>} />
      {error && <SettingsRow title={<span role="alert">{error === "index"
        ? t("无法读取文件列表。请确认 Dreaming 已启用，再刷新。", "Could not list files. Ensure Dreaming is enabled and refresh.")
        : error === "unsupported" ? t("当前桌面 Host 不支持记忆文件预览，请更新后重新打开。",
          "The current Desktop Host does not support memory file previews. Reopen after updating.")
        : t("无法预览此版本的文件。文件可能已更新，请刷新。", "Could not preview this version. The file may have changed; refresh to continue.")}</span>} />}
      {!index && !error && <p role="status">{t("正在读取已发布文件…", "Loading published files…")}</p>}
      {index && index.entries === 0 && <SettingsRow title={t("尚未发布记忆", "No published memory yet")}
        description={t("整理产生的候选须经审核，发布后才出现在这个列表。", "Reflection candidates appear here only after approval.")} />}
    </SettingsGroup>
    {index && <div style={{ display: "grid", gridTemplateColumns: "minmax(12rem, 1fr) minmax(0, 2fr)", gap: 16 }}>
      <SettingsGroup>
        {groups.map(([title, match]) => {
          const paths = index.paths.filter(match);
          return <SettingsRow key={title} title={title} description={paths.length ? <div style={{ display: "grid", gap: 4, marginTop: 6 }}>
            {paths.map(path => <Button key={path} title={path} aria-pressed={selected === path}
              style={{ justifyContent: "flex-start", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "block" }}
              onClick={() => setSelected(path)}>{path}</Button>)}
          </div> : t("暂无文件", "No files yet")} />;
        })}
        {index.nextOffset !== null && <SettingsRow title={t("更多文件", "More files")}
          control={<Button disabled={loadingMore} onClick={() => void more()}>{t("加载更多", "Load more")}</Button>} />}
      </SettingsGroup>
      <SettingsGroup>
        <SettingsRow title={selected || t("选一个文件查看", "Select a file to preview")}
          description={file?.path === selected ? <pre aria-label={t("文件内容", "File contents")}
            style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: "8px 0", maxHeight: "64vh", overflow: "auto", userSelect: "text" }}>
            {file.content}</pre> : !error && <span role="status">{t("正在读取文件…", "Loading file…")}</span>} />
      </SettingsGroup>
    </div>}
  </SettingsSection>;
}
