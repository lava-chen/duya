import React, { useState } from "react";
import {
  CODING_PROTOCOL_ID,
  CODING_QUESTION_UI_KIND,
  CODING_TRAITS,
  type CodingQuestionItem,
  type CodingQuestionOption,
} from "@duya/agent-coding/protocol";
import type { PendingInteraction } from "@duya/harness/traits/interaction";
import type { UiExtension, UiRenderContext } from "../../types";

function strField(input: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = input[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

interface TodoItemData {
  content: string;
  status: string;
}

function parseTodoItems(raw: unknown): TodoItemData[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .filter((x) => typeof x.content === "string")
    .map((x) => ({
      content: String(x.content),
      status: typeof x.status === "string" ? x.status : "pending",
    }));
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

  if (!parsed) return null;

  const isSingleImmediate =
    parsed.questions.length === 1 && !parsed.questions[0]!.multiSelect;

  const toggleOption = (q: CodingQuestionItem, label: string) => {
    if (isSingleImmediate) {
      const response = parsed.legacy ? { answer: label } : { [q.id]: label };
      void ctx.respondInteraction?.(req.id, response);
      return;
    }
    setSelectedById((prev) => {
      const current = prev[q.id] ?? [];
      if (q.multiSelect) {
        const next = current.includes(label)
          ? current.filter((v) => v !== label)
          : [...current, label];
        return { ...prev, [q.id]: next };
      }
      return { ...prev, [q.id]: [label] };
    });
  };

  const resolveAnswerForQuestion = (
    q: CodingQuestionItem,
  ): string | string[] | null => {
    const selected = selectedById[q.id] ?? [];
    const custom = (customById[q.id] ?? "").trim();
    if (q.multiSelect) {
      const combined = custom ? [...selected, custom] : selected;
      return combined.length > 0 ? combined : null;
    }
    if (custom) return custom;
    return selected[0] ?? null;
  };

  const canSubmitMulti = parsed.questions.every(
    (q) => resolveAnswerForQuestion(q) !== null,
  );

  const submitAll = () => {
    if (isSingleImmediate) {
      const q = parsed.questions[0]!;
      const custom = (customById[q.id] ?? "").trim();
      if (!custom) return;
      const response = parsed.legacy ? { answer: custom } : { [q.id]: custom };
      void ctx.respondInteraction?.(req.id, response);
      return;
    }
    if (!canSubmitMulti) return;
    const answers: Record<string, string | string[]> = {};
    for (const q of parsed.questions) {
      const val = resolveAnswerForQuestion(q);
      if (val !== null) answers[q.id] = val;
    }
    void ctx.respondInteraction?.(req.id, answers);
  };

  return (
    <div
      data-duya-interaction={req.uiKind}
      className="space-y-3 rounded-xl border border-[var(--border-strong)] bg-[var(--panel-surface)] p-3.5 text-xs text-[var(--text)]"
    >
      {parsed.questions.map((q) => {
        const selected = selectedById[q.id] ?? [];
        const custom = customById[q.id] ?? "";
        return (
          <div key={q.id} className="space-y-2">
            <div className="font-medium text-[var(--text)]">{q.question}</div>
            {q.options && q.options.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {q.options.map((opt) => {
                  const isSelected = selected.includes(opt.label);
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      aria-pressed={isSingleImmediate ? undefined : isSelected}
                      onClick={() => toggleOption(q, opt.label)}
                      className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors ${
                        isSelected
                          ? "border-[var(--accent)] bg-[var(--surface-hover)]"
                          : "border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <span className="font-medium text-[var(--text)]">{opt.label}</span>
                      {opt.description ? (
                        <span className="mt-0.5 text-[11px] text-[var(--muted)]">
                          {opt.description}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            <input
              type="text"
              value={custom}
              onChange={(e) =>
                setCustomById((prev) => ({ ...prev, [q.id]: e.target.value }))
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" && isSingleImmediate) {
                  e.preventDefault();
                  submitAll();
                }
              }}
              aria-label={q.question}
              placeholder="Other answer…"
              className="w-full min-w-0 rounded-lg border border-[var(--border)] bg-[var(--main-bg)] px-2.5 py-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        );
      })}
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void ctx.respondInteraction?.(req.id, null, true)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-[var(--muted)] hover:text-[var(--text)]"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={
            isSingleImmediate
              ? !(customById[parsed.questions[0]!.id] ?? "").trim()
              : !canSubmitMulti
          }
          onClick={submitAll}
          className="rounded-lg bg-[var(--accent)] px-3 py-1.5 font-medium text-white disabled:opacity-50"
        >
          Send
        </button>
      </div>
    </div>
  );
}

/**
 * Built-in Coding Agent UI extension (`duya.coding/v1`).
 *
 * Strictly the ONLY file inside `packages/ui/src/extensions/` allowed to import
 * `@duya/agent-coding/protocol`.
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
          if (!["read", "write", "edit", "bash", "grep", "glob"].includes(name)) {
            return null;
          }
          const summary =
            name === "bash"
              ? strField(input, "command", "cmd")
              : name === "grep" || name === "glob"
                ? strField(input, "pattern", "path")
                : strField(input, "path", "file_path", "filePath");
          return (
            <div
              key={toolCallId ?? `coding:${name}:${summary ?? ""}`}
              data-duya-tool-call={name}
              className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs"
            >
              <span className="font-mono font-semibold text-[var(--accent)]">{name}</span>
              {summary ? (
                <span className="truncate font-mono text-[var(--muted)]">{summary}</span>
              ) : null}
            </div>
          );
        },
        renderToolResult: (entry) => {
          if (!["read", "write", "edit", "bash", "grep", "glob"].includes(entry.toolName)) {
            return null;
          }
          const text =
            typeof entry.output === "string"
              ? entry.output
              : JSON.stringify(entry.output ?? "");
          const preview = text.length > 240 ? `${text.slice(0, 237)}...` : text;
          return (
            <div
              key={`coding:tr:${entry.toolCallId}`}
              data-duya-tool-result={entry.toolName}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs"
            >
              <div className="flex items-center gap-2 font-mono">
                <span className={entry.ok ? "text-[var(--success)]" : "text-[var(--error)]"}>
                  {entry.ok ? "✓" : "✗"}
                </span>
                <span className="font-medium text-[var(--text)]">{entry.toolName}</span>
              </div>
              {!entry.ok ? (
                <div className="mt-1 font-mono text-[11px] text-[var(--error)]">
                  {entry.error ?? "failed"}
                </div>
              ) : preview ? (
                <div className="mt-1 truncate font-mono text-[11px] text-[var(--muted)]">
                  {preview}
                </div>
              ) : null}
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
          const doneCount = items.filter((item) => item.status === "completed").length;
          return (
            <div
              key={`coding:widget:${key}`}
              data-duya-widget={key}
              className="rounded-lg border border-[var(--border)] bg-[var(--panel-surface)] px-3 py-2 text-xs"
            >
              <div className="flex items-center justify-between font-medium text-[var(--text)]">
                <span>Tasks</span>
                <span className="font-mono text-[var(--muted)]">
                  {doneCount}/{items.length}
                </span>
              </div>
              <ul className="mt-1.5 space-y-1">
                {items.map((item, idx) => (
                  <li key={`${idx}:${item.content}`} className="flex items-center gap-2">
                    <span
                      className={
                        item.status === "completed"
                          ? "text-[var(--success)]"
                          : item.status === "in_progress"
                            ? "text-[var(--accent)]"
                            : "text-[var(--muted)]"
                      }
                    >
                      {item.status === "completed"
                        ? "●"
                        : item.status === "in_progress"
                          ? "◐"
                          : "○"}
                    </span>
                    <span
                      className={
                        item.status === "completed"
                          ? "text-[var(--muted)] line-through"
                          : "text-[var(--text)]"
                      }
                    >
                      {item.content}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          );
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
    },
  };
}
