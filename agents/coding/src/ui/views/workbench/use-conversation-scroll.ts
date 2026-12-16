import { useCallback, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_THRESHOLD = 24;

export function useConversationScroll(scope: string, revision: unknown) {
  const scrollRegion = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const rafId = useRef<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  const cancelFollow = useCallback(() => {
    if (rafId.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId.current);
      rafId.current = null;
    }
  }, []);

  const trackScroll = useCallback(() => {
    const node = scrollRegion.current;
    if (!node) return;
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < BOTTOM_THRESHOLD;
    if (!following.current) cancelFollow();
    setAtBottom(following.current);
  }, [cancelFollow]);

  const scrollToBottom = useCallback(() => {
    cancelFollow();
    const node = scrollRegion.current;
    if (!node) return;
    following.current = true;
    node.scrollTop = node.scrollHeight;
    setAtBottom(true);
  }, [cancelFollow]);

  const followIfPinned = useCallback(() => {
    if (!following.current) return;
    // Coalesce burst token & ResizeObserver updates to at most one layout pass per frame
    // in browser environments; keep synchronous fallback when ResizeObserver is absent (e.g. jsdom).
    if (typeof ResizeObserver !== "undefined" && typeof requestAnimationFrame === "function") {
      if (rafId.current !== null) return;
      rafId.current = requestAnimationFrame(() => {
        rafId.current = null;
        if (following.current) scrollToBottom();
      });
      return;
    }
    scrollToBottom();
  }, [scrollToBottom]);

  useLayoutEffect(() => {
    // This viewport is reused across sessions, even when entry counts match.
    following.current = true;
    setAtBottom(true);
    scrollToBottom();
    const viewport = scrollRegion.current;
    const content = timeline.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return () => cancelFollow();
    // Images, syntax highlighting, and composer changes can resize after render.
    const observer = new ResizeObserver(followIfPinned);
    observer.observe(viewport);
    observer.observe(content);
    return () => {
      observer.disconnect();
      cancelFollow();
    };
  }, [scope, followIfPinned, scrollToBottom, cancelFollow]);

  useLayoutEffect(() => {
    followIfPinned();
  }, [revision, followIfPinned]);

  return { scrollRegion, timeline, atBottom, trackScroll, scrollToBottom };
}
