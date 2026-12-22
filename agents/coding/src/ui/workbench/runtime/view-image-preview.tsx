import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, ImageHoverPreview, ImageLightbox } from "@duya/ui/primitives";
import type { ViewImageReceipt } from "../../../presentation/index.js";
import styles from "./tool-groups.module.css";

export interface ToolImageItem {
  rowKey: string;
  filename: string;
  actionLabel: string;
  receipt: ViewImageReceipt;
  index: number;
  total: number;
}

function receiptToObjectUrl(receipt: ViewImageReceipt): { url: string; revoke?: () => void } {
  if (typeof URL.createObjectURL !== "function") {
    return { url: `data:${receipt.mimeType};base64,${receipt.base64}` };
  }
  const binary = atob(receipt.base64);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: receipt.mimeType }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

export function useViewImageUrls(
  items: readonly Pick<ToolImageItem, "rowKey" | "receipt">[],
): Readonly<Record<string, string>> {
  const [urls, setUrls] = useState<Record<string, string>>({});
  const signature = items.map(item => `${item.rowKey}:${item.receipt.mimeType}:${item.receipt.bytes}:${item.receipt.base64.slice(0, 16)}`).join("|");

  useEffect(() => {
    if (!items.length) {
      setUrls({});
      return;
    }
    const created: Record<string, string> = {};
    const revokers: (() => void)[] = [];
    for (const item of items) {
      try {
        const entry = receiptToObjectUrl(item.receipt);
        created[item.rowKey] = entry.url;
        if (entry.revoke) revokers.push(entry.revoke);
      } catch {
        // Skip undecodable receipts without rendering raw base64 text.
      }
    }
    setUrls(created);
    return () => {
      for (const revoke of revokers) revoke();
    };
  }, [signature]);

  return urls;
}

export function formatImageMeta(receipt: ViewImageReceipt): string {
  const format = receipt.mimeType.slice("image/".length).toUpperCase();
  const size = receipt.bytes < 1024
    ? `${receipt.bytes} B`
    : `${Math.round(receipt.bytes / 102.4) / 10} KiB`;
  return `${format} · ${receipt.width} × ${receipt.height} · ${size}`;
}

export function ViewImageThumb({
  item,
  src,
  variant,
  zh,
  disabledHover,
  onOpen,
}: {
  item: ToolImageItem;
  src?: string;
  variant: "group" | "row";
  zh: boolean;
  disabledHover?: boolean;
  onOpen(): void;
}) {
  const name = item.filename || item.actionLabel;
  const hoverLabel = item.filename ? `${item.actionLabel} · ${item.filename}` : item.actionLabel;
  const hoverMeta = item.total > 1
    ? (zh ? `${item.index} / ${item.total}` : `${item.index} of ${item.total}`)
    : `${item.receipt.width} × ${item.receipt.height}`;
  const ariaLabel = item.total > 1
    ? (zh ? `预览 ${name}（第 ${item.index} / ${item.total} 张）` : `Preview ${name} (${item.index} of ${item.total})`)
    : (zh ? `预览 ${name}` : `Preview ${name}`);

  const content = (
    <ImageHoverPreview
      src={src}
      alt={name}
      label={hoverLabel}
      meta={hoverMeta}
      disabled={disabledHover || !src}
      placement="top-end"
    >
      {descriptionId => (
        <button
          type="button"
          className={variant === "group" ? styles.groupThumb : styles.rowThumb}
          aria-label={ariaLabel}
          aria-describedby={descriptionId}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            onOpen();
          }}
        >
          {src ? <img src={src} alt="" draggable={false} decoding="async" /> : <Icon name="image" size="sm" />}
        </button>
      )}
    </ImageHoverPreview>
  );

  return variant === "row" ? <span className={styles.rowThumbSlot}>{content}</span> : content;
}

export function ViewImageBody({
  item,
  src,
  zh,
  onOpen,
}: {
  item: ToolImageItem;
  src?: string;
  zh: boolean;
  onOpen(): void;
}) {
  const name = item.filename || item.actionLabel;
  return (
    <div className={styles.expandedImageFrame}>
      {src && (
        <img
          src={src}
          alt={name}
          draggable={false}
          className={styles.expandedImage}
          onClick={onOpen}
        />
      )}
      <div className={styles.imageMeta}>
        <span>{formatImageMeta(item.receipt)}</span>
        {src && (
          <button type="button" className={styles.fileLink} onClick={onOpen}>
            {zh ? "放大预览" : "Expand"}
          </button>
        )}
      </div>
    </div>
  );
}

export function ViewImageLightbox({
  items,
  urls,
  index,
  zh,
  onIndexChange,
  onClose,
}: {
  items: readonly ToolImageItem[];
  urls: Readonly<Record<string, string>>;
  index: number;
  zh: boolean;
  onIndexChange(next: number): void;
  onClose(): void;
}) {
  const current = items[index];
  if (!current) return null;
  const src = urls[current.rowKey];
  if (!src) return null;
  const multiple = items.length > 1;
  const go = (delta: number) => {
    const next = (index + delta + items.length) % items.length;
    onIndexChange(next);
  };

  return createPortal(
    <ImageLightbox
      src={src}
      alt={current.filename || current.actionLabel}
      title={current.filename || (zh ? "图片预览" : "Image preview")}
      closeLabel={zh ? "关闭预览" : "Close preview"}
      onClose={onClose}
      counter={multiple ? (zh ? `${current.index} / ${current.total}` : `${current.index} of ${current.total}`) : undefined}
      onPrev={multiple ? () => go(-1) : undefined}
      onNext={multiple ? () => go(1) : undefined}
      prevLabel={zh ? "上一张" : "Previous image"}
      nextLabel={zh ? "下一张" : "Next image"}
    />,
    document.body,
  );
}
