/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { coordinatorPresentation } from "../presentation.js";
import { ProjectMemory } from "./project-memory.js";

afterEach(cleanup);
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

const note = { id: "a".repeat(32), title: "Sample", content: "![image](https://example.com/image.png)",
  revision: 1, category: "decisions", sourceMessageSeq: 7, origin: "user" } as const;
const proposal = { id: "b".repeat(32), title: "Draft", content: "Draft content", category: "requirements", sourceMessageSeq: 7 } as const;
const project = {
  ...coordinatorPresentation.initialize("root", "duya.coordinator/v1"),
  userMessages: [{seq:1, message:"Original message", sourceMessageSeq:7}],
  projectMemory: {revision:2, notes:[note], proposals:[proposal], index:"Project index"},
};
function setup(status: "PARKED" | "TERMINATED" | "FAILED" = "PARKED") {
  const send = vi.fn(async () => true);
  const view = (revision: number) => <ProjectMemory project={{ ...project, status, projectMemory: {
    ...project.projectMemory, revision, proposals: revision === 2 ? [proposal] : [],
  } }} busy={false} send={send} t={en => en} />;
  const { container, rerender } = render(view(2));
  fireEvent.click(container.querySelector("summary")!);
  return { send, refresh: () => rerender(view(3)) };
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", {name}));

it.each(["FAILED", "TERMINATED"] as const)("keeps %s memory readable but inert", status => {
  const { send } = setup(status);
  expect(screen.queryByRole("button", { name:"Add project memory" })).toBeNull();
  click("Sample");
  expect(screen.queryByText("Source message")).toBeNull();
  expect(document.querySelector("dialog img")).toBeNull();
  expect(screen.queryByRole("button", { name:/Edit|Forget/ })).toBeNull();
  click("Done");
  click("Draft");
  expect(screen.queryByRole("button", { name:/Approve|Dismiss/ })).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it.each(["Approve", "Dismiss"])("waits for actor confirmation of %s and shows the exact originating message", label => {
  const { send, refresh } = setup();
  click("Draft");
  fireEvent.click(screen.getByText("Source message"));
  expect(screen.getByText("Original message")).toBeTruthy();
  click(label);
  expect(send).toHaveBeenCalledWith({kind:"project.memory.decide", revision:2, id:proposal.id,
    action:label === "Approve" ? "accept" : "dismiss"});
  expect(screen.getByRole("dialog")).toBeTruthy();
  refresh();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("blocks unchanged, invalid and stale edits", () => {
  const { send, refresh } = setup();
  click("Sample");
  click("Edit");
  click("Save");
  fireEvent.change(screen.getByLabelText("Title"), {target:{value:"a".repeat(81)}});
  click("Save");
  fireEvent.change(screen.getByLabelText("Title"), {target:{value:"Updated"}});
  refresh();
  expect(screen.getByRole("alert").textContent).toContain("changed elsewhere");
  click("Save");
  expect(send).not.toHaveBeenCalled();
});
