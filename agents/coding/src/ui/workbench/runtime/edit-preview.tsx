import React from "react";
import { changedSpan } from "../../diff-text";
import styles from "./tool-groups.module.css";

function previewSingle(input: Record<string, unknown> | undefined) {
  if (typeof input?.oldText !== "string" || typeof input.newText !== "string"
    || input.oldText === input.newText || input.oldText.length + input.newText.length > 128_000) return;
  const lines = (text: string) => text ? text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  const old = lines(input.oldText);
  const next = lines(input.newText);
  let first = 0;
  while (first < old.length && first < next.length && old[first] === next[first]) first++;
  let suffix = 0;
  while (suffix < old.length - first && suffix < next.length - first
    && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  const left = old.slice(first, old.length - suffix);
  const right = next.slice(first, next.length - suffix);
  if (!left.length && !right.length) return;

  // Bound the work done while a tool stream is parsed. For oversized snippets,
  // show the replacement as a block and omit potentially misleading totals.
  const exact = left.length <= 240 && right.length <= 240;
  const changes: Array<{ type: "context" | "add" | "remove"; value: string; line: number; peer?: string }> = [];
  const push = (type: "context" | "add" | "remove", value: string, line: number, peer?: string) =>
    changes.push({ type, value, line, peer });
  for (let n = Math.max(0, first - 3); n < first; n++) push("context", old[n], n + 1);
  let additions = 0, removals = 0;
  const replace = (i: number, endI: number, j: number, endJ: number) => {
    removals += endI - i;
    additions += endJ - j;
    for (let k = i; k < endI; k++) push("remove", left[k], first + k + 1, j + k - i < endJ ? right[j + k - i] : undefined);
    for (let k = j; k < endJ; k++) push("add", right[k], first + k + 1, i + k - j < endI ? left[i + k - j] : undefined);
  };
  if (exact) {
    const table = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1));
    for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--) {
      table[i][j] = left[i] === right[j] ? 1 + table[i + 1][j + 1] : Math.max(table[i + 1][j], table[i][j + 1]);
    }
    let i = 0, j = 0, startI = 0, startJ = 0;
    while (i < left.length && j < right.length) {
      if (left[i] === right[j]) {
        replace(startI, i, startJ, j);
        push("context", right[j], first + j + 1);
        startI = ++i; startJ = ++j;
      } else if (table[i + 1][j] >= table[i][j + 1]) i++;
      else j++;
    }
    replace(startI, left.length, startJ, right.length);
  } else replace(0, left.length, 0, right.length);
  for (let n = next.length - suffix; n < Math.min(next.length, next.length - suffix + 3); n++) {
    push("context", next[n], n + 1);
  }
  return { changes, additions, removals, exact, written: undefined as number | undefined };
}

type SinglePreview = NonNullable<ReturnType<typeof previewSingle>>;
type Preview = SinglePreview & {hunks?: Array<{number:number;changes:SinglePreview["changes"]}>};

export function editPreview(input: Record<string,unknown> | undefined): Preview | undefined {
  if (!Array.isArray(input?.edits)) return previewSingle(input);
  if (input.edits.length < 1 || input.edits.length > 16) return;
  const hunks: NonNullable<Preview["hunks"]> = [];
  let additions=0,removals=0,exact=true,snippetChars=0;
  for (const [i,entry] of input.edits.entries()) {
    if (!entry || typeof entry.oldText!=="string" || typeof entry.newText!=="string") return;
    snippetChars+=entry.oldText.length+entry.newText.length;
    if(snippetChars>128_000) return;
    const preview=previewSingle(entry);
    if(!preview) continue;
    hunks.push({number:i+1,changes:preview.changes});
    additions+=preview.additions;
    removals+=preview.removals;
    exact&&=preview.exact;
  }
  if(!hunks.length) return;
  return {hunks,changes:hunks.flatMap(h=>h.changes),additions,removals,exact,written:undefined};
}

export function writePreview(data: unknown): Preview | undefined {
  if (typeof data !== "string") return;
  const lines = data ? data.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n") : [];
  return {
    written: lines.length,
    additions: lines.length,
    removals: 0,
    exact: true,
    changes: lines.slice(0, 181).map((value, index) => ({ type: "add", value, line: index + 1 })),
  };
}

export function EditCounts({ additions, removals, hint }: Pick<Preview, "additions" | "removals"> & { hint?: string }) {
  return <span className={styles.editCounts} title={hint}>
    {additions > 0 && <span data-change="add">+{additions}</span>}
    {removals > 0 && <span data-change="remove">−{removals}</span>}
  </span>;
}

export function EditPreview({ preview, path, open, zh, write }: {
  preview: Preview; path?: string; open?: () => void; zh: boolean; write?: boolean;
}) {
  function line(value: string, n: number, type: "context" | "add" | "remove", other?: string) {
    const diff = other === undefined ? null : changedSpan(value, other);
    return <div className={styles.editLine} data-change={type} key={`${type}:${n}`}>
      <span className={styles.editNumber} aria-hidden="true">{n}</span>
      <span aria-hidden="true">{type === "add" ? "+" : type === "remove" ? "−" : ""}</span>
      <code>{diff ? <>{diff[0]}<mark>{diff[1]}</mark>{diff[2]}</> : value}</code>
    </div>;
  }
  const maxLines = 180;
  let budget=maxLines;
  return <div className={styles.editPreview}>
    {path && (open
      ? <button type="button" className={styles.fileLink} onClick={open} title={path}>{path}</button>
      : <div className={styles.editPath} title={path}>{path}</div>)}
    <div className={styles.editDiff} role="region" tabIndex={0}
      aria-label={write ? (zh ? "写入内容" : "Written content") : (zh ? "编辑差异（片段行号）" : "Edit diff (snippet line numbers)")}>
      {preview.hunks ? preview.hunks.map(hunk=>{
        if(budget<=0) return null;
        const rows=hunk.changes.slice(0,budget);
        budget-=rows.length;
        return <React.Fragment key={hunk.number}>
          <div className={styles.editPath}>{zh ? `第 ${hunk.number} 处改动` : `Edit ${hunk.number}`}</div>
          {rows.map(({value,line:number,type,peer},i)=>
            <React.Fragment key={i}>{line(value,number,type,peer)}</React.Fragment>)}
        </React.Fragment>;
      }) : preview.changes.slice(0,maxLines).map(({value,line:number,type,peer},i)=>
        <React.Fragment key={i}>{line(value,number,type,peer)}</React.Fragment>)}
    </div>
    {(!preview.exact || preview.changes.length > maxLines) &&
      <div className={styles.editPath}>{write ? (zh ? "仅显示部分内容" : "Showing partial content") : (zh ? "仅显示部分变更" : "Showing a partial diff")}</div>}
  </div>;
}
