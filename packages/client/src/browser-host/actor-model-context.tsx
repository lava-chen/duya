import React, { useMemo, useState, type ReactNode } from "react";
import type { StateEntryRecord } from "@duya-ai/protocol";

const contentKind = "coding.context_content";
const versionKind = "coding.context_version";
const noticeKind = "coding.runtime_context";
const requestKind = "coding.model_request";
const responseKind = "coding.model_response";
const contextKinds = new Set([contentKind, versionKind, noticeKind, requestKind, responseKind]);

export function isModelContextEntry(entry: StateEntryRecord): boolean {
  return contextKinds.has(entry.kind);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function Expand({ label, render }: { label: ReactNode; render: () => ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{label}</summary>
    {open ? render() : null}
  </details>;
}

function references(values: unknown): string[] {
  return (Array.isArray(values) ? values : [values]).filter((item): item is string => typeof item === "string");
}

function contextIndex(entries: readonly StateEntryRecord[]) {
  const content = new Map<string, string>();
  const responses = new Map<string, Record<string, unknown>>();
  const rows: StateEntryRecord[] = [];
  const byId = new Map<string, StateEntryRecord>();
  for (const entry of entries) {
    const data = record(entry.data);
    byId.set(entry.entry_id, entry);
    if (entry.kind === contentKind && typeof data.hash === "string" && typeof data.json === "string") {
      content.set(data.hash, data.json);
    } else if (entry.kind === responseKind || entry.kind === "conversation.assistant_turn") {
      const request = data.modelRequestId ?? data.requestId;
      if (typeof request === "string") responses.set(request, data);
    } else if (entry.kind === versionKind || entry.kind === noticeKind || entry.kind === requestKind) {
      rows.push(entry);
    }
  }
  return { content, responses, rows: rows.reverse(), byId };
}

export function ActorModelContext({ entries, zh }: { entries: readonly StateEntryRecord[]; zh: boolean }) {
  const { content, responses, rows, byId } = useMemo(() => contextIndex(entries), [entries]);
  if (!rows.length) return null;
  const missing = zh ? "上下文片段不可用" : "Context fragment unavailable";
  const format = (value: unknown) => <pre>{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre>;
  const read = (hash: string): unknown => {
    const value = content.get(hash);
    try { return value === undefined ? undefined : JSON.parse(value); }
    catch { return undefined; }
  };
  const inspectContent = (refs: string[]) => refs.map((hash, index) =>
    <Expand key={`${hash}:${index}`} label={<code>{hash}</code>} render={() => {
      const value = read(hash);
      return value === undefined ? <p>{missing}</p> : format(value);
    }} />);
  const inspectMessages = (refs: string[]) => refs.map((hash, index) =>
    <Expand key={`${hash}:${index}`} label={`${zh ? "消息组" : "Message group"} ${index + 1}`} render={() => {
      const group = read(hash);
      if (!Array.isArray(group)) return <p>{missing}</p>;
      return group.map((value, messageIndex) => {
        const message = record(value);
        const envelope = record(typeof message.envelope === "string" ? read(message.envelope) : undefined);
        const blocks = Array.isArray(message.content) ? message.content as unknown[] : [];
        return <Expand key={messageIndex} label={`${messageIndex + 1} · ${String(envelope.role ?? "")}`} render={() =>
          blocks.map((block, blockIndex) => {
            if (typeof block === "string") return <React.Fragment key={blockIndex}>{inspectContent([block])}</React.Fragment>;
            const source = record(block);
            const sourceEntry = typeof source.entryId === "string" ? byId.get(source.entryId) : undefined;
            const original = record(sourceEntry?.data).content;
            const data = Array.isArray(original) && typeof source.blockIndex === "number" ? original[source.blockIndex] : undefined;
            return <Expand key={blockIndex} label={`Entry ${String(source.entryId)}`}
              render={() => data === undefined ? <p>{missing}</p> : format(data)} />;
          })} />;
      });
    }} />);
  return <Expand label={zh ? "模型上下文" : "Model context"} render={() =>
    <ol className="duya-diagnostics-log">{rows.map(entry => {
      const data = record(entry.data);
      const request = entry.kind === requestKind;
      const version = entry.kind === versionKind;
      const parts = record(data.parts);
      const estimates = record(data.estimates);
      const response = responses.get(entry.entry_id);
      const sections = [
        { label: zh ? "系统提示词" : "System instructions", refs: references(parts.system) },
        { label: zh ? "工具定义" : "Tools", refs: references(parts.tools) },
        { label: zh ? "模型参数" : "Model parameters", refs: references(parts.parameters) },
      ];
      return <li key={entry.entry_id}>
        <Expand label={request
          ? `#${entry.entry_seq} · ${String(data.profile)} · ${String(data.purpose)} · ${Number(estimates.inputTokens ?? 0).toLocaleString()} ${zh ? "估算 token" : "estimated tokens"}`
          : `#${entry.entry_seq} · ${version ? zh ? "上下文版本" : "Context version" : zh ? "运行时上下文" : "Runtime context"}`}
        render={() => <>
          {request ? <>
            <dl>
              <dt>{zh ? "本地估算" : "Local estimates"}</dt>
              <dd>{format(estimates)}</dd>
              <dt>{zh ? "Provider 实际用量" : "Provider-reported usage"}</dt>
              <dd>{response?.usage ? format(response.usage) : <p>{typeof response?.code === "string" ? response.code
                : zh ? "暂无用量记录" : "No usage recorded"}</p>}</dd>
            </dl>
            <Expand label={zh ? "消息" : "Messages"} render={() => inspectMessages(references(parts.messageGroups))} />
            {sections.map(({ label, refs }) => refs.length
              ? <Expand key={label} label={label} render={() => inspectContent(refs)} /> : null)}
          </> : null}
          {version ? <>
            <Expand label={zh ? "基础指令" : "Base instructions"} render={() => inspectContent(references(data.base))} />
            {Object.entries(record(data.sources)).map(([source, value]) =>
              <Expand key={source} label={source} render={() => inspectContent(references(value))} />)}
          </> : null}
          <Expand label={zh ? "Entry 数据" : "Entry data"} render={() => format(data)} />
        </>} />
      </li>;
    })}</ol>} />;
}
