/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createInitialProjection } from "../../../presentation/projection";
import { activateUi, UiShellHost } from "../../workbench/runtime/activation";
import { createBuiltinUiExtensions } from "../index";

afterEach(cleanup);
it("opens a changed file and renders its diff from the host", async () => {
  const port = { list: vi.fn(async () => ({ isGitRepo: true, files: [{ path: "a.ts", status: "modified", additions: 1, removals: 1 }] })), diff: vi.fn(async () => ({ patch: "-old\n+new" })) };
  const activated = activateUi({ includeBuiltins: false, extraExtensions: createBuiltinUiExtensions({ review: port }) });
  expect(activated.registry.resolvePanelPage("builtin.code-review")).toBeTruthy();
  expect(activated.registry.getCommands().some((command) => command.id === "code-review")).toBe(true);
  const session = { actorId: "a", protocol: null, traits: [], status: "ACTIVE" as const, title: null, workspace: "/repo", cpSeq: 0, parentActorId: null, forkedFromActorId: null, createdAtMs: 0, updatedAtMs: 0 };
  render(<UiShellHost activated={activated} projection={createInitialProjection("a", null)} sessions={[session]} />);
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
