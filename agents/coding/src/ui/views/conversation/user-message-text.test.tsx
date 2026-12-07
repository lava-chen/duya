/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { activateUi, UiSessionTimeline } from "../../workbench/runtime/activation";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "../../../protocol.js";
import { createInitialProjection } from "../../../presentation/projection";

afterEach(cleanup);

it("renders headings and code in user messages through the same markdown service", () => {
  const projection = createInitialProjection("user-markdown", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = [{ actor_id: projection.actorId, entry_id: "m", entry_seq: 1, parent_id: null, created_at_ms: 1,
    kind: "conversation.user_msg", data: { kind: "conversation.user_msg", content: [
      { type: "text", text: "## My plan\n\n**Important** detail.\n\n```sh\necho sample\n```" },
    ] },
  }];
  const { container } = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(screen.getByRole("heading", { name: "My plan" })).toBeTruthy();
  expect(container.querySelector("strong")?.textContent).toBe("Important");
  expect(screen.getByText("echo sample").closest("code")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});
