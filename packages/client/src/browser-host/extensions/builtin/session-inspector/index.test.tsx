/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createInitialProjection } from "../../../../core/index.js";
import { activateUi, UiShellHost } from "../../../runtime/activation";

afterEach(cleanup);
it("opens session details with live tool calls", () => {
  const projection = createInitialProjection("main", null);
  projection.ephemeralByCallId.call = { callId: "call", actorId: "main", kind: "model", text: "", thinking: "", toolCalls: { t: { id: "t", name: "read_file", argsText: "example" } }, stdout: "", stderr: "", rawChunks: [], lastChunkIndex: 0 };
  const activated = activateUi({});
  expect(activated.registry.resolvePanelPage("builtin.session-details")).toBeTruthy();
  render(<UiShellHost activated={activated} projection={projection} />);
  fireEvent.click(screen.getByLabelText("Open command palette"));
  fireEvent.click(screen.getByText("Panel: Session details"));
  fireEvent.click(screen.getByText("read_file · Running"));
  expect(screen.getByText("example")).toBeTruthy();
  expect(screen.getByText("Unavailable")).toBeTruthy();
});

it("shows the descendant tree, completed tool input and output, and usage", () => {
  const projection = createInitialProjection("main", null);
  projection.entries = [
    { actor_id: "main", entry_id: "1", entry_seq: 1, parent_id: null, kind: "conversation.assistant_turn", created_at_ms: 1, data: { kind: "conversation.assistant_turn", sourceCallId: "c", modelProfile: "m", stopReason: "tool_use", content: [{ type: "tool_use", id: "t", name: "read", input: { path: "a.txt" } }], usage: { inputTokens: 100, outputTokens: 5 } } },
    { actor_id: "main", entry_id: "2", entry_seq: 2, parent_id: "1", kind: "conversation.tool_result", created_at_ms: 2, data: { kind: "conversation.tool_result", toolCallId: "t", toolName: "read", ok: true, output: "file contents" } },
    { actor_id: "main", entry_id: "3", entry_seq: 3, parent_id: "2", kind: "conversation.assistant_turn", created_at_ms: 3, data: { kind: "conversation.assistant_turn", sourceCallId: "d", modelProfile: "m", stopReason: "end_turn", content: [], usage: { inputTokens: 120, outputTokens: 7 } } },
  ];
  const summary = (actorId: string, parentActorId: string | null) => ({ actorId, parentActorId, title: actorId, protocol: null, traits: [], status: "ACTIVE" as const, workspace: null, cpSeq: 0, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 });
  render(<UiShellHost activated={activateUi({})} projection={projection} sessions={[summary("main", null), summary("child", "main"), summary("grandchild", "child")]} />);
  fireEvent.click(screen.getByText("Session details"));
  expect(screen.getByText("grandchild · ACTIVE")).toBeTruthy();
  fireEvent.click(screen.getByText("read · OK"));
  const tool = screen.getByText("read · OK").parentElement!;
  expect(within(tool).getByText(/a.txt/)).toBeTruthy();
  expect(within(tool).getByText(/file contents/)).toBeTruthy();
  expect(screen.getByText("Reported input: 220 · Output: 12")).toBeTruthy();
  expect(screen.getByText("Latest reported input: 120")).toBeTruthy();
  expect(screen.getByText("Context window unavailable")).toBeTruthy();
});

it("navigates a child session through the session hub", async () => {
  const { SessionStore } = await import("../../../../core/index.js");
  const { UiSessionHub } = await import("../../../../core/index.js");
  const { waitFor } = await import("@testing-library/react");
  const summary = (actorId: string, parentActorId: string | null) => ({ actorId, parentActorId, title: actorId, protocol: null, traits: [], status: "ACTIVE" as const, workspace: "/repo", cpSeq: 0, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 });
  const client = {
    listSessionSummaries: async () => [summary("main", null), summary("child", "main")],
    openSession: async (actorId: string) => ({ actorId, store: new SessionStore(actorId, null, "ACTIVE", []), close: async () => {} }),
  };
  const hub = new UiSessionHub({ client: client as unknown as import("../../../../core/index.js").DuyaSessionClient });
  await hub.refreshSummaries(); await hub.openOrFocus("main");
  const view = render(<UiShellHost activated={activateUi({})} hub={hub} />);
  fireEvent.click(screen.getByText("Session details"));
  fireEvent.click(screen.getByText("child · ACTIVE"));
  await waitFor(() => expect(hub.getSnapshot().activeActorId).toBe("child"));
  view.unmount(); await hub.dispose();
});
