import React, { useState } from "react";
import {
  INTERACTION_TRAIT_ID,
  type PendingInteraction,
} from "@duya/harness/traits/interaction";
import type { UiExtension, UiRenderContext } from "../../types";

function GenericInteractionPrompt({
  req,
  ctx,
}: {
  req: PendingInteraction;
  ctx: UiRenderContext;
}) {
  const [answer, setAnswer] = useState("");
  const payloadObj =
    req.payload && typeof req.payload === "object" && !Array.isArray(req.payload)
      ? (req.payload as Record<string, unknown>)
      : null;
  const prompt =
    payloadObj && typeof payloadObj.prompt === "string"
      ? payloadObj.prompt
      : payloadObj && typeof payloadObj.question === "string"
        ? payloadObj.question
        : req.uiKind;

  return (
    <form
      data-duya-interaction={req.uiKind}
      className="space-y-2 rounded-xl border border-[var(--border-strong)] bg-[var(--panel-surface)] p-3 text-xs text-[var(--text)]"
      onSubmit={(event) => {
        event.preventDefault();
        if (!answer.trim()) return;
        void ctx.respondInteraction?.(req.id, answer);
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-[var(--text)]">{prompt}</span>
        <span className="font-mono text-[10px] text-[var(--muted)]">{req.uiKind}</span>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          aria-label={prompt}
          placeholder="Type response…"
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--main-bg)] px-2.5 py-1.5 text-xs text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
        <button
          type="submit"
          className="rounded-lg bg-[var(--accent)] px-3 py-1.5 font-medium text-white disabled:opacity-50"
          disabled={!answer.trim()}
        >
          Submit
        </button>
        <button
          type="button"
          onClick={() => void ctx.respondInteraction?.(req.id, null, true)}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-[var(--muted)] hover:text-[var(--text)]"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * Built-in UI extension implementing generic `duya.interaction/v1` widgets
 * and fallback interactive suspend/resume cards.
 */
export function createInteractionUiExtension(): UiExtension {
  return {
    name: "builtin.ui.interaction",
    order: 10,
    register(api) {
      api.registerRenderer({
        id: "builtin.ui.interaction.widget_generic",
        tier: "trait",
        trait: INTERACTION_TRAIT_ID,
        renderWidget: (key, payload) => {
          if (payload.content == null) return null;
          const lines = Array.isArray(payload.content)
            ? payload.content.map((item) =>
                typeof item === "string" ? item : JSON.stringify(item),
              )
            : [typeof payload.content === "string" ? payload.content : JSON.stringify(payload.content)];
          if (lines.length === 0) return null;
          return (
            <div
              key={`widget:${key}`}
              data-duya-widget={key}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)]"
            >
              <div className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                {key}
              </div>
              <ul className="mt-1 space-y-0.5 text-[var(--muted)]">
                {lines.map((line, index) => (
                  <li key={`${key}:${index}`}>{line}</li>
                ))}
              </ul>
            </div>
          );
        },
      });

      api.registerRenderer({
        id: "builtin.ui.interaction.prompt_generic",
        tier: "trait",
        trait: INTERACTION_TRAIT_ID,
        renderInteraction: (req, ctx) => (
          <GenericInteractionPrompt key={`interaction:${req.id}`} req={req} ctx={ctx} />
        ),
      });
    },
  };
}
