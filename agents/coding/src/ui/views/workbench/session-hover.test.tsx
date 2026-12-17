/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createWorkbenchUiExtension } from "./index";
import type { UiSidebarSectionRegistration, UiWorkbenchContext } from "../../extensions/types";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("opens a new chat for the selected workspace group", () => {
  let sidebar: UiSidebarSectionRegistration | undefined;
  createWorkbenchUiExtension().register({ registerSidebarSection: value => { sidebar = value; } });
  const createSession = vi.fn();
  const ctx = {
    activeActorId: null, activeProjection: null, createSession,
    sessions: [{
      actorId: "session-id", title: "Existing chat", protocol: null, workspace: "/projects/duya",
      environmentKind: "local", traits: [], status: "ACTIVE", cpSeq: 0, parentActorId: null, forkedFromActorId: null,
      updatedAtMs: Date.now(), createdAtMs: Date.now(),
    }],
  } as unknown as UiWorkbenchContext;
  render(<>{sidebar!.render(ctx)}</>);
  const header = document.querySelector("[data-duya-group-header]")!;
  const buttons = within(header as HTMLElement).getAllByRole("button");
  fireEvent.click(buttons[buttons.length - 1]!);
  expect(createSession).toHaveBeenCalledWith(undefined, "/projects/duya");
});

it("previews the full title, folder and actual environment without selecting the session", async () => {
  let sidebar: UiSidebarSectionRegistration | undefined;
  createWorkbenchUiExtension().register({ registerSidebarSection: value => { sidebar = value; } });
  const selectSession = vi.fn();
  const ctx = {
    activeActorId: null, activeProjection: null, selectSession,
    sessions: [{
      actorId: "session-id", title: "Review the long pull request title", protocol: null, workspace: "/projects/duya",
      environmentKind: "ssh", traits: [], status: "ACTIVE", cpSeq: 0, parentActorId: null, forkedFromActorId: null,
      updatedAtMs: Date.now(), createdAtMs: Date.now(),
    }],
  } as Pick<UiWorkbenchContext, "activeActorId" | "activeProjection" | "sessions" | "selectSession"> as UiWorkbenchContext;
  render(<>{sidebar!.render(ctx)}</>);
  const trigger = screen.getByRole("button", { name: "Review the long pull request title" });
  const row = trigger.closest("[data-duya-role=list-row]")!.parentElement!;
  vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 100, 220, 28));
  vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1024);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(768);
  fireEvent.mouseEnter(row);
  const tooltip = await screen.findByRole("tooltip");
  expect(within(tooltip).getByText("Review the long pull request title")).toBeTruthy();
  expect(within(tooltip).getByText("/projects/duya")).toBeTruthy();
  expect(within(tooltip).getByText("SSH")).toBeTruthy();
  expect(trigger.getAttribute("aria-describedby")).toBe(tooltip.id);
  expect(selectSession).not.toHaveBeenCalled();
});
