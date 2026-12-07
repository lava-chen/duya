/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useConversationScroll } from "./use-conversation-scroll";

afterEach(cleanup);

function View({ session, count }: { session: string; count: number }) {
  const { scrollRegion, timeline, atBottom, trackScroll, scrollToBottom } =
    useConversationScroll(session, count);
  return <div ref={scrollRegion} onScroll={trackScroll} data-testid="viewport">
    <div ref={timeline}>{count}</div>
    {!atBottom && <button onClick={scrollToBottom}>Latest</button>}
  </div>;
}

it("follows a focused session, preserves reading position, and jumps when switching back", () => {
  const view = render(<View session="a" count={3} />);
  const node = screen.getByTestId("viewport");
  let height = 500;
  Object.defineProperties(node, {
    scrollHeight: { get: () => height },
    clientHeight: { value: 100 },
    scrollTop: {
      get: () => top,
      set: (value: number) => { top = Math.max(0, Math.min(value, height - 100)); },
    },
  });
  let top = 0;
  view.rerender(<View session="b" count={3} />);
  expect(node.scrollTop).toBe(400);

  height = 550;
  view.rerender(<View session="b" count={4} />);
  expect(node.scrollTop).toBe(450);

  node.scrollTop = 150;
  fireEvent.scroll(node);
  height = 650;
  view.rerender(<View session="b" count={5} />);
  expect(node.scrollTop).toBe(150);
  expect(screen.getByRole("button", { name: "Latest" })).toBeTruthy();

  view.rerender(<View session="a" count={5} />);
  expect(node.scrollTop).toBe(550);
  expect(screen.queryByRole("button", { name: "Latest" })).toBeNull();
});
