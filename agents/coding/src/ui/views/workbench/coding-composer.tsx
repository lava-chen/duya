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
  attachments?: ReactNode;
  hasAttachments?: boolean;
  onAttachFiles?: (files: readonly File[], origin?: "local_file" | "clipboard") => void;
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
  expanded = false, leading, trailing, context, above, meta, footer, disabled, attachments, hasAttachments, onAttachFiles,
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
  const canSend = Boolean(value.trim()) || Boolean(hasAttachments);
  const submit = () => { if (!disabled && canSend) onSubmit(value.trim()); };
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
      onPaste={event => {
        const files = [...event.clipboardData.files];
        if (onAttachFiles && files.length) {
          event.preventDefault();
          if (!disabled) onAttachFiles(files, "clipboard");
        }
      }}
      onKeyDown={event => {
        if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!event.repeat) submit();
      }} />
  );
  const controls = (
    <>
      {trailing}
      {onStop && stopLabel && !canSend ? (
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
          <button type="submit" className={styles.send} aria-label={submitLabel} disabled={disabled || !canSend}>
            <Icon name="send" />
          </button>
        </>
      )}
    </>
  );

  return (
    <form className={styles.composer} data-variant={expanded ? "expanded" : multiLine ? "multiline" : "compact"}
      onSubmit={event => { event.preventDefault(); submit(); }}
      onDragOver={event => { if (onAttachFiles && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={event => {
        if (!onAttachFiles || !event.dataTransfer.files.length) return;
        event.preventDefault();
        if (!disabled) onAttachFiles([...event.dataTransfer.files]);
      }}>
      {expanded && context ? <div className={styles.context}>{context}</div> : null}
      {above ? <div className={styles.above}>{above}</div> : null}
      {attachments}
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
