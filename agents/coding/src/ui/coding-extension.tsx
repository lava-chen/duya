import { displayViewImageResult, VIEW_IMAGE_TOOL } from "../presentation/index.js";
import { AnsiOutput, TaskChecklist, ToolTimelineItem, type TaskChecklistItem, type TaskChecklistStatus } from "@duya/ui/agent";
import React, { useLayoutEffect, useRef, useState } from "react";
import {
  CODING_APPROVAL_UI_KIND,
  CODING_PROTOCOL_ID,
  CODING_QUESTION_UI_KIND,
  CODING_TRAITS,
  type CodingQuestionItem,
  type CodingQuestionOption,
} from "../protocol.js";
import { CodingPermissionApprovalCard } from "./views";
import type { PendingInteraction } from "../protocol.js";
import type { UiExtension, UiRenderContext } from "./extensions/rendering";
import { Button, Icon, IconButton, Input } from "@duya/ui/primitives";
import { ComposerCardChoice } from "@duya/ui";
import { useUiLocale } from "./workbench/runtime/locale";
import questionStyles from "./question-card.module.css";

function strField(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = input[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

const todoMarkers = { " ": "pending", "~": "in_progress", x: "completed", "-": "cancelled" } as const;
const todoStates = new Set<string>(Object.values(todoMarkers));

function parseTodoItems(raw: unknown): TaskChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(value => {
    if (typeof value === "string") {
      // todo_write uses these lines for the TUI too; keep old widget snapshots readable.
      const match = /^\[([ x~-])\] .+?: ([\s\S]+)$/.exec(value);
      if (!match?.[2]?.trim()) return [];
      return [{ status: todoMarkers[match[1] as keyof typeof todoMarkers], content: match[2] }];
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const { content, status } = value as Record<string, unknown>;
    return typeof content === "string" && content.trim() && typeof status === "string" && todoStates.has(status)
      ? [{ content, status: status as TaskChecklistStatus }] : [];
  });
}

function CodingTodoList({ widgetKey, items }: { widgetKey: string; items: TaskChecklistItem[] }) {
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  return <TaskChecklist widgetKey={widgetKey} items={items} label={zh ? "任务清单" : "Tasks"}
    statusLabels={zh ? { pending: "待处理", in_progress: "进行中", completed: "已完成", cancelled: "已取消" }
      : { pending: "Pending", in_progress: "In progress", completed: "Completed", cancelled: "Cancelled" }} />;
}

interface ParsedQuestionPayload {
  legacy: boolean;
  questions: CodingQuestionItem[];
}

function parseQuestionOptions(raw: unknown): CodingQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
    .filter((o) => typeof o.label === "string" && o.label.trim().length > 0)
    .map((o) => ({
      label: String(o.label),
      description: typeof o.description === "string" ? o.description : undefined,
    }));
}

function parseQuestionPayload(payload: unknown): ParsedQuestionPayload | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const rec = payload as Record<string, unknown>;

  if (Array.isArray(rec.questions)) {
    const questions: CodingQuestionItem[] = [];
    for (const entry of rec.questions) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const question = typeof item.question === "string" ? item.question.trim() : "";
      if (!id || !question) continue;
      const options = parseQuestionOptions(item.options);
      questions.push({
        id,
        question,
        ...(options.length > 0 ? { options } : {}),
        ...(typeof item.multiSelect === "boolean" ? { multiSelect: item.multiSelect } : {}),
      });
    }
    return questions.length > 0 ? { legacy: false, questions } : null;
  }

  const prompt =
    typeof rec.question === "string"
      ? rec.question
      : typeof rec.prompt === "string"
        ? rec.prompt
        : null;
  if (!prompt) return null;
  const options = parseQuestionOptions(rec.options);
  return {
    legacy: true,
    questions: [
      {
        id: "answer",
        question: prompt,
        ...(options.length > 0 ? { options } : {}),
      },
    ],
  };
}

function CodingQuestionCard({
  req,
  ctx,
}: {
  req: PendingInteraction;
  ctx: UiRenderContext;
}) {
  const parsed = parseQuestionPayload(req.payload);
  const [selectedById, setSelectedById] = useState<Record<string, string[]>>({});
  const [customById, setCustomById] = useState<Record<string, string>>({});
  const [customOpen, setCustomOpen] = useState<Record<string, boolean>>({});
  const [page, setPage] = useState(0);
  const titleRef = useRef<HTMLElement>(null);
  const focusQuestion = useRef(false);
  useLayoutEffect(() => {
    if (focusQuestion.current) {
      titleRef.current?.focus();
      focusQuestion.current = false;
    }
  }, [page]);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState(false);
  const inFlight = useRef(false);
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  const t = (en: string, cn: string) => zh ? cn : en;

  if (!parsed || submitted) return null;
  const disabled = pending || !ctx.respondInteraction;

  const toggleOption = (q: CodingQuestionItem, label: string) => {
    if (!q.multiSelect) {
      setCustomById(prev => ({ ...prev, [q.id]: "" }));
      setCustomOpen(prev => ({ ...prev, [q.id]: false }));
    }
    setSelectedById(prev => {
      const current = prev[q.id] ?? [];
      return { ...prev, [q.id]: !q.multiSelect ? [label] : current.includes(label)
        ? current.filter(value => value !== label) : [...current, label] };
    });
  };

  const answers = Object.fromEntries(parsed.questions.map(q => {
    const selected = selectedById[q.id] ?? [];
    const custom = (customById[q.id] ?? "").trim();
    return [q.id, q.multiSelect ? (custom ? [...selected, custom] : selected) : custom || selected[0]];
  }));
  const canSubmit = Object.values(answers).every(value => Boolean(value?.length));
  const q = parsed.questions[page] ?? parsed.questions[0]!;
  const last = page === parsed.questions.length - 1;
  const multiple = parsed.questions.length > 1;
  const canAdvance = last ? canSubmit : Boolean(answers[q.id]?.length);

  function goTo(next: number) {
    if (disabled || next === page || next < 0 || next >= (parsed?.questions.length ?? 0)) return;
    focusQuestion.current = true;
    setPage(next);
  }

  function advance() {
    if (disabled || !canAdvance) return;
    if (last) void respond(false);
    else goTo(page + 1);
  }

  async function respond(cancelled: boolean) {
    if (!parsed || !ctx.respondInteraction || inFlight.current || submitted || (!cancelled && !canSubmit)) return;
    inFlight.current = true;
    setPending(true);
    setError(false);
    try {
      if (cancelled) await ctx.respondInteraction(req.id, null, true);
      else await ctx.respondInteraction(req.id, parsed.legacy ? { answer: answers[parsed.questions[0]!.id]! }
        : Object.fromEntries(Object.entries(answers).filter((pair): pair is [string, string | string[]] => pair[1] !== undefined)));
      setSubmitted(true);
    } catch {
      setError(true);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <form data-duya-interaction={req.uiKind} className={questionStyles.form} onSubmit={event => {
      event.preventDefault();
      advance();
    }}>
      {req.background && <small className={questionStyles.hint}>{t("Background question", "后台询问")}</small>}
      <div key={q.id} className={questionStyles.question}>
        <header className={questionStyles.header}>
          <strong ref={titleRef} tabIndex={-1} className="duya-composer-card-title">{q.question}</strong>
          {multiple && <div className={questionStyles.pager}>
            <IconButton icon="chevronLeft" label={t("Previous question", "上一题")} disabled={disabled || page === 0} onClick={() => goTo(page - 1)} />
            <span role="status" className={questionStyles.progress}>{page + 1}/{parsed.questions.length}</span>
            <IconButton icon="chevron" label={t("Next question", "下一题")} disabled={disabled || last} onClick={() => goTo(page + 1)} />
          </div>}
        </header>
          {Boolean(q.options?.length) && <div className={questionStyles.choices} role="group" aria-label={q.question}
            onKeyDown={event => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              const rows = [...event.currentTarget.querySelectorAll("button:not(:disabled)")];
              const index = rows.indexOf(event.target as Element);
              if (index < 0) return;
              event.preventDefault();
              rows[(index + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
            }}>
            {q.options?.map((opt, index) => (
              <ComposerCardChoice key={opt.label} index={index + 1} disabled={disabled}
                aria-pressed={Boolean(selectedById[q.id]?.includes(opt.label))}
                shortcut={selectedById[q.id]?.includes(opt.label) ? "↑ ↓" : undefined}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat) return;
                  if (!q.multiSelect && canAdvance && selectedById[q.id]?.includes(opt.label)) {
                    event.preventDefault();
                    advance();
                  }
                }}
                onClick={() => toggleOption(q, opt.label)}>
                {opt.label}{opt.description && <small>{opt.description}</small>}
              </ComposerCardChoice>
            ))}
          </div>}
      </div>
      {error && <p role="alert" className={questionStyles.error}>{t("Could not submit. Try again.", "未能提交，请重试。")}</p>}
      <div className={questionStyles.footer}>
        {Boolean(q.options?.length) && !customOpen[q.id] && <ComposerCardChoice className={questionStyles.custom}
          index={<Icon name="pencil" size="sm" />} disabled={disabled}
          onClick={() => setCustomOpen(prev => ({ ...prev, [q.id]: true }))}>
          <span className={questionStyles.choiceLabel}>{t("Write a different answer", "填写其他答案")}</span>
        </ComposerCardChoice>}
        {(!q.options?.length || customOpen[q.id]) && <Input type="text" onKeyDown={event => {
            if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
          }} autoFocus={Boolean(customOpen[q.id])}
            value={customById[q.id] ?? ""} disabled={disabled} className={questionStyles.answer}
            onChange={event => {
              const value = event.currentTarget.value;
              setCustomById(prev => ({ ...prev, [q.id]: value }));
              if (!q.multiSelect && value.trim()) setSelectedById(prev => ({ ...prev, [q.id]: [] }));
            }}
            aria-label={q.question} placeholder={q.options?.length ? t("Other answer…", "其他答案…") : t("Type your answer…", "输入答案…")} />}
        <div className={`duya-composer-card-actions ${questionStyles.footerActions}`}>
          <Button className="duya-composer-card-action" tone="quiet" type="button" disabled={disabled} onClick={() => void respond(true)}>{(multiple ? t("Skip all", "全部跳过") : t("Skip", "跳过"))}</Button>
          <Button type="submit" disabled={disabled || !canAdvance} className="duya-composer-card-action" tone="primary">
            {pending ? t("Submitting…", "提交中…") : last ? t("Submit", "提交") : t("Continue", "继续")}<kbd aria-hidden="true">↵</kbd>
          </Button>
        </div>
      </div>
    </form>
  );
}

/**
 * Built-in Coding Agent UI extension (`duya.coding/v1`).
 *
 * Coding owns its protocol-specific renderer registrations.
 */
export function createCodingUiExtension(): UiExtension {
  return {
    name: "builtin.ui.coding",
    order: 20,
    register(api) {
      api.registerProtocolTraits?.(CODING_PROTOCOL_ID, CODING_TRAITS);

      api.registerRenderer({
        id: "builtin.ui.coding.tool_calls",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        renderToolCall: (name, input, _ctx, toolCallId) => {
          if (!["read", "write", "edit", "bash", "grep", "glob", VIEW_IMAGE_TOOL].includes(name)) {
            return null;
          }
          const summary =
            name === "bash"
              ? strField(input, "command", "cmd")
              : name === "grep" || name === "glob"
                ? strField(input, "pattern", "path")
                : strField(input, "path", "file_path", "filePath");
          return (
            <div key={toolCallId ?? `coding:${name}:${summary ?? ""}`} data-duya-tool-call={name}>
              <ToolTimelineItem label={name} summary={summary} />
            </div>
          );
        },
        renderToolResult: (entry) => {
          if (!["read", "write", "edit", "bash", "grep", "glob", VIEW_IMAGE_TOOL].includes(entry.toolName)) {
            return null;
          }
          const text = entry.toolName === VIEW_IMAGE_TOOL
            ? JSON.stringify(displayViewImageResult(entry.output) ?? {})
            : typeof entry.output === "string"
              ? entry.output
              : JSON.stringify(entry.output ?? "");
          const preview = text.length > 240 ? `${text.slice(0, 237)}...` : text;
          // A successful result needs no headline: it is the indented output of the call above it.
          // Only a failure earns its own labelled row, because that is what the reader must not miss.
          if (entry.ok) {
            return (
              <div key={`coding:tr:${entry.toolCallId}`} data-duya-tool-result={entry.toolName}
                className="duya-tool-result">
                <AnsiOutput text={preview} />
              </div>
            );
          }
          return (
            <div key={`coding:tr:${entry.toolCallId}`} data-duya-tool-result={entry.toolName}>
              <ToolTimelineItem label="错误" status="error" summary="✗">
                <AnsiOutput text={entry.error ?? "failed"} />
              </ToolTimelineItem>
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.coding.todo_widget",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        widgetKey: "todo",
        renderWidget: (key, payload) => {
          const items = parseTodoItems(
            payload.content &&
              typeof payload.content === "object" &&
              !Array.isArray(payload.content)
              ? (payload.content as Record<string, unknown>).items
              : payload.content,
          );
          if (items.length === 0) return null;
          return <CodingTodoList key={`coding:widget:${key}`} widgetKey={key} items={items} />;
        },
      });

      api.registerRenderer({
        id: "builtin.ui.coding.question",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        uiKind: CODING_QUESTION_UI_KIND,
        renderInteraction: (req, ctx) => (
          <CodingQuestionCard key={`coding:q:${req.id}`} req={req} ctx={ctx} />
        ),
      });

      api.registerRenderer({
        id: "builtin.ui.coding.permission_approval",
        tier: "protocol",
        protocol: CODING_PROTOCOL_ID,
        uiKind: CODING_APPROVAL_UI_KIND,
        renderInteraction: (req, ctx) => (
          <CodingPermissionApprovalCard key={`coding:perm:${req.id}`} req={req} ctx={ctx} />
        ),
      });
    },
  };
}
