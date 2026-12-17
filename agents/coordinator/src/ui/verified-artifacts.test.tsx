/** @vitest-environment jsdom */
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { coordinatorPresentation, parseProjectAgent } from "../presentation.js";
import { VerifiedArtifacts } from "./verified-artifacts.js";
import { restoreProject } from "../engine/project-store.js";

afterEach(cleanup);
const root = "/workspace/.duya/worktrees/w";
const evidence = { actorId:"w", jobId:"j", receiptEntryId:"receipt", root, paths:[root + "/ok.md"] };
function state(status = "verified", artifactEvidence: unknown = evidence, cleaned = false) {
  const agent = { id:"w", label:"Writer", harness:"coding", mode:"worker", status:"PARKED",
    worktree: cleaned ? undefined : root, worktreeCleaned: cleaned,
    jobs: { j: { jobId:"j", goal:"write", status, updatedAtMs:1, artifacts:["claim.md"], artifactEvidence } } };
  const recovered = restoreProject(JSON.parse(JSON.stringify({ ...restoreProject(null,"parent"), agents:[agent] })), "parent");
  return { ...coordinatorPresentation.initialize("parent", "duya.coordinator/v1"), agents:{ w:parseProjectAgent(recovered.agents[0])! } };
}
const t = (en:string) => en;
it("rejects claims and evidence with the wrong scope, actor, job, status or path across recovery", () => {
  for (const project of [state("reported"),state("failed"),state("closed",null),state("verified",{...evidence,actorId:"other"}),
    state("verified",{...evidence,jobId:"other"}),state("verified",{...evidence,root:"/workspace"}),
    state("verified",{...evidence,paths:[root + "/../wrong"]})]) {
    expect(project.agents.w.jobs?.[0]?.artifactEvidence).toBeUndefined();
  }
});
it("reads text through the parent only on click, reauthorizes on reopen, never renders markup, and respects cleanup", async () => {
  const readWorkspaceFile = vi.fn().mockResolvedValueOnce("<img src='example'>").mockRejectedValueOnce(new Error("denied"));
  const view = (cleaned = false) => <VerifiedArtifacts client={{readWorkspaceFile}} project={state("closed", evidence, cleaned)} t={t}/>;
  const { rerender } = render(view());
  expect(readWorkspaceFile).not.toHaveBeenCalled();
  expect(screen.queryByText("claim.md")).toBeNull();
  const open = () => fireEvent.click(screen.getByRole("button", { name:/ok.md/ }));
  open();
  expect(await screen.findByText("<img src='example'>")).toBeTruthy();
  expect(screen.queryByRole("img")).toBeNull();
  expect(readWorkspaceFile).toHaveBeenCalledExactlyOnceWith("parent", ".duya/worktrees/w/ok.md");
  open(); open();
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
  rerender(view(true));
  expect(screen.getByRole<HTMLButtonElement>("button", { name:/Worktree removed/ }).disabled).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
});
it("ignores a late response after cleanup", async () => {
  let resolve!: (text: string) => void;
  const client = {readWorkspaceFile: () => new Promise<string>(done => {resolve=done;})};
  const { rerender } = render(<VerifiedArtifacts project={state()} client={client} t={t}/>);
  fireEvent.click(screen.getByRole("button"));
  rerender(<VerifiedArtifacts project={state("verified", evidence, true)} client={client} t={t}/>);
  await act(async () => resolve("obsolete"));
  expect(screen.queryByText("obsolete")).toBeNull();
});
