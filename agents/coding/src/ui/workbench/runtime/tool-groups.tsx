import { displayViewImageResult, VIEW_IMAGE_TOOL, viewImageReceipt } from "../../../presentation/index.js";
import React, { useState } from "react";
import { AnsiOutput, CodeBlock, ToolTimelineGroup, ToolTimelineItem } from "@duya/ui/agent";
import { Disclosure } from "@duya/ui/primitives";
import type { SessionMcpTarget } from "@duya/plugin/session";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { isCodingModelContextEntryKind, isConversationEntryData, type ConversationToolResultEntry } from "../../../protocol.js";
import type { EphemeralCallState } from "../../../presentation/projection";
import type { UiRenderContext } from "../../extensions/rendering";
import styles from "./tool-groups.module.css";
import { EditCounts, EditPreview, editPreview, writePreview } from "./edit-preview";
import { SubagentNameLink } from "../../subagent-name-link";
import { workspaceFilePath } from "../workspace-file-path";
import { useViewImageUrls, ViewImageBody, ViewImageLightbox, ViewImageThumb, type ToolImageItem } from "./view-image-preview";

type ToolRow = {
  key: string;
  name: string;
  input?: Record<string, unknown>;
  result?: ConversationToolResultEntry;
  mcpTarget?: SessionMcpTarget;
  effectKey?: string;
};

type DurableSegment =
  | { kind: "entry"; entry: StateEntryRecord; key: string; reasoning?: boolean }
  | { kind: "tools"; key: string; rows: ToolRow[] };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(data: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  return keys.map(key => data?.[key]).find((value): value is string => typeof value === "string" && value.length > 0);
}

const MCP_META_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  tool_search: ["查找 MCP 工具", "Find MCP tools"],
  mcp_list_resources: ["列出 MCP 资源", "List MCP resources"],
  mcp_read_resource: ["读取 MCP 资源", "Read MCP resource"],
  mcp_list_prompts: ["列出 MCP 提示词", "List MCP prompts"],
  mcp_get_prompt: ["读取 MCP 提示词", "Read MCP prompt"],
};

function isMcp(row: ToolRow) {
  return row.name.startsWith("mcp__") || row.name === "call_capability" || Object.hasOwn(MCP_META_LABELS, row.name);
}

function mcpIdentity(row: ToolRow) {
  const direct = /^mcp__(.+?)__(.+)$/.exec(row.name);
  const persisted = record(row.result?.mcpTarget);
  const server = text(persisted, "server"), tool = text(persisted, "tool");
  return server && tool ? { server, tool }
    : row.mcpTarget ?? (direct && !/_[0-9a-f]{8}$/u.test(row.name) ? { server: direct[1], tool: direct[2] } : undefined);
}

function mcpTargetIndex(result?: ConversationToolResultEntry) {
  const matches = result?.ok && result.toolName === "tool_search" ? record(result.output)?.matched : undefined;
  return Array.isArray(matches) ? matches.flatMap(value => {
    const match = record(value);
    const ref = text(match, "tool_ref"), server = text(match, "namespace"), tool = text(match, "name");
    return ref && server && tool ? [[ref, { server, tool }] as const] : [];
  }) : [];
}

// Pair each tool call with its committed result without moving the surrounding
// prose. A call followed by a result stays one row even if the result arrives later.
export function groupCodingTools(entries: readonly StateEntryRecord[]): DurableSegment[] {
  const segments: DurableSegment[] = [];
  let run: ToolRow[] | undefined;
  const awaiting = new Map<string, ToolRow[]>();
  const discovered = new Map<string, NonNullable<ToolRow["mcpTarget"]>>();
  const appendTool = (row: ToolRow) => {
    if (row.name === "call_capability") row.mcpTarget = discovered.get(text(row.input, "tool_ref") ?? "");
    if (!run) {
      run = [];
      segments.push({ kind: "tools", key: row.key, rows: run });
    }
    run.push(row);
  };
  const plain = (entry: StateEntryRecord, key = entry.entry_id) => {
    run = undefined;
    segments.push({ kind: "entry", key, entry });
  };
  for (const entry of entries) {
    if (isCodingModelContextEntryKind(entry.kind) || entry.kind === "coding.skill_catalog_window" ||
        entry.kind.startsWith("codemode.") || entry.kind === "interaction.requested" || entry.kind === "interaction.resolved") continue;
    if (entry.kind === "artifacts.item" && record(entry.data)?.artifactKind === "file") continue;
    const data = entry.data;
    if (!isConversationEntryData(data) || entry.kind !== data.kind) {
      // Internal metadata must not fragment consecutive operations or appear in chat.
      if (entry.kind !== "common.commands" && entry.kind !== "coding.turn_state" && entry.kind !== "coding.inbox.item" && entry.kind !== "coding.model_profile" && entry.kind !== "coding.runtime_context" && entry.kind !== "coding.permission_state") plain(entry);
      continue;
    }
    if (data.kind === "conversation.assistant_turn" && Array.isArray(data.content)) {
      const turn = record(entry.data);
      for (const [index, block] of data.content.entries()) {
        if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          const row = { key: typeof turn?.sourceCallId === "string" ? `${turn.sourceCallId}:${block.id}` : `${entry.entry_id}:call:${index}`, name: block.name, input: record(block.input) };
          if (isMcp(row)) row.effectKey = `tool:${entry.entry_id}:${block.id}`;
          appendTool(row);
          const queued = awaiting.get(block.id) ?? [];
          queued.push(row);
          awaiting.set(block.id, queued);
        } else if ((block?.type === "text" && typeof block.text === "string" && block.text.trim()) || (block?.type === "thinking" && typeof block.text === "string" && block.text)) {
          const key = `${entry.entry_id}:block:${index}`;
          const part = { ...entry, data: { ...turn, content: [block] } as unknown as StateEntryRecord["data"] };
          // Keep reasoning inspectable, but only visible prose ends an assistant tool run.
          if (block.type === "text") plain(part, key);
          else segments.push({ kind: "entry", key, entry: part, reasoning: true });
        }
      }
    } else if (data.kind === "conversation.tool_result"
      && typeof data.toolCallId === "string" && typeof data.toolName === "string") {
      for (const [ref, target] of mcpTargetIndex(data)) discovered.set(ref, target);
      const queued = awaiting.get(data.toolCallId);
      const match = queued?.shift();
      if (queued && !queued.length) awaiting.delete(data.toolCallId);
      if (match) match.result = data;
      else appendTool({ key: entry.entry_id, name: data.toolName, result: data });
    } else {
      if (data.kind === "conversation.user_msg" && !data.isSteer) awaiting.clear();
      plain(entry);
    }
  }
  // A successful delivery is already available through Outputs and its reply
  // reference. Keep in-flight and failed calls visible.
  return segments.flatMap((segment): DurableSegment[] => {
    if (segment.kind !== "tools") return [segment];
    const rows = segment.rows.filter(row => row.name !== "deliver_file" || row.result?.ok !== true);
    return rows.length ? [{ ...segment, rows }] : [];
  });
}

export function unresolvedMcpEffects(segments: readonly DurableSegment[]): string[] {
  return segments.flatMap(segment => segment.kind === "tools"
    ? segment.rows.flatMap(row => row.effectKey && isMcp(row) && !mcpIdentity(row) ? [row.effectKey] : [])
    : []).slice(-256);
}

export function applyMcpEffectTargets(segments: DurableSegment[], targets: Readonly<Record<string, SessionMcpTarget>>): DurableSegment[] {
  return segments.map(segment => segment.kind === "tools" ? {
    ...segment,
    rows: segment.rows.map(row => {
      const target = row.effectKey && Object.hasOwn(targets, row.effectKey) ? targets[row.effectKey] : undefined;
      return target ? { ...row, mcpTarget: target } : row;
    }),
  } : segment);
}

type ToolStreamSegment = DurableSegment | { kind: "model"; key: string; stream: EphemeralCallState };

export function appendStreamingTools(
  durable: DurableSegment[], streams: readonly EphemeralCallState[],
): ToolStreamSegment[] {
  if (!streams.length) return durable;
  const segments: ToolStreamSegment[] = [...durable];
  const discovered = new Map(durable.flatMap(segment => segment.kind === "tools"
    ? segment.rows.flatMap(row => mcpTargetIndex(row.result)) : []));
  let groupIndex = durable.findLastIndex(segment => segment.kind === "tools" || !segment.reasoning);
  if (durable[groupIndex]?.kind !== "tools") groupIndex = -1;
  const emit = (stream: EphemeralCallState, key: string, text: string, thinking: string) => {
    segments.push({ kind: "model", key, stream: { ...stream, text, thinking, toolCalls: {} } });
  };
  for (const stream of streams) {
    if (stream.thinking) emit(stream, `${stream.callId}:thinking`, "", stream.thinking);
    const order = stream.displayOrder ?? [
      ...(stream.text ? [{ kind: "text" as const, text: stream.text }] : []),
      ...Object.keys(stream.toolCalls).map(id => ({ kind: "tool" as const, id })),
    ];
    for (const [index, part] of order.entries()) {
      if (part.kind === "text") {
        if (part.text.trim()) {
          groupIndex = -1;
          emit(stream, `${stream.callId}:text:${index}`, part.text, "");
        }
        continue;
      }
      const call = stream.toolCalls[part.id];
      if (!call) continue;
      const key = `${stream.callId}:${part.id}`;
      let input: ToolRow["input"];
      const trimmed = call.argsText.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try { input = record(JSON.parse(trimmed)); } catch { /* arguments are still streaming */ }
      }
      const row: ToolRow = { key, name: call.name || "tool", input };
      if (row.name === "call_capability") row.mcpTarget = discovered.get(text(input, "tool_ref") ?? "");
      const previous = segments[groupIndex];
      if (previous?.kind === "tools") {
        if (!previous.rows.some(item => item.key === key)) {
          segments[groupIndex] = { ...previous, rows: [...previous.rows, row] };
        }
      } else {
        groupIndex = segments.length;
        segments.push({ kind: "tools", key, rows: [row] });
      }
    }
  }
  return segments;
}

const tools: Readonly<Record<string, readonly [zh: string, en: string]>> = {
  ask_user: ["询问", "Question"],
  read: ["读取", "Read"], write: ["写入", "Wrote"], edit: ["编辑", "Edited"],
  [VIEW_IMAGE_TOOL]: ["查看", "Viewed"],
  code_mode: ["批量读取", "Code Mode"], bash: ["运行命令", "Ran command"], grep: ["搜索", "Searched"], glob: ["查找", "Listed files"],
};

function inputLabel(row: ToolRow) {
  return row.name === "bash" ? text(row.input, "description", "command", "cmd")
    : row.name === "grep" || row.name === "glob" ? text(row.input, "pattern", "path")
    : text(row.input, "path", "file_path", "filePath");
}

function unchangedFileTool(row:ToolRow) {
  return (row.name==="edit"||row.name==="write") && row.result?.ok === true && record(row.result.output)?.changed===false;
}

function labelFor(row: ToolRow, zh: boolean) {
  if (isMcp(row)) {
    const identity = mcpIdentity(row);
    if (identity) {
      const name = identity.tool.replace(/_+/g, " ").trim() || identity.tool;
      return { word: `${zh ? "调用" : "Call"} ${name}`, subject: undefined };
    }
    const word = MCP_META_LABELS[row.name]?.[zh ? 0 : 1] ?? (zh ? "MCP 工具（名称不可用）" : "MCP tool (name unavailable)");
    return { word, subject: row.name === "tool_search" ? text(row.input, "query", "namespace") : undefined };
  }
  if (row.name === "spawn_agent") {
    const output = row.result?.ok ? record(row.result.output) : undefined;
    const subject = [text(output, "name"), text(row.input, "name"), text(output, "role"), text(row.input, "role")]
      .map(value => value?.trim()).find(Boolean) ?? (zh ? "子 Agent" : "subagent");
    const word = row.result?.ok ? (zh ? "已启动" : "Started")
      : row.result ? (zh ? "未能启动" : "Could not start") : (zh ? "正在启动" : "Starting");
    return { word, subject };
  }
  const word = unchangedFileTool(row) ? (zh ? "无需改动" : "No changes") : tools[row.name]?.[zh ? 0 : 1] ?? row.name;
  const input = inputLabel(row);
  const subject = input && ["read", "write", "edit", VIEW_IMAGE_TOOL].includes(row.name)
    ? input.split(/[\\/]/).filter(Boolean).at(-1) ?? input
    : input;
  return { word, subject };
}

function spawnedActorId(row: ToolRow) {
  return row.name === "spawn_agent" && row.result?.ok
    ? text(record(row.result.output), "child_actor_id")?.trim() : undefined;
}

function summaryFor(rows: ToolRow[], zh: boolean, openSubagent?: (id: string) => void) {
  const buckets = new Map<string, ToolRow[]>();
  for (const row of rows) {
    const category = unchangedFileTool(row) ? "unchanged-file-tool" : (row.name === "spawn_agent" || Object.hasOwn(tools, row.name)) ? row.name : isMcp(row) ? "mcp" : "other";
    const existing = buckets.get(category) ?? [];
    existing.push(row);
    buckets.set(category, existing);
  }
  const parts = Array.from(buckets, ([name, items]) => {
    if (name === "spawn_agent") return items.map(item => {
      const { word, subject } = labelFor(item, zh);
      const id = spawnedActorId(item);
      return id && openSubagent && subject
        ? <React.Fragment key={item.key}>{word} <SubagentNameLink name={subject} chinese={zh} open={() => openSubagent(id)} /></React.Fragment>
        : `${word} ${subject}`;
    });
    if (name === "mcp") {
      const calls = items.filter(item => item.name !== "tool_search");
      if (calls.length === 0) return zh ? "查找 MCP 工具" : "Find MCP tools";
      const names = [...new Set(calls.map(item => labelFor(item, zh).word))];
      const namesLabel = names.slice(0, 2).join(" · ") + (names.length > 2 ? ` +${names.length - 2}` : "");
      const count = zh ? `${calls.length} 次调用` : `${calls.length} calls`;
      return calls.length === 1 ? namesLabel : `${namesLabel} · ${count}`;
    }
    if (name === "other") return zh ? `其他 ${items.length} 项` : `${items.length} other ${items.length === 1 ? "tool" : "tools"}`;
    if (name === "unchanged-file-tool") return zh ? `${items.length} 项无需改动` : `${items.length} unchanged`;
    const word = tools[name][zh ? 0 : 1];
    if (name === "ask_user") return items.length === 1 ? word : (zh ? `${items.length} 项询问` : `${items.length} questions`);
    if (name === "bash") return zh ? `运行了 ${items.length} 条命令` : `Ran ${items.length} ${items.length === 1 ? "command" : "commands"}`;
    if (name === VIEW_IMAGE_TOOL) {
      const subject = items.length === 1 ? labelFor(items[0], zh).subject : undefined;
      return subject ? `${word} ${subject}`
        : zh ? `${word} ${items.length} 张图片` : `${word} ${items.length} ${items.length === 1 ? "image" : "images"}`;
    }
    const subject = items.length === 1 && ["read", "write", "edit"].includes(name) ? labelFor(items[0], zh).subject : undefined;
    return subject ? `${word} ${subject}`
      : zh ? `${word} ${items.length} 项` : `${word} ${items.length} ${items.length === 1 ? "item" : "items"}`;
  });
  const failed = rows.filter(row => row.result?.ok === false).length;
  const pending = rows.filter(row => !row.result).length;
  if (failed) parts.push(zh ? `${failed} 项失败` : `${failed} failed`);
  if (pending) parts.push(zh ? `${pending} 项待完成` : `${pending} pending`);
  return parts.flat().map((part, index) => <React.Fragment key={index}>{index ? (zh ? " · " : ", ") : null}{part}</React.Fragment>);
}

function outputFor(result: ConversationToolResultEntry): string {
  if (result.toolName === VIEW_IMAGE_TOOL) return JSON.stringify(displayViewImageResult(result.output) ?? {}, null, 2);
  const output = result.output;
  const value = record(output);
  if (result.toolName === "bash") {
    const streams = [text(value, "stdout"), text(value, "stderr")].filter(Boolean);
    if (streams.length) return streams.join("\n");
  }
  if (result.toolName === "read" && typeof value?.data === "string") return value.data;
  if (typeof output === "string") return output;
  return output == null ? "" : JSON.stringify(output, null, 2);
}

function McpDiscoveryResult({ result, zh }: { result: ConversationToolResultEntry; zh: boolean }) {
  const output = record(result.output);
  const matches = mcpTargetIndex(result);
  const namespaces = Array.isArray(output?.namespaces) ? output.namespaces.flatMap(value => {
    const id = text(record(value), "namespace");
    return id ? [id] : [];
  }) : [];
  const guidance = text(output, "guidance");
  const names = matches.length ? matches.map(([, target]) => `${target.server} / ${target.tool}`) : namespaces;
  return <>
    {names.length ? <ul className={styles.mcpResults}>{names.map((name, i) => <li key={i}><code>{name}</code></li>)}</ul>
      : !guidance && result.ok ? <span>{zh ? "未找到工具" : "No tools found"}</span> : null}
    {guidance && <p>{guidance}</p>}
  </>;
}

export function CodingToolGroup({ rows, zh, ctx, workspace, openFile, openSubagent }: {
  rows: ToolRow[]; zh: boolean; ctx: UiRenderContext; workspace?: string | null;
  openFile?: (path: string, line?: number) => void;
  openSubagent?: (id: string) => void;
}) {
  const summary = summaryFor(rows, zh, openSubagent);
  const writtenHint = zh ? "Write 统计写入内容行数，不代表文件净增行数" : "Write counts lines written, not net lines added";
  const edits = rows.map(row => {
    if (row.result?.ok === false || unchangedFileTool(row)) return;
    if (row.name === "edit") return editPreview(row.input);
    if (row.name === "write") return writePreview(row.input?.data);
  });
  const totals = edits.reduce((sum, edit, index) => {
    if (edit?.exact && rows[index].result?.ok && rows[index].input?.replaceAll !== true) {
      sum.additions += edit.additions;
      sum.removals += edit.removals;
    }
    return sum;
  }, { additions: 0, removals: 0 });
  const rawImages = rows.flatMap(row => {
    if (row.name !== VIEW_IMAGE_TOOL || row.result?.ok !== true) return [];
    const receipt = viewImageReceipt(row.result.output);
    if (!receipt) return [];
    const { word, subject } = labelFor(row, zh);
    return [{ rowKey: row.key, filename: subject ?? "", actionLabel: word, receipt }];
  });
  const imageItems: ToolImageItem[] = rawImages.map((item, pos) => ({
    ...item, index: pos + 1, total: rawImages.length,
  }));
  const imageByRowKey = new Map(imageItems.map((item, pos) => [item.rowKey, { item, pos }]));
  const imageUrls = useViewImageUrls(imageItems);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const activeLightbox = lightboxIndex !== null && lightboxIndex < imageItems.length ? lightboxIndex : null;
  const visibleGroupImages = imageItems.slice(-3);
  const overflowGroupImages = imageItems.length - visibleGroupImages.length;
  const groupTrailing = imageItems.length > 0 ? (
    <div className={styles.groupThumbStrip} data-duya-tool-images>
      {overflowGroupImages > 0 && <span className={styles.groupThumbOverflow}>+{overflowGroupImages}</span>}
      {visibleGroupImages.map(item => (
        <ViewImageThumb
          key={item.rowKey}
          item={item}
          src={imageUrls[item.rowKey]}
          variant="group"
          zh={zh}
          disabledHover={activeLightbox !== null}
          onOpen={() => setLightboxIndex(item.index - 1)}
        />
      ))}
    </div>
  ) : undefined;
  return <div className={styles.group} data-duya-tool-run data-failed={rows.some(row => row.result?.ok === false) || undefined}>
    <ToolTimelineGroup summary="" meta={<><span className={styles.linkedSummary}>{summary}</span>
      {(totals.additions || totals.removals) ? <EditCounts {...totals} hint={rows.some(row => row.name === "write" && row.result?.ok) ? writtenHint : undefined} /> : undefined}</>}
      trailing={groupTrailing}>
      {rows.map((row, index) => {
        const result = row.result;
        const failed = result?.ok === false;
        const mcp = isMcp(row);
        const identity = mcp ? mcpIdentity(row) : undefined;
        const input = row.name === "call_capability" ? record(row.input?.arguments) : row.input;
        const visibleArgs = input ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== "__duya_mcp_expected_binding")) : undefined;
        const { word, subject } = labelFor(row, zh);
        const command = row.name === "bash" ? text(row.input, "command", "cmd") : undefined;
        const spawn = row.name === "spawn_agent";
        const brief = spawn ? text(result?.ok ? record(result.output) : undefined, "taskBrief") ?? text(row.input, "taskBrief") : undefined;
        const known = Object.hasOwn(tools, row.name);
        const toolPath = ["read", "write", "edit", VIEW_IMAGE_TOOL].includes(row.name) ? inputLabel(row) : undefined;
        const file = workspace && toolPath ? workspaceFilePath(toolPath, workspace) : undefined;
        const from = row.name === "read" ? row.input?.startLine : undefined;
        const line = typeof from === "number" && Number.isSafeInteger(from) && from > 0 ? from : undefined;
        const edit = edits[index];
        const rowImage = imageByRowKey.get(row.key);
        const actorId = spawnedActorId(row);
        const link = actorId && subject && openSubagent
          ? <SubagentNameLink name={subject} chinese={zh} open={() => openSubagent(actorId)} /> : undefined;
        return <ToolTimelineItem key={row.key} meta={rowImage ? (
          <ViewImageThumb
            item={rowImage.item}
            src={imageUrls[row.key]}
            variant="row"
            zh={zh}
            disabledHover={activeLightbox !== null}
            onOpen={() => setLightboxIndex(rowImage.pos)}
          />
        ) : (link ?? (edit?.exact && (edit.additions || edit.removals)
          ? <EditCounts {...edit} hint={row.name === "write" ? writtenHint : undefined} /> : undefined))} label={word} summary={link ? undefined : subject}
          status={failed ? "error" : result ? "success" : "pending"}
          statusLabel={failed ? (zh ? "失败" : "Failed") : mcp ? result
            ? (zh ? "已完成" : "Completed") : (zh ? "等待结果" : "Awaiting result") : undefined} defaultOpen={false}>
          {!edit && file && openFile && <button type="button" className={styles.fileLink} onClick={() => openFile(file, line)}
            title={file}>{zh ? "打开文件" : "Open file"} · {subject}</button>}
          {identity && <div><code>{identity.server} / {identity.tool}</code></div>}
          {mcp && visibleArgs && Object.keys(visibleArgs).length > 0 && <Disclosure label={zh ? "调用参数" : "Arguments"}>
            <CodeBlock className={styles.command}>{JSON.stringify(visibleArgs, null, 2)}</CodeBlock>
          </Disclosure>}
          {command && <pre className={styles.command}><code>{command}</code></pre>}
          {failed && result.error && <div className={styles.error}>{result.error}</div>}
          {edit && <EditPreview preview={edit} write={row.name === "write"} path={toolPath} open={file && openFile ? () => openFile(file) : undefined} zh={zh} />}
          {spawn && brief && <div>{brief}</div>}
          {spawn && !brief && result?.ok && <span>{zh ? "子 Agent 已启动。" : "Subagent started."}</span>}
          {rowImage && <ViewImageBody item={rowImage.item} src={imageUrls[row.key]} zh={zh} onOpen={() => setLightboxIndex(rowImage.pos)} />}
          {!edit && !rowImage && (!spawn || !result) && (result ? (
            row.name === "tool_search" ? <McpDiscoveryResult result={result} zh={zh} />
              : mcp && failed && result.error ? null
              : (known || mcp) ? <AnsiOutput text={outputFor(result) || (zh ? "无输出" : "No output")} />
              : ctx.renderToolResult(result)
          ) : <span>{zh ? "暂无结果" : "No result yet"}</span>)}
          {result?.offloadedPath && <code>{result.offloadedPath}</code>}
        </ToolTimelineItem>;
      })}
    </ToolTimelineGroup>
    {activeLightbox !== null && (
      <ViewImageLightbox
        items={imageItems}
        urls={imageUrls}
        index={activeLightbox}
        zh={zh}
        onIndexChange={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
      />
    )}
  </div>;
}
