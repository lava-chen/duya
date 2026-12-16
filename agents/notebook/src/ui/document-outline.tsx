import { markdownLanguage } from "@codemirror/lang-markdown";
import React, { useId, useRef, useState } from "react";
import { findMarkdownProtectedRanges, markdownFrontMatterLength } from "../engine/doc-state-mirror.js";
import styles from "./notebook.module.css";

export type Heading = { level: number; text: string; line: number };

export function markdownOutline(source: string): Heading[] {
  if (source.length > 200_000) return [];
  const front = markdownFrontMatterLength(source);
  const displayMath = findMarkdownProtectedRanges(source, { includePlainLiterals: false })
    .filter(span => source.startsWith("$$", span.from));
  const starts = [0, ...Array.from(source.matchAll(/\r\n|\n|\r/g), match => match.index + match[0].length)];
  const headings: Heading[] = [];
  markdownLanguage.parser.parse(source).iterate({
    enter(node) {
      const heading = /^(ATX|Setext)Heading([1-6])$/.exec(node.name);
      if (!heading || node.from < front || displayMath.some(range => range.from <= node.from && node.from < range.to)) return;
      const markers = node.node.getChildren("HeaderMark");
      let from = node.from;
      let to = node.to;
      if (heading[1] === "ATX") {
        from = markers[0]?.to ?? from;
        if (markers.length > 1) to = markers.at(-1)!.from;
      } else {
        to = markers.at(-1)?.from ?? to;
      }
      const text = source.slice(from, to).replace(/!?\[([^\]\n]+)\]\([^\n()]+\)/g, "$1")
        .replace(/`([^`]+)`/g, "$1").replace(/\*{1,3}([^*\r\n]+)\*{1,3}/g, "$1").trim().replace(/\s+/g, " ");
      if (text) {
        let lo = 0, hi = starts.length;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >>> 1;
          if (starts[mid] <= node.from) lo = mid;
          else hi = mid;
        }
        headings.push({ level: Number(heading[2]), text, line: lo + 1 });
      }
      return false;
    },
  });
  return headings;
}

export function DocumentOutline({ headings, active, jump, zh }: {
  headings: readonly Heading[]; active?: number; jump(heading: Heading, index: number): void; zh: boolean;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  if (!headings.length) return null;
  const marks = Math.min(10, headings.length);
  const activeIndex = Math.max(0, headings.findIndex(heading => heading.line === active));
  const activeMark = Math.floor(activeIndex * marks / headings.length);
  const markLevels = Array.from({ length: marks }, (_, i) =>
    headings[Math.min(headings.length - 1, Math.floor(i * headings.length / marks))]?.level ?? 1);
  return <nav className={styles.outline} aria-label={zh ? "文档目录" : "Document outline"}
    onMouseEnter={() => setOpen(true)}
    onMouseLeave={event => {
      if (!event.currentTarget.contains(document.activeElement)) setOpen(false);
    }}
    onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !open) return;
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }}>
    <button type="button" ref={trigger} className={styles.outlineTrigger}
      aria-label={zh ? "查看文档目录" : "Show document outline"} aria-expanded={open} aria-controls={id}
      onClick={event => { if (event.detail === 0) setOpen(value => !value); else setOpen(true); }}>
      {Array.from({ length: marks }, (_, i) => (
        <span key={i} aria-hidden="true" data-active={i === activeMark} data-level={markLevels[i]} />
      ))}
    </button>
    <ol className={styles.outlineCard} id={id} hidden={!open}>
      {headings.map((heading, index) => <li key={heading.line} style={{ "--outline-depth": Math.max(0, heading.level - 1) } as React.CSSProperties}>
        <button type="button" title={heading.text} aria-current={active === heading.line ? "location" : undefined}
          onClick={() => { jump(heading, index); setOpen(false); trigger.current?.focus({ preventScroll: true }); }}>{heading.text}</button>
      </li>)}
    </ol>
  </nav>;
}
