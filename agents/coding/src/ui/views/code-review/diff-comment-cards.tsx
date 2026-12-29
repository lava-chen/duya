import { Button, Icon, IconButton } from "@duya/ui/primitives";
import React, { useEffect, useRef, useState } from "react";
import { formatLineLabel, type DiffCommentSide, type DiffReviewComment } from "./diff-comments";
import type { reviewMessages } from "./messages";
import styles from "./review.module.css";

type Labels = ReturnType<typeof reviewMessages>;

function stopEvent(event: React.SyntheticEvent) {
  event.stopPropagation();
}

function formatRangeHeading(
  startLine: number,
  endLine: number,
  side: DiffCommentSide,
  labels: Labels,
  zh: boolean,
): string {
  const base = startLine === endLine
    ? (zh ? `第 ${startLine} ${labels.line}` : `${labels.line} ${startLine}`)
    : (zh ? `第 ${startLine}-${endLine} ${labels.lines}` : `${labels.lines} ${startLine}-${endLine}`);
  return side === "old" ? `${base} (${labels.removedLine})` : base;
}

function handleCommentKeyDown(
  event: React.KeyboardEvent<HTMLTextAreaElement>,
  submit: () => void,
  cancel: () => void,
) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancel();
    return;
  }
  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
    if (event.ctrlKey || event.metaKey || (!event.shiftKey && !event.altKey)) {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  }
}

export function DiffCommentDraftCard({
  side,
  startLine,
  endLine,
  labels,
  locale,
  onSubmit,
  onCancel,
}: {
  side: DiffCommentSide;
  startLine: number;
  endLine: number;
  labels: Labels;
  locale: string;
  onSubmit(body: string): void;
  onCancel(): void;
}) {
  const [body, setBody] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const zh = locale.toLowerCase().startsWith("zh");
  const heading = formatRangeHeading(startLine, endLine, side, labels, zh);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    onSubmit(trimmed);
  };

  return (
    <div
      className={`${styles.commentCard} ${styles.commentDraft}`}
      onMouseDown={stopEvent}
      onMouseEnter={stopEvent}
      onClick={stopEvent}
    >
      <div className={styles.commentHeader}>
        <span className={styles.commentMeta}>{heading}</span>
      </div>
      <textarea
        ref={inputRef}
        className={styles.commentTextarea}
        autoFocus
        value={body}
        aria-label={labels.commentPlaceholder}
        placeholder={labels.commentPlaceholder}
        onChange={event => setBody(event.target.value)}
        onKeyDown={event => handleCommentKeyDown(event, submit, onCancel)}
      />
      <div className={styles.commentFooter}>
        <Button tone="quiet" onClick={onCancel}>{labels.cancel}</Button>
        <Button tone="primary" disabled={!body.trim()} onClick={submit}>{labels.addComment}</Button>
      </div>
    </div>
  );
}

export function DiffCommentCard({
  comment,
  labels,
  locale,
  onEdit,
  onDelete,
}: {
  comment: DiffReviewComment;
  labels: Labels;
  locale: string;
  onEdit(id: string, body: string): void;
  onDelete(id: string): void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const zh = locale.toLowerCase().startsWith("zh");
  const lineBadge = formatLineLabel(comment.startLine, comment.endLine, comment.side, zh);

  useEffect(() => {
    if (!editing) return;
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, [editing]);

  const startEdit = () => {
    setDraft(comment.body);
    setEditing(true);
  };

  const cancelEdit = () => {
    setDraft(comment.body);
    setEditing(false);
  };

  const saveEdit = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    onEdit(comment.id, trimmed);
    setEditing(false);
  };

  return (
    <div
      className={styles.commentCard}
      onMouseDown={stopEvent}
      onMouseEnter={stopEvent}
      onClick={stopEvent}
    >
      <div className={styles.commentHeader}>
        <span className={styles.commentMeta}>
          <span>{lineBadge}</span>
          {comment.sentAt !== undefined && (
            <span className={styles.commentSentPill}>
              <Icon name="check" size="sm" />
              {labels.sent}
            </span>
          )}
        </span>
        {!editing && (
          <span>
            <IconButton icon="pencil" label={labels.editComment} onClick={startEdit} />
            <IconButton icon="close" label={labels.deleteComment} onClick={() => onDelete(comment.id)} />
          </span>
        )}
      </div>
      {editing ? (
        <>
          <textarea
            ref={inputRef}
            className={styles.commentTextarea}
            value={draft}
            aria-label={labels.commentPlaceholder}
            placeholder={labels.commentPlaceholder}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => handleCommentKeyDown(event, saveEdit, cancelEdit)}
          />
          <div className={styles.commentFooter}>
            <Button tone="quiet" onClick={cancelEdit}>{labels.cancel}</Button>
            <Button tone="primary" disabled={!draft.trim()} onClick={saveEdit}>{labels.saveComment}</Button>
          </div>
        </>
      ) : (
        <p className={styles.commentBody}>{comment.body}</p>
      )}
    </div>
  );
}
