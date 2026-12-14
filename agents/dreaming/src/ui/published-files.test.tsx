/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PublishedMemoryFiles } from "./published-files";

afterEach(cleanup);

it("renders approved Markdown by layer and keeps original text available", async () => {
  const header = "<!-- READ-ONLY MATERIALIZED VIEW | sample -->\n";
  const manifest = '{"version_id": 3}';
  const paths = ["summary.md", "wiki/utc.md", "notes/example.md", "rules.md", "MEMORY.md", "MANIFEST.json"];
  const port = vi.fn(async (op: string, args?: unknown) => {
    if (op === "published-files") return { version: 3, epoch: 2, entries: 2, paths, nextOffset: null };
    const { path } = args as { path: string };
    return { path, content: path === "MANIFEST.json" ? manifest :
      header + (path === "summary.md" ? "## Published summary" : "## Workspace convention\n\n[Go outside](https://example.test/)") };
  });
  render(<PublishedMemoryFiles port={port} scopeId="workspace-scope" revision={0} zh={false} />);
  await screen.findByRole("heading", { name: "Published summary" });
  expect(port).toHaveBeenCalledWith("published-file", { scopeId: "workspace-scope", path: "summary.md", version: 3, epoch: 2 });
  expect(screen.queryByText(header.trim())).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View source" }));
  expect(within(screen.getByRole("region", { name: "File contents" })).getByText(/READ-ONLY MATERIALIZED/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "utc.md" }));
  await screen.findByRole("heading", { name: "Workspace convention" });
  expect(screen.queryByRole("link", { name: "Go outside" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "MANIFEST.json" }));
  await screen.findByText(manifest);
  expect(screen.queryByRole("button", { name: "View source" })).toBeNull();
});
