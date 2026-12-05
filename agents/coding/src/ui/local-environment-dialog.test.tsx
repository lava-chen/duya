/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LocalEnvironmentDialog, parseEnvironmentVariables } from "./local-environment-dialog";

// jsdom does not implement the native dialog top layer.
if (!HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
}

afterEach(cleanup);

it("parses normal values and quoted newlines without retaining ignored comments", () => {
  expect(parseEnvironmentVariables('# example\nMODE=preview\nCONFIG="one\\ntwo"\nMULTI="a\nb"')).toEqual({
    MODE: "preview", CONFIG: "one\ntwo", MULTI: "a\nb",
  });
  expect(() => parseEnvironmentVariables("MODE=preview\nnot a variable")).toThrow("2");
});

it("creates a named preset with two folders, a read-only root and ordinary variables", async () => {
  const save = vi.fn(async () => {});
  render(<LocalEnvironmentDialog zh={false} recent={["/repo", "/notes"]} save={save} close={() => {}} />);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Research" } });
  fireEvent.change(screen.getByLabelText("Add a folder"), { target: { value: "/repo" } });
  fireEvent.change(screen.getByLabelText("Add a folder"), { target: { value: "/notes" } });
  fireEvent.change(screen.getByLabelText("Permissions for /notes"), { target: { value: "read_only" } });
  fireEvent.change(screen.getByLabelText("Starting folder"), { target: { value: "/notes" } });
  fireEvent.click(screen.getByRole("button", { name: "Environment variables" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Environment variables" }), { target: { value: "NODE_ENV=development" } });
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  fireEvent.click(screen.getByRole("button", { name: "Create", exact: true }));
  await waitFor(() => expect(save).toHaveBeenCalledWith({
    name: "Research", cwd: "/notes",
    roots: [{ path: "/repo", mode: "read_write" }, { path: "/notes", mode: "read_only" }],
    envVars: { NODE_ENV: "development" },
  }));
});

it("edits the existing preset rather than creating a second one", async () => {
  const save = vi.fn(async () => {});
  render(<LocalEnvironmentDialog zh={false} preset={{
    id: "stable", name: "Before", cwd: "/repo", roots: [{ path: "/repo", mode: "read_write" }], envVars: { MODE: "preview" },
  }} recent={[]} save={save} close={() => {}} />);
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "After" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: "stable", name: "After", envVars: { MODE: "preview" } })));
});
