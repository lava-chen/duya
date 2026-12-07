/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "../../../protocol.js";
import { createInitialProjection } from "../../../presentation/projection.js";
import { activateUi, UiSessionTimeline } from "./activation";
import { groupCodingTools } from "./tool-groups";

afterEach(cleanup);

function fixture(): StateEntryRecord[] {
  function e(n: number, kind: string, payload: Record<string, unknown>): StateEntryRecord {
    return { entry_id: `e${n}`, entry_seq: n, actor_id: "actor", parent_id: null, created_at_ms: 1,
      kind, data: { kind, ...payload } as StateEntryRecord["data"] };
  }
  return [
    e(1, "conversation.assistant_turn", { content: [
      { type: "text", text: "Before the tools" },
      { type: "tool_use", id: "run", name: "bash", input: { command: "pwd" } },
      { type: "tool_use", id: "read", name: "read", input: { path: "/workspace/README.md" } },
    ] }),
    e(2, "conversation.tool_result", { toolCallId: "read", toolName: "read", ok: true, output: { data: "Read output" } }),
    e(3, "conversation.tool_result", { toolCallId: "run", toolName: "bash", ok: false, output: { exit_code: 1, stderr: "One command error" }, error: "exit code 1" }),
    e(4, "conversation.assistant_turn", { content: [{ type: "text", text: "After the tools" }] }),
    e(5, "conversation.tool_result", { toolCallId: "orphan", toolName: "bash", ok: true, output: { stdout: "Orphan output" } }),
  ];
}

it("pairs out-of-order results with their calls and keeps prose in order", () => {
  const layout = groupCodingTools(fixture());
  expect(layout.map(s => s.kind)).toEqual(["entry", "tools", "entry", "tools"]);
  const run = layout[1];
  if (run.kind !== "tools") throw new Error("No tool group");
  expect(run.rows.map(row => [row.name, row.result?.toolCallId])).toEqual([["bash", "run"], ["read", "read"]]);
});

it("does not split a tool group on reasoning or whitespace, only visible assistant text", () => {
  const entries = fixture();
  const before = entries[0];
  if (!before.data || typeof before.data !== "object" || Array.isArray(before.data)) throw new Error("Invalid fixture");
  const blocks = before.data.content;
  if (!Array.isArray(blocks)) throw new Error("Invalid fixture content");
  blocks.splice(2, 0, { type: "thinking", text: "Inspecting the workspace" }, { type: "text", text: "  \n" });
  entries.splice(3, 0, {
    ...before, entry_id: "reasoning-only", data: {
      kind: "conversation.assistant_turn", content: [{ type: "thinking", text: "Preparing another command" }],
    },
  }, {
    ...before, entry_id: "next-call", data: {
      kind: "conversation.assistant_turn", content: [{ type: "tool_use", id: "more", name: "bash", input: { command: "pwd" } }],
    },
  }, {
    ...entries[1], entry_id: "next-result", data: {
      kind: "conversation.tool_result", toolCallId: "more", toolName: "bash", ok: true, output: { stdout: "More output" },
    },
  });
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = entries;
  const view = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  const groups = view.container.querySelectorAll("[data-duya-tool-run]");
  expect(groups).toHaveLength(2);
  expect(within(groups[0] as HTMLElement).getByText("Ran 2 commands, Read README.md, 1 failed")).toBeTruthy();
  expect(screen.getByText("Inspecting the workspace")).toBeTruthy();
  expect(screen.getByText("Preparing another command")).toBeTruthy();
  expect(Array.from(view.container.firstElementChild!.children).filter(node =>
    node.hasAttribute("data-duya-tool-run") || node.textContent === "After the tools").map(node =>
    node.hasAttribute("data-duya-tool-run") ? "tools" : "text")).toEqual(["tools", "text", "tools"]);
});

it("does not expose inbox entries in chat or split a tool group", () => {
  const entries = fixture();
  entries.splice(2, 0, {
    ...entries[1], entry_id: "inbox", kind: "coding.inbox.item", data: {
      kind: "coding.inbox.item", id: "job", source: "bash", status: "succeeded", label: "Inbox only", atMs: 1,
    },
  });
  expect(groupCodingTools(entries).map(segment => segment.kind)).toEqual(["entry", "tools", "entry", "tools"]);
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = entries;
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(screen.queryByText("Inbox only")).toBeNull();
});

it("collapses each group and command output separately while exposing failures", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = fixture();
  const view = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(screen.getByText("Before the tools")).toBeTruthy();
  expect(screen.getByText("After the tools")).toBeTruthy();
  const summary = screen.getByText("Ran 1 command, Read README.md, 1 failed").closest("summary")!;
  const group = summary.closest("details")!;
  expect(group.open).toBe(false);
  fireEvent.click(summary);
  expect(group.open).toBe(true);
  const failed = screen.getByText("Failed", { exact: true }).closest("summary")!;
  expect(failed.closest("details")?.open).toBe(false);
  fireEvent.click(failed);
  expect(failed.closest("details")?.open).toBe(true);
  expect(screen.getByText("One command error")).toBeTruthy();
  expect(screen.getByText("pwd", { selector: "code" })).toBeTruthy();
  expect(view.container.querySelectorAll("[data-duya-tool-run]")).toHaveLength(2);
});

it("keeps turn states in the raw view and explains an outdated Kernel in chat", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const [turn] = fixture();
  const syscallError = "unknown harness syscall: actors.capabilities_self";
  projection.entries = [
    { ...turn, kind: "coding.turn_state", data: { kind: "coding.turn_state", turnId: "t1", status: "failed" } },
    { ...turn, entry_id: "err", kind: "common.system_note",
      data: { kind: "common.system_note", reason: "error", detail: { message: syscallError, turnId: "t1" } } },
  ];
  const activated = activateUi({});
  const view = render(<UiSessionTimeline projection={projection} activated={activated} />);
  expect(view.container.querySelector('[data-duya-entry="coding.turn_state"]')).toBeNull();
  expect(screen.getByText(/The connected Duya Kernel is out of date/)).toBeTruthy();
  expect(screen.queryByText(/unknown harness syscall/)).toBeNull();
  view.rerender(<UiSessionTimeline projection={projection} activated={activated} rawMode />);
  expect(view.container.querySelector('[data-duya-entry="coding.turn_state"]')).not.toBeNull();
  expect(screen.getByText(/unknown harness syscall/)).toBeTruthy();
});

it("opens an in-workspace file from an expanded tool item", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = fixture();
  const openFile = vi.fn();
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} workspace="/repo" openFile={openFile} />);
  fireEvent.click(screen.getByText("Ran 1 command, Read README.md, 1 failed").closest("summary")!);
  fireEvent.click(screen.getByText("README.md", { exact: true }).closest("summary")!);
  fireEvent.click(screen.getByRole("button", { name: "Open file · README.md" }));
  expect(openFile).toHaveBeenCalledWith("README.md", undefined);
});

it("renders permission updates and cancellations as neutral status, keeping raw details in diagnostics", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const [first, second] = fixture();
  projection.entries = [
    { ...first, kind: "common.system_note",
      data: { kind: "common.system_note", reason: "config_changed", detail: { type: "capabilities_changed", visibleTools: ["internal_test_tool"] } } },
    { ...second, kind: "common.system_note",
      data: { kind: "common.system_note", reason: "cancelled", detail: { reason: "cancelled" } } },
  ];
  const activated = activateUi({});
  const view = render(<UiSessionTimeline projection={projection} activated={activated} />);
  expect(screen.getByText("Session permissions updated")).toBeTruthy();
  expect(screen.getByText("Turn stopped")).toBeTruthy();
  expect(screen.queryByText(/internal_test_tool/)).toBeNull();
  view.rerender(<UiSessionTimeline projection={projection} activated={activated} rawMode />);
  expect(screen.getByText(/internal_test_tool/)).toBeTruthy();
});

it("routes Markdown file links to the file panel without changing external URLs", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const entry = fixture()[0];
  projection.entries = [{ ...entry, data: { kind: "conversation.assistant_turn", content: [{
    type: "text", text: "[Source](/repo/src/a.ts#L12) [Readme](README.md:4) [File URL](file:///repo/docs/a%20b.md#L7) [External](https://example.com) [Outside](/elsewhere/a.ts) [Escape](src/%2E%2E/a.ts)",
  }] } }];
  const openFile = vi.fn();
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} workspace="/repo" openFile={openFile} />);
  for (const name of ["Source", "Readme", "File URL"]) fireEvent.click(screen.getByRole("button", { name }));
  expect(openFile.mock.calls).toEqual([["src/a.ts", 12], ["README.md", 4], ["docs/a b.md", 7]]);
  expect(screen.getByRole("link", { name: "External" }).getAttribute("href")).toBe("https://example.com");
  for (const name of ["Outside", "Escape"]) expect(screen.getByText(name).closest("a,button")).toBeNull();
});
