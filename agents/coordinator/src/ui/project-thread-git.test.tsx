/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectThreadGit } from "./project-thread-git.js";
afterEach(() => { cleanup(); localStorage.clear(); });

it("keeps lookup opt-in and labels saved state as unrefreshed after remount", async () => {
  const url = "https://github.com/lava-chen/duya/pull/14";
  const service = vi.fn().mockResolvedValueOnce({ state: "local", detached: true })
    .mockResolvedValueOnce({ state: "verified", detached: true,
      pull: { repo: "lava-chen/duya", number: 14, title: "Change", state: "open", url } })
    .mockResolvedValueOnce({ state: "local", detached: true })
    .mockResolvedValueOnce({ state: "verified", detached: true,
      pull: { repo: "lava-chen/duya", number: 14, title: "Change", state: "merged", url } });
  const open = vi.fn(async () => {});
  const view = <ProjectThreadGit projectId="p" workerId="w" service={service} open={open} t={en => en} />;
  const first = render(view);
  await screen.findByText(/detached HEAD/);
  expect(service).toHaveBeenCalledExactlyOnceWith("coordinator-thread-git", { projectId: "p", workerId: "w" });
  fireEvent.change(screen.getByRole("textbox", { name: "GitHub PR URL" }), { target: { value: url } });
  fireEvent.click(screen.getByRole("button", { name: "Link and check" }));
  fireEvent.click(await screen.findByRole("button", { name: "lava-chen/duya #14 Change" }));
  expect(open).toHaveBeenCalledWith(url);
  first.unmount();
  render(view);
  expect(await screen.findByText("Saved link · status not checked")).toBeTruthy();
  expect(screen.queryByText(/#14 Open/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh PR status" }));
  await waitFor(() => expect(screen.getByText(/#14 Merged/)).toBeTruthy());
});
