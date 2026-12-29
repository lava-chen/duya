import React, { useLayoutEffect, useRef } from "react";
import { Icon } from "./icon";

export interface ImageLightboxProps {
  src: string;
  alt: string;
  title?: string;
  closeLabel: string;
  onClose(): void;
  counter?: string;
  onPrev?: () => void;
  onNext?: () => void;
  prevLabel?: string;
  nextLabel?: string;
}

/** Frameless full-viewport dark-scrim image lightbox with floating controls. */
export function ImageLightbox({
  src,
  alt,
  title,
  closeLabel,
  onClose,
  counter,
  onPrev,
  onNext,
  prevLabel,
  nextLabel,
}: ImageLightboxProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className="duya-image-lightbox"
      aria-label={title ?? alt}
      onCancel={event => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onClick={event => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={onPrev || onNext ? event => {
        if (event.key === "ArrowLeft" && onPrev) {
          event.preventDefault();
          onPrev();
        } else if (event.key === "ArrowRight" && onNext) {
          event.preventDefault();
          onNext();
        }
      } : undefined}
    >
      <button
        type="button"
        className="duya-image-lightbox-close"
        aria-label={closeLabel}
        onClick={onClose}
      >
        <Icon name="close" size="md" />
      </button>
      {onPrev && (
        <button
          type="button"
          className="duya-image-lightbox-nav"
          data-side="prev"
          aria-label={prevLabel ?? "Previous"}
          onClick={onPrev}
        >
          <Icon name="chevronLeft" size="md" />
        </button>
      )}
      <img src={src} alt={alt} draggable={false} className="duya-image-lightbox-img" />
      {onNext && (
        <button
          type="button"
          className="duya-image-lightbox-nav"
          data-side="next"
          aria-label={nextLabel ?? "Next"}
          onClick={onNext}
        >
          <Icon name="chevron" size="md" />
        </button>
      )}
      {counter && (
        <div className="duya-image-lightbox-counter" aria-live="polite">{counter}</div>
      )}
    </dialog>
  );
}
