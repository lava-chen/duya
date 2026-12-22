/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StateEntryRecord } from "@duya-ai/protocol";
import { CODING_PROTOCOL_ID, CODING_TRAITS } from "../../../protocol.js";
import { createInitialProjection } from "../../../presentation/projection.js";
import { activateUi, UiSessionTimeline } from "./activation";
import { groupCodingTools } from "./tool-groups";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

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

it("keeps streamed calls inside the existing tool group through commit, while prose starts a new group", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const entries = fixture().slice(0, 3);
  projection.entries = entries;
  const stream = {
    callId: "live", actorId: "actor", kind: "model" as const, text: "", thinking: "Live reasoning",
    toolCalls: { write: { id: "write", name: "write", argsText: '{"path":"next.ts"}' } },
    stdout: "", stderr: "", rawChunks: [], lastChunkIndex: 0,
  };
  const activated = activateUi({});
  const view = render(<UiSessionTimeline projection={{ ...projection, ephemeralByCallId: { live: stream } }} activated={activated} />);
  const groups = () => view.container.querySelectorAll<HTMLElement>("[data-duya-tool-run]");
  expect(groups()).toHaveLength(1);
  const summary = within(groups()[0]).getByText(/Wrote next.ts, 1 failed, 1 pending/);
  fireEvent.click(summary);
  const openGroup = summary.closest("details");
  expect(openGroup?.open).toBe(true);
  expect(screen.getByText("Live reasoning")).toBeTruthy();

  view.rerender(<UiSessionTimeline projection={{ ...projection, entries: [...entries, {
    ...entries[0], entry_id: "committed", data: {
      kind: "conversation.assistant_turn", sourceCallId: "live",
      content: [{ type: "tool_use", id: "write", name: "write", input: { path: "next.ts" } }],
    },
  }] }} activated={activated} />);
  expect(groups()).toHaveLength(1);
  expect(within(groups()[0]).getByText(/Wrote next.ts, 1 failed, 1 pending/).closest("details")).toBe(openGroup);
  expect(openGroup?.open).toBe(true);

  view.rerender(<UiSessionTimeline projection={{ ...projection, ephemeralByCallId: {
    live: { ...stream, text: "Visible prose", displayOrder: [{ kind: "text", text: "Visible prose" }, { kind: "tool", id: "write" }] },
  } }} activated={activated} />);
  expect(groups()).toHaveLength(2);
  expect(within(groups()[1]).getByText("Wrote next.ts, 1 pending")).toBeTruthy();
});

it("shows applied edit totals on the collapsed tool group and opens a unified snippet diff", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const [turn, result] = fixture();
  projection.entries = [
    { ...turn, data: { kind: "conversation.assistant_turn", content: [{
      type: "tool_use", name: "edit", id: "change",
      input: { path: "/workspace/folder/test.md", oldText: "Before\nShared\nOutdated\nTail", newText: "After\nShared\nFresh\nMore\nTail" },
    }] } },
    { ...result, data: { kind: "conversation.tool_result", toolCallId: "change", toolName: "edit", ok: true, output: { bytes: 4 } } },
  ];
  const { container } = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  const group = container.querySelector<HTMLElement>("[data-duya-tool-run] > details > summary")!;
  expect(within(group).getByText("+3").getAttribute("data-change")).toBe("add");
  expect(within(group).getByText("−2").getAttribute("data-change")).toBe("remove");
  fireEvent.click(group);
  const edit = screen.getByText("Edited", { exact: true }).closest("summary")!;
  fireEvent.click(edit);
  const diff = screen.getByRole("region", { name: "Edit diff (snippet line numbers)" });
  expect(within(diff).getByText("Shared").closest("[data-change]")?.getAttribute("data-change")).toBe("context");
  expect(within(diff).getByText("Outdated").closest("[data-change]")?.getAttribute("data-change")).toBe("remove");
  expect(within(diff).getByText("More").closest("[data-change]")?.getAttribute("data-change")).toBe("add");
  expect(screen.getByText("/workspace/folder/test.md")).toBeTruthy();
  expect(screen.queryByText(/"bytes"/)).toBeNull();
});

it("shows batch edit totals and labels independent diff hunks", () => {
  const projection=createInitialProjection("actor",CODING_PROTOCOL_ID,"ACTIVE",[...CODING_TRAITS]);
  const [turn,result]=fixture();
  projection.entries=[
    {...turn,data:{kind:"conversation.assistant_turn",content:[{type:"tool_use",name:"edit",id:"batch",
      input:{path:"/workspace/edits.md",edits:[{oldText:"old first",newText:"new first"},{oldText:"old second",newText:"new second"}]},
    }]}},
    {...result,data:{kind:"conversation.tool_result",toolCallId:"batch",toolName:"edit",ok:true,output:{replacements:2}}},
  ];
  const {container}=render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  const group=container.querySelector<HTMLElement>("[data-duya-tool-run] > details > summary")!;
  expect(within(group).getByText("+2")).toBeTruthy();
  expect(within(group).getByText("−2")).toBeTruthy();
  fireEvent.click(group);
  fireEvent.click(screen.getByText("Edited",{exact:true}).closest("summary")!);
  const diff=screen.getByRole("region",{name:"Edit diff (snippet line numbers)"});
  expect(within(diff).getByText("Edit 1")).toBeTruthy();
  expect(within(diff).getByText("Edit 2")).toBeTruthy();
});

it("does not claim bytes were written for an unchanged replacement", () => {
  const projection=createInitialProjection("actor",CODING_PROTOCOL_ID,"ACTIVE",[...CODING_TRAITS]);
  const [turn,result]=fixture();
  projection.entries=[
    {...turn,data:{kind:"conversation.assistant_turn",content:[{type:"tool_use",name:"write",id:"same",
      input:{path:"/workspace/same.txt",mode:"replace",data:"unchanged"},
    }]}},
    {...result,data:{kind:"conversation.tool_result",toolCallId:"same",toolName:"write",ok:true,output:{changed:false}}},
  ];
  const {container}=render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  const group=container.querySelector<HTMLElement>("[data-duya-tool-run] > details > summary")!;
  expect(within(group).getByText("1 unchanged")).toBeTruthy();
  expect(within(group).queryByText("+1")).toBeNull();
});

it("counts lines written on the row and group without claiming a net diff", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const [turn, result] = fixture();
  projection.entries = [
    { ...turn, data: { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", name: "write", id: "write", input: { path: "/workspace/actual.md", data: "# Actual content\nsecond row\n" } },
    ] } },
    { ...result, data: { kind: "conversation.tool_result", toolCallId: "write", toolName: "write", ok: true, output: { bytes_written: 28 } } },
  ];
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  fireEvent.click(screen.getByText("Wrote actual.md"));
  fireEvent.click(screen.getByText("Wrote", { exact: true }).closest("summary")!);
  const content = screen.getByRole("region", { name: "Written content" });
  expect(within(content).getByText("# Actual content")).toBeTruthy();
  expect(within(content).getByText("second row")).toBeTruthy();
  expect(screen.getAllByText("+2")).toHaveLength(2);
  expect(screen.queryByText("−2")).toBeNull();
  expect(screen.getAllByTitle("Write counts lines written, not net lines added")).toHaveLength(2);
  expect(screen.queryByText(/bytes_written/)).toBeNull();
});

it("keeps live and reloaded model audit entries out of chat and preserves tool grouping", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const original = fixture();
  projection.entries = original;
  const activated = activateUi({});
  const { container, rerender } = render(<UiSessionTimeline projection={projection} activated={activated} />);
  const groupLabel = "Ran 1 command, Read README.md, 1 failed";
  expect(screen.getByText(groupLabel)).toBeTruthy();

  const auditEntries = ["coding.context_content", "coding.context_version", "coding.model_request", "coding.model_response"]
    .map((kind, i) => ({ ...original[1]!, kind, entry_id: `audit-${i}`, data: { secret: "Model audit only" } }));
  const reloaded = { ...projection, entries: [...original.slice(0, 2), ...auditEntries, ...original.slice(2)] };
  rerender(<UiSessionTimeline projection={reloaded} activated={activated} />);

  expect(screen.getByText(groupLabel)).toBeTruthy();
  expect(screen.getByText("Before the tools")).toBeTruthy();
  expect(screen.getByText("After the tools")).toBeTruthy();
  expect(container.querySelectorAll("[data-duya-tool-run]")).toHaveLength(2);
  expect(screen.queryByText(/Model audit only|coding\.model_request/)).toBeNull();

  rerender(<UiSessionTimeline projection={reloaded} activated={activated} rawMode />);
  expect(screen.queryByText(/Model audit only|coding\.model_request/)).toBeNull();
});

it("names spawned agents without presenting failed or pending requests as started", () => {
  const [call, result] = fixture();
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = [
    { ...call, data: { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "ok", name: "spawn_agent", input: { name: "Draft name" } },
      { type: "tool_use", id: "pending", name: "spawn_agent", input: { name: "Next worker" } },
      { type: "tool_use", id: "failed", name: "spawn_agent", input: {} },
    ] } },
    { ...result, data: { kind: "conversation.tool_result", toolCallId: "ok", toolName: "spawn_agent",
      ok: true, output: { name: "Architecture review", child_actor_id: "child" } } },
    { ...result, entry_seq: 3, entry_id: "failed", data: { kind: "conversation.tool_result",
      toolCallId: "failed", toolName: "spawn_agent", ok: false, error: "Permission denied", output: null } },
  ];
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  const summary = screen.getByText(/Started Architecture review, Starting Next worker, Could not start subagent/);
  fireEvent.click(summary);
  expect(screen.queryByText("spawn_agent")).toBeNull();
  expect(screen.getByText("Architecture review")).toBeTruthy();
  expect(screen.getByText("Next worker")).toBeTruthy();
});

it("opens the existing child panel from the collapsed tool summary using a successful receipt only", () => {
  const [, result] = fixture();
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = [
    { ...result, data: { kind: "conversation.tool_result", toolCallId: "ok", toolName: "spawn_agent",
      ok: true, output: { name: "Architecture review", child_actor_id: "confirmed-child" } } },
    { ...result, entry_id: "old", entry_seq: 3, data: { kind: "conversation.tool_result",
      toolCallId: "old", toolName: "spawn_agent", ok: true, output: { name: "Old receipt" } } },
    { ...result, entry_id: "failed", entry_seq: 4, data: { kind: "conversation.tool_result",
      toolCallId: "failed", toolName: "spawn_agent", ok: false, output: { name: "Failed", child_actor_id: "ignore" } } },
  ];
  const openSubagent = vi.fn();
  const view = render(<UiSessionTimeline projection={projection} activated={activateUi({})} openSubagent={openSubagent} />);
  const group = view.container.querySelector(".duya-tool-group") as HTMLDetailsElement;
  const summary = group.querySelector("summary")!;
  const link = within(summary).getByRole("button", { name: "Open Architecture review child session" });
  link.focus();
  expect(document.activeElement).toBe(link);
  fireEvent.click(link);
  expect(openSubagent).toHaveBeenCalledExactlyOnceWith("confirmed-child");
  expect(group.open).toBe(false);
  expect(within(summary).getAllByRole("button")).toHaveLength(1);
  expect(within(summary).getByText(/Started Old receipt/)).toBeTruthy();
});


it("keeps Skill and Code Mode journals in diagnostics, not the normal timeline", () => {
  const entries = fixture();
  const audit = ["coding.skill_catalog_window", "codemode.started", "codemode.invocation.completed", "codemode.failed"];
  entries.splice(2, 0, ...audit.map((kind, i) => ({ ...entries[1], entry_id: `audit-${i}`, kind,
    data: { kind, marker: "audited-only" } })));
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = entries;
  const activated = activateUi({});
  const view = render(<UiSessionTimeline projection={projection} activated={activated} />);
  for (const kind of audit) expect(view.container.querySelector(`[data-duya-entry="${kind}"]`)).toBeNull();
  expect(groupCodingTools(entries).map(s => s.kind)).toEqual(["entry", "tools", "entry", "tools"]);
  view.rerender(<UiSessionTimeline projection={projection} activated={activated} rawMode />);
  for (const kind of audit) expect(view.container.querySelector(`[data-duya-entry="${kind}"]`)).not.toBeNull();
});

it("shows both MCP forms with real target and status, hiding discovery handles and schemas", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const [turn, result] = fixture();
  projection.entries = [
    { ...turn, data: { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "search", name: "tool_search", input: { query: "issues" } },
    ] } },
    { ...result, data: { kind: "conversation.tool_result", toolCallId: "search", toolName: "tool_search", ok: true,
      output: { matched: [{ tool_ref: "opaque-handle", namespace: "github", name: "list_issues", inputSchema: { secretSchemaField: true } }] } } },
    { ...turn, entry_id: "calls", data: { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "direct", name: "mcp__github__read_issue", input: { id: 2 } },
      { type: "tool_use", id: "deferred", name: "call_capability", input: { tool_ref: "opaque-handle", arguments: { state: "open" } } },
    ] } },
    { ...result, entry_id: "failure", data: { kind: "conversation.tool_result", toolCallId: "deferred", toolName: "call_capability",
      mcpTarget: { server: "github", tool: "list_open_issues" }, ok: false, error: "Service unavailable" } },
  ];
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(screen.getByText(/Call read issue · Call list open issues · 2 calls/)).toBeTruthy();
  expect(screen.getByText("Call read issue")).toBeTruthy();
  expect(screen.getByText("Call list open issues")).toBeTruthy();
  expect(screen.getByText("github / read_issue")).toBeTruthy();
  expect(screen.getByText("github / list_open_issues")).toBeTruthy();
  expect(screen.getAllByText("Arguments").every(label => label.closest("details.duya-disclosure") !== null)).toBe(true);
  expect(screen.getByText("Awaiting result")).toBeTruthy();
  expect(screen.getAllByText("Failed")).toHaveLength(1);
  expect(screen.queryByText(/opaque-handle|secretSchemaField|call_capability|mcp__github/)).toBeNull();
});

it("recovers historical hashed MCP aliases from the exact session effect, not the query text", async () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  const [turn, result] = fixture();
  const alias = "mcp__codegraph-0ddbacd1de0bc9b30ac4202a051e28904e5dd847_9cc341d1";
  projection.entries = [
    { ...turn, data: { kind: "conversation.assistant_turn", content: [
      { type: "tool_use", id: "old", name: alias, input: { query: "This query is not the tool name" } },
    ] } },
    { ...result, data: { kind: "conversation.tool_result", toolCallId: "old", toolName: alias,
      ok: true, output: "Found references" } },
  ];
  const read = vi.fn(async () => ({ "tool:e1:old": { server: "codegraph-0ddbacd1de0bc9b30ac4202a051e28904e5dd847", tool: "codegraph_explore" } }));
  render(<UiSessionTimeline projection={projection} activated={activateUi({})} readMcpCallTargets={read} />);
  expect(await screen.findAllByText("Call codegraph explore")).toHaveLength(2);
  expect(screen.getByText("codegraph-0ddbacd1de0bc9b30ac4202a051e28904e5dd847 / codegraph_explore")).toBeTruthy();
  expect(read).toHaveBeenCalledExactlyOnceWith(["tool:e1:old"]);
  expect(screen.queryByText(alias)).toBeNull();
});

function pngReceipt(marker = 0) {
  const base64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGNk0PjAwMDAxMDAgKAAFCwBHofLL1MAAAAASUVORK5CYII=";
  const bytes = Math.ceil((base64.replace(/=+$/, "").length * 3) / 4);
  return { kind: "coding.view_image" as const, mimeType: "image/png" as const, bytes, width: 2 + marker, height: 3, base64 };
}

function viewImageEntries(count: number): StateEntryRecord[] {
  const calls = Array.from({ length: count }, (_, i) => ({
    type: "tool_use", id: `img-${i + 1}`, name: "view_image", input: { path: `/workspace/map_${i + 1}.png` },
  }));
  const results = Array.from({ length: count }, (_, i): StateEntryRecord => ({
    entry_id: `res-${i + 1}`, entry_seq: i + 2, actor_id: "actor", parent_id: null, created_at_ms: 1,
    kind: "conversation.tool_result",
    data: { kind: "conversation.tool_result", toolCallId: `img-${i + 1}`, toolName: "view_image", ok: true, output: pngReceipt(i) } as StateEntryRecord["data"],
  }));
  return [
    {
      entry_id: "turn-img", entry_seq: 1, actor_id: "actor", parent_id: null, created_at_ms: 1,
      kind: "conversation.assistant_turn",
      data: { kind: "conversation.assistant_turn", content: calls } as StateEntryRecord["data"],
    },
    ...results,
  ];
}

it("renders view_image thumbnails, hover preview, and lightbox navigation without toggling groups", async () => {
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 24, 24));
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  }
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = viewImageEntries(4);
  const openFile = vi.fn();
  const { container } = render(
    <UiSessionTimeline projection={projection} activated={activateUi({})} workspace="/workspace" openFile={openFile} />,
  );

  const group = container.querySelector<HTMLDetailsElement>("[data-duya-tool-run] > details")!;
  const summary = group.querySelector("summary")!;
  expect(within(summary).getByText("Viewed 4 images")).toBeTruthy();
  expect(container.textContent).not.toContain("iVBORw0KGgo");

  const strip = summary.querySelector("[data-duya-tool-images]")!;
  expect(within(strip).getByText("+1")).toBeTruthy();
  const groupThumbs = within(strip).getAllByRole("button");
  expect(groupThumbs).toHaveLength(3);

  fireEvent.focus(groupThumbs[1]!);
  const tip = await screen.findByRole("tooltip");
  expect(within(tip).getByText("Viewed · map_3.png")).toBeTruthy();
  expect(within(tip).getByText("3 of 4")).toBeTruthy();
  expect(within(tip).getByRole("img", { name: "map_3.png" })).toBeTruthy();

  fireEvent.click(groupThumbs[1]!);
  expect(group.open).toBe(false);
  const dialog = await screen.findByRole("dialog", { name: "map_3.png" });
  expect(dialog.classList.contains("duya-image-lightbox")).toBe(true);
  expect(within(dialog).getByText("3 of 4")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
  expect(screen.getByRole("dialog", { name: "map_4.png" })).toBeTruthy();
  expect(within(screen.getByRole("dialog")).getByText("4 of 4")).toBeTruthy();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close preview" }));
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(summary);
  expect(group.open).toBe(true);
  const rowDetails = within(group).getByText("map_2.png").closest("details")!;
  const rowThumb = within(rowDetails.querySelector("summary")!).getByRole("button", { name: "Preview map_2.png (2 of 4)" });
  fireEvent.focus(rowThumb);
  const rowTip = await screen.findByRole("tooltip");
  expect(within(rowTip).getByText("Viewed · map_2.png")).toBeTruthy();
  expect(within(rowTip).getByText("2 of 4")).toBeTruthy();

  fireEvent.click(rowThumb);
  expect(rowDetails.open).toBe(false);
  expect(await screen.findByRole("dialog", { name: "map_2.png" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Close preview" }));

  fireEvent.click(within(rowDetails).getByText("map_2.png").closest("summary")!);
  expect(rowDetails.open).toBe(true);
  expect(within(rowDetails).getByRole("img", { name: "map_2.png" })).toBeTruthy();
  expect(within(rowDetails).getByText(/PNG · 3 × 3 ·/)).toBeTruthy();
  expect(within(rowDetails).queryByText(/"mimeType"/)).toBeNull();
  fireEvent.click(within(rowDetails).getByRole("button", { name: "Open file · map_2.png" }));
  expect(openFile).toHaveBeenCalledWith("map_2.png", undefined);
});

it("falls back cleanly when view_image failed or lacks valid receipt bytes", () => {
  const projection = createInitialProjection("actor", CODING_PROTOCOL_ID, "ACTIVE", [...CODING_TRAITS]);
  projection.entries = [
    {
      entry_id: "turn-bad-img", entry_seq: 1, actor_id: "actor", parent_id: null, created_at_ms: 1,
      kind: "conversation.assistant_turn",
      data: { kind: "conversation.assistant_turn", content: [
        { type: "tool_use", id: "bad-1", name: "view_image", input: { path: "/workspace/missing.png" } },
        { type: "tool_use", id: "bad-2", name: "view_image", input: { path: "/workspace/redacted.png" } },
      ] } as StateEntryRecord["data"],
    },
    {
      entry_id: "res-bad-1", entry_seq: 2, actor_id: "actor", parent_id: null, created_at_ms: 1,
      kind: "conversation.tool_result",
      data: { kind: "conversation.tool_result", toolCallId: "bad-1", toolName: "view_image", ok: false, error: "File not found", output: null } as StateEntryRecord["data"],
    },
    {
      entry_id: "res-bad-2", entry_seq: 3, actor_id: "actor", parent_id: null, created_at_ms: 1,
      kind: "conversation.tool_result",
      data: { kind: "conversation.tool_result", toolCallId: "bad-2", toolName: "view_image", ok: true, output: { mimeType: "image/png" } } as StateEntryRecord["data"],
    },
  ];
  const { container } = render(<UiSessionTimeline projection={projection} activated={activateUi({})} />);
  expect(container.querySelector("[data-duya-tool-images]")).toBeNull();
  expect(screen.getByText(/Viewed 2 images, 1 failed/)).toBeTruthy();
  fireEvent.click(screen.getByText(/Viewed 2 images, 1 failed/).closest("summary")!);
  expect(screen.getByText("missing.png")).toBeTruthy();
  expect(screen.getByText("redacted.png")).toBeTruthy();
  expect(screen.getByText("File not found")).toBeTruthy();
});
