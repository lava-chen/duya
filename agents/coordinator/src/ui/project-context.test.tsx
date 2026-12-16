/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ProjectContext } from "./project-context.js";

const t = (en: string) => en;
afterEach(() => { cleanup(); localStorage.clear(); });
const doc = [["plan/release.md", "# Verified plan"], ["report.md", "Evidence"]] as const;

function view(id = "project-a", documents: ReadonlyArray<readonly [string, string]> = doc) {
  return <ProjectContext key={id} projectId={id} documents={documents} t={t}>{() => "Worker list"}</ProjectContext>;
}

it("keeps a document in its own project and rechecks visibility on every projection", () => {
  const { rerender } = render(view());
  expect(screen.getByText("Worker list")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Context" }));
  fireEvent.click(screen.getByRole("button", { name: "plan/release.md" }));
  expect(screen.getByRole("heading", { name: "Verified plan" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Pin document" }));
  expect(screen.getByRole("tab", { name: "release.md" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("tab", { name: "Threads" }));
  expect(screen.getByText("Worker list")).toBeTruthy();
  rerender(view("project-b"));
  expect(screen.queryByRole("tab", { name: "release.md" })).toBeNull();
  rerender(view());
  fireEvent.click(screen.getByRole("tab", { name: "release.md" }));
  rerender(view("project-a", [doc[1]]));
  expect(screen.queryByRole("heading", { name: "Verified plan" })).toBeNull();
  expect(screen.queryByRole("tab", { name: "release.md" })).toBeNull();
  expect(screen.getByText("Worker list")).toBeTruthy();
});

it("unpins the document without modifying the underlying project content", () => {
  render(view());
  fireEvent.click(screen.getByRole("tab", { name: "Context" }));
  fireEvent.click(screen.getByRole("button", { name: "report.md" }));
  fireEvent.click(screen.getByRole("button", { name: "Pin document" }));
  fireEvent.click(screen.getByRole("button", { name: "Unpin document" }));
  expect(screen.queryByRole("tab", { name: "report.md" })).toBeNull();
  expect(screen.getByText("Evidence")).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Context" }).getAttribute("aria-selected")).toBe("true");
});
