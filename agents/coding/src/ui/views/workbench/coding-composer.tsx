import React, { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Icon } from "@duya/ui/primitives";
import styles from "./coding-composer.module.css";

export interface CodingComposerProps {
  cardRef?: Ref<HTMLDivElement>;
  value: string;
  onChange(value: string): void;
  onSubmit(text: string): void;
  /** Stops the active turn; a non-empty draft can still steer it. */
  onStop?: () => void;
  label: string;
  submitLabel: string;
  stopLabel?: string;
  placeholder?: string;
  /** First message of a session: taller card with the context row above it. */
  expanded?: boolean;
  /** Leading control of the action row, i.e. the add/context menu. */
  leading?: ReactNode;
  /** Trailing controls placed before the send button, i.e. the model selector. */
  trailing?: ReactNode;
  /** Context selectors; rendered above the card when expanded. */
  context?: ReactNode;
  /** Floating pill above the card, e.g. scroll to bottom. */
  above?: ReactNode;
  /** Branch / environment row; rendered below the card when compact. */
  meta?: ReactNode;
  /** Launch-context selectors below an expanded draft. */
  footer?: ReactNode;
  disabled?: boolean;
}

/**
 * The Coding workbench composer. Its shape is a Coding decision, so it lives here
 * instead of in the shared `@duya/ui` agent primitives.
 */
export function CodingComposer({
  cardRef, value, onChange, onSubmit, onStop, label, submitLabel, stopLabel, placeholder,
  expanded = false, leading, trailing, context, above, meta, footer, disabled,
}: CodingComposerProps) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const measureField = useRef<HTMLTextAreaElement>(null);
  const leadingSlot = useRef<HTMLDivElement>(null);
  const trailingSlot = useRef<HTMLDivElement>(null);
  const [wraps, setWraps] = useState(false);
  const multiLine = !expanded && (value.includes("\n") || wraps);

  useLayoutEffect(() => {
    const probe = measureField.current;
    const card = probe?.parentElement;
    const start = leadingSlot.current;
    const end = trailingSlot.current;
    if (!probe || !card || !start || !end || expanded) return;
    // Always measure the one-line layout's available width, even after the field
    // has expanded to full width, so soft wraps don't make the layout oscillate.
    const update = () => {
      const cardStyle = getComputedStyle(card);
      const number = (value: string) => Number.parseFloat(value) || 0;
      const width = card.clientWidth - number(cardStyle.paddingInlineStart) - number(cardStyle.paddingInlineEnd)
        - 2 * number(cardStyle.columnGap) - start.offsetWidth - end.offsetWidth;
      probe.style.inlineSize = `${Math.max(1, width)}px`;
      setWraps(probe.scrollHeight > probe.clientHeight + 1);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    for (const element of [card, start, end]) observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, value]);
  const submit = () => { if (!disabled && value.trim()) onSubmit(value.trim()); };
  // Older Chromium engines lack field-sizing; remeasure when text or wrapping changes.
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || globalThis.CSS?.supports?.("field-sizing", "content")) return;
    const resize = () => {
      node.style.blockSize = "auto";
      node.style.blockSize = `${node.scrollHeight}px`;
    };
    resize();
    const card = node.parentElement;
    if (!card || typeof ResizeObserver === "undefined") return;
    let width = card.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === card.clientWidth) return;
      width = card.clientWidth;
      resize();
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, [value, expanded]);

  const field = (
    <textarea ref={textarea} className={styles.field} rows={1} aria-label={label} placeholder={placeholder}
      value={value} disabled={disabled}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!event.repeat) submit();
      }} />
  );
  const controls = (
    <>
      {trailing}
      {onStop && stopLabel && !value.trim() ? (
        <button type="button" className={styles.send} data-variant="stop" aria-label={stopLabel} onClick={onStop}>
          <Icon name="stop" />
        </button>
      ) : (
        <>
          {onStop && stopLabel && (
            <button type="button" className={styles.send} data-variant="stop" aria-label={stopLabel} onClick={onStop}>
              <Icon name="stop" />
            </button>
          )}
          <button type="submit" className={styles.send} aria-label={submitLabel} disabled={disabled || !value.trim()}>
            <Icon name="send" />
          </button>
        </>
      )}
    </>
  );

  return (
    <form className={styles.composer} data-variant={expanded ? "expanded" : multiLine ? "multiline" : "compact"}
      onSubmit={event => { event.preventDefault(); submit(); }}>
      {expanded && context ? <div className={styles.context}>{context}</div> : null}
      {above ? <div className={styles.above}>{above}</div> : null}
      <div className={styles.card} ref={cardRef}>
        <div className={styles.slot} data-slot="leading" ref={leadingSlot}>{leading}</div>
        {field}
        <div className={styles.slot} data-slot="trailing" ref={trailingSlot}>{controls}</div>
        {!expanded && <textarea ref={measureField} className={`${styles.field} ${styles.measureField}`}
          aria-hidden="true" tabIndex={-1} readOnly rows={1} value={value} />}
      </div>
      {footer ? <div className={styles.meta}>{footer}</div> : null}
      {!expanded && meta ? <div className={styles.meta}>{meta}</div> : null}
    </form>
  );
}
