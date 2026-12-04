/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
  fireEvent.click(screen.getByText("Code review"));
  fireEvent.click(await screen.findByText("a.ts · modified +1 −1"));
  expect(await screen.findByText(/\+new/)).toBeTruthy();
  expect(port.diff).toHaveBeenCalledWith("/repo", "a.ts");
  fireEvent.click(screen.getByText("Refresh changes"));
  expect(port.list).toHaveBeenCalledTimes(2);
});
