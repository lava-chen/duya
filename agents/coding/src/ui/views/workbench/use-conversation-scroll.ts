import { useCallback, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_THRESHOLD = 24;

export function useConversationScroll(scope: string, revision: unknown) {
  const scrollRegion = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const trackScroll = useCallback(() => {
    const node = scrollRegion.current;
    if (!node) return;
    following.current = node.scrollHeight - node.scrollTop - node.clientHeight < BOTTOM_THRESHOLD;
    setAtBottom(following.current);
  }, []);

  const scrollToBottom = useCallback(() => {
    const node = scrollRegion.current;
    if (!node) return;
    following.current = true;
    node.scrollTop = node.scrollHeight;
    setAtBottom(true);
  }, []);

  const followIfPinned = useCallback(() => {
    if (following.current) scrollToBottom();
  }, [scrollToBottom]);

  useLayoutEffect(() => {
    // This viewport is reused across sessions, even when entry counts match.
    following.current = true;
    setAtBottom(true);
    scrollToBottom();
    const viewport = scrollRegion.current;
    const content = timeline.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;
    // Images, syntax highlighting, and composer changes can resize after render.
    const observer = new ResizeObserver(followIfPinned);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [scope, followIfPinned, scrollToBottom]);

  useLayoutEffect(() => {
    followIfPinned();
  }, [revision, followIfPinned]);

  return { scrollRegion, timeline, atBottom, trackScroll, scrollToBottom };
}
