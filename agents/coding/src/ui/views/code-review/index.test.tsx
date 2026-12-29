/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "../../workbench/runtime/activation";
import { createBuiltinUiExtensions } from "../index";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const SAMPLE_SESSION = {
  actorId: "a",
  protocol: null,
  traits: [],
  status: "ACTIVE" as const,
  title: null,
  workspace: "/repo",
  cpSeq: 0,
  parentActorId: null,
  forkedFromActorId: null,
  createdAtMs: 0,
  updatedAtMs: 0,
};

function createReviewHarness(patchText: string, onSend?: (text: string) => Promise<void> | void) {
  const port = {
    list: vi.fn(async () => ({
      isGitRepo: true,
      files: [{ path: "a.ts", status: "modified" as const, additions: 3, removals: 1 }],
    })),
    diff: vi.fn(async () => ({ patch: patchText })),
  };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ review: port }) });
  render(
    <UiShellHost
      activated={activated}
      projection={createInitialProjection("a", null)}
      sessions={[SAMPLE_SESSION]}
      onSend={onSend}
    />,
  );
  return { port, activated };
}

it("opens a changed file and renders its diff from the host", async () => {
  const port = { list: vi.fn(async () => ({ isGitRepo: true, files: [{ path: "a.ts", status: "modified", additions: 1, removals: 1 }] })), diff: vi.fn(async () => ({ patch: "-old\n+new" })) };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ review: port }) });
  expect(activated.registry.resolvePanelPage("builtin.code-review")).toBeTruthy();
  expect(activated.registry.getCommands().some((command) => command.id === "code-review")).toBe(true);
  render(<UiShellHost activated={activated} projection={createInitialProjection("a", null)} sessions={[SAMPLE_SESSION]} />);
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  const list = await screen.findByRole("complementary", { name: "Changed files" });
  fireEvent.click(within(list).getByRole("button", { name: /a.ts/ }));
  expect(await screen.findByText("new", { selector: "mark" })).toBeTruthy();
  expect(port.diff).toHaveBeenCalledWith("/repo", "a.ts", "a", { base: undefined, ignoreWhitespace: false });
  fireEvent.click(screen.getByRole("button", { name: "Review options" }));
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Side by side" }));
  expect(screen.getByText("new", { selector: "mark" }).closest("[data-layout]")?.getAttribute("data-layout")).toBe("split");
  fireEvent.click(screen.getByRole("button", { name: "Mark as viewed" }));
  expect(screen.getByRole("button", { name: "Mark as unviewed" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review options" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Refresh" }));
  expect(port.list.mock.calls.length).toBeGreaterThanOrEqual(2);
});

it("adds, edits, and deletes a single-line diff comment", async () => {
  const onSend = vi.fn(async () => {});
  createReviewHarness("@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;", onSend);
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add comment on line 2" }));
  const input = screen.getByPlaceholderText("Add a review note…");
  fireEvent.change(input, { target: { value: "Rename b" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(await screen.findByText("Rename b")).toBeTruthy();
  expect(screen.getByText("L2")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Send comments (1)" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
  const editInput = screen.getByPlaceholderText("Add a review note…");
  fireEvent.change(editInput, { target: { value: "Rename b clearly" } });
  fireEvent.keyDown(editInput, { key: "Enter" });
  expect(await screen.findByText("Rename b clearly")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
  expect(screen.queryByText("Rename b clearly")).toBeNull();
  expect(screen.queryByRole("button", { name: /Send comments/ })).toBeNull();
});

it("supports dragging across consecutive lines to create a range comment", async () => {
  const onSend = vi.fn(async () => {});
  createReviewHarness("@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;", onSend);
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  const line1 = (await screen.findByText("const a = 1;")).closest("[data-kind]")!;
  const line3 = screen.getByText("const c = 3;").closest("[data-kind]")!;

  fireEvent.mouseDown(line1, { button: 0 });
  fireEvent.mouseEnter(line3);
  expect(line1.getAttribute("data-selected-range")).toBe("true");
  expect(line3.getAttribute("data-selected-range")).toBe("true");
  fireEvent.mouseUp(window);

  expect(await screen.findByText("Lines 1-3")).toBeTruthy();
  const input = screen.getByPlaceholderText("Add a review note…");
  fireEvent.change(input, { target: { value: "Simplify block" } });
  fireEvent.click(screen.getByRole("button", { name: "Add note" }));
  expect(await screen.findByText("L1–3")).toBeTruthy();
  expect(screen.getByText("Simplify block")).toBeTruthy();
});

it("batch sends comments and marks them sent, then allows clearing sent notes", async () => {
  const onSend = vi.fn(async () => {});
  createReviewHarness("@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;", onSend);
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add comment on line 2" }));
  const input = screen.getByPlaceholderText("Add a review note…");
  fireEvent.change(input, { target: { value: "Check null case" } });
  fireEvent.keyDown(input, { key: "Enter" });

  fireEvent.click(await screen.findByRole("button", { name: "Send comments (1)" }));
  await screen.findByText("Sent");
  expect(onSend).toHaveBeenCalledTimes(1);
  const payload = String(onSend.mock.calls[0]?.[0] ?? "");
  expect(payload).toContain("File: a.ts");
  expect(payload).toContain("Line: 2");
  expect(payload).toContain("Comment: Check null case");
  expect(screen.queryByRole("button", { name: /Send comments/ })).toBeNull();

  // Editing a sent note turns it back into an unsent comment.
  fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
  const editInput = screen.getByPlaceholderText("Add a review note…");
  fireEvent.change(editInput, { target: { value: "Check null and undefined" } });
  fireEvent.keyDown(editInput, { key: "Enter" });
  expect(await screen.findByRole("button", { name: "Send comments (1)" })).toBeTruthy();
  expect(screen.queryByText("Sent")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Send comments (1)" }));
  await screen.findByText("Sent");
  fireEvent.click(screen.getByRole("button", { name: "Clear sent" }));
  expect(screen.queryByText("Check null and undefined")).toBeNull();
});

it("retains unsent comments and shows an alert when sending fails", async () => {
  const onSend = vi.fn(async () => { throw new Error("network down"); });
  createReviewHarness("@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;", onSend);
  fireEvent.click(screen.getByRole("button", { name: "Changes" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add comment on line 2" }));
  const input = screen.getByPlaceholderText("Add a review note…");
  fireEvent.change(input, { target: { value: "Fix typo" } });
  fireEvent.keyDown(input, { key: "Enter" });

  fireEvent.click(await screen.findByRole("button", { name: "Send comments (1)" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("network down");
  expect(screen.getByRole("button", { name: "Send comments (1)" })).toBeTruthy();
  expect(screen.queryByText("Sent")).toBeNull();
  expect(screen.getByText("Fix typo")).toBeTruthy();
});
