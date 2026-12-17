import React, { useRef, useState } from "react";
import { Button } from "@duya/ui/primitives";
import { useUiLocale } from "../../workbench/runtime/locale";
import styles from "../../question-card.module.css";
import {
  INTERACTION_TRAIT_ID,
  type PendingInteraction,
} from "../../../protocol.js";
import type { UiExtension, UiRenderContext } from "../../extensions/types";

function GenericInteractionPrompt({
  req,
  ctx,
}: {
  req: PendingInteraction;
  ctx: UiRenderContext;
}) {
  const [answer, setAnswer] = useState("");
  const [pending, setPending] = useState(false);
  const [finished, setFinished] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const zh = useUiLocale().toLowerCase().startsWith("zh");
  async function respond(cancelled: boolean) {
    if (busy.current || finished || !ctx.respondInteraction || (!cancelled && !answer.trim())) return;
    busy.current = true;
    setPending(true);
    setFailed(false);
    try {
      if (cancelled) await ctx.respondInteraction(req.id, null, true);
      else await ctx.respondInteraction(req.id, answer);
      setFinished(true);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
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

  if (finished) return null;
  const disabled = pending || !ctx.respondInteraction;
  return (
    <form data-duya-interaction={req.uiKind} className={styles.form} onSubmit={event => {
      event.preventDefault();
      void respond(false);
    }}>
      <strong>{prompt}</strong>
      <input type="text" value={answer} onChange={event => setAnswer(event.target.value)} disabled={disabled}
        aria-label={prompt} placeholder={zh ? "输入答案…" : "Type your answer…"} className={styles.answer} />
      {failed && <p role="alert" className={styles.error}>{zh ? "未能提交，请重试。" : "Could not submit. Try again."}</p>}
      <div className={styles.actions}>
        <Button type="button" onClick={() => void respond(true)} disabled={disabled}>{zh ? "跳过" : "Skip"}</Button>
        <Button type="submit" className={styles.primary} disabled={disabled || !answer.trim()}>
          {pending ? (zh ? "提交中…" : "Submitting…") : (zh ? "提交" : "Submit")}
        </Button>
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
