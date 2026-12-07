import React, { useId, useLayoutEffect, useRef, useState } from "react";
import type { UiMarkdownService } from "../../extensions/types";
import { useUiLocale } from "../../workbench/runtime/locale";
import styles from "./user-message-text.module.css";

export function UserMessageText({ source, markdown }: { source: string; markdown: UiMarkdownService }) {
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const id = useId();
  const zh = useUiLocale().toLowerCase().startsWith("zh");

  useLayoutEffect(() => {
    const box = viewport.current;
    const body = content.current;
    if (!box || !body) return;
    const measure = () => setOverflow(box.scrollHeight > box.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(body);
    return () => observer.disconnect();
  }, [expanded, source]);

  return <>
    <div id={id} ref={viewport} className={styles.viewport} data-expanded={expanded}
      data-overflow={overflow} tabIndex={overflow ? 0 : undefined}
      role={overflow ? "region" : undefined} aria-label={overflow ? (zh ? "用户消息正文" : "User message text") : undefined}>
      <div ref={content} className={styles.content}>{markdown.render({ source, streaming: false })}</div>
    </div>
    {(overflow || expanded) && <button type="button" className={styles.toggle} aria-expanded={expanded} aria-controls={id}
      onClick={() => {
        if (expanded && viewport.current) viewport.current.scrollTop = 0;
        setExpanded(!expanded);
      }}>{zh ? (expanded ? "收起" : "展开") : (expanded ? "Show less" : "Show more")}</button>}
  </>;
}
