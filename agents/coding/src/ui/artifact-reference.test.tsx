// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { artifactReference, parseArtifactReference } from "../protocol.js";
import { createInitialProjection } from "../presentation/projection.js";
import { ArtifactReader, artifactFormat, csvSample, staticArtifactHtml } from "./artifact-reference";
import { UiSessionTimeline } from "./workbench/runtime/activation";
import type { StateEntryRecord } from "@duya-ai/protocol";

afterEach(cleanup);

it("round-trips literal file names without accepting path traversal or escaped separators", () => {
  const path = "outputs/降水 图(1)#.svg";
  expect(parseArtifactReference(artifactReference(path))).toBe(path);
  for (const href of ["artifact://other/a", "artifact://file/../etc", "artifact://file/%2e%2e/file",
    "artifact://file/a%2Fb", "artifact://file/a/.git/config", "artifact://file/%00", "artifact://file/a?b"]) {
    expect(parseArtifactReference(href)).toBeNull();
  }
});

it("does not expose active HTML and previews quoted CSV without interpreting formulas", () => {
  const html = staticArtifactHtml('<h1 onclick="bad()">Report</h1><script>bad()</script><img src="https://example.com"><a href="/private">safe text</a>');
  expect(html).toContain("<h1>Report</h1>");
  expect(html).toContain("<span>safe text</span>");
  expect(html).not.toMatch(/onclick|bad\(|example.com|\/private/);
  expect(csvSample('a,b\n"x,y","=x"')).toEqual([["a","b"],["x,y","=x"]]);
  expect(artifactFormat("fake.png", new TextEncoder().encode("<script>")).type).toBe("file");
});

it("only mounts interactive artifact controls for registered files in the active actor", () => {
  const base = createInitialProjection("actor", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1"]);
  const row = (id: string, n: number, kind: string, data: StateEntryRecord["data"], actor_id="actor"): StateEntryRecord =>
    ({ actor_id, entry_id: id, entry_seq: n, parent_id: null, kind, data, created_at_ms: 0 });
  const delivered = (path: string) => ({kind:"artifacts.item", artifactKind:"file", artifactId:"file:"+path,path});
  const entries = [
    row("approved",1,"artifacts.item",delivered("data.csv")),
    row("foreign",2,"artifacts.item",delivered("hidden.csv"),"another"),
    row("turn",3,"conversation.assistant_turn",{kind:"conversation.assistant_turn",content:[{type:"text",text:
      "[Data](artifact://file/data.csv) [Foreign](artifact://file/hidden.csv) ![Undelivered](artifact://file/secret.png)"}],
      sourceCallId:"call",modelProfile:"fixture",stopReason:"end_turn"}),
  ];
  const read=vi.fn(async () => new Uint8Array());
  render(<ArtifactReader.Provider value={read}><UiSessionTimeline projection={{...base,entries}} /></ArtifactReader.Provider>);
  expect(screen.getByText("Foreign").closest("a,button")).toBeNull();
  expect(screen.queryByRole("img",{name:"Undelivered"})).toBeNull();
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  }
  const open=screen.getByRole("button",{name:"Data"});
  fireEvent.click(open);
  expect(read).toHaveBeenCalledExactlyOnceWith("actor","approved",expect.any(AbortSignal));
});

it("keeps the delivered file records out of chat while grouping the visible delivery rows", async () => {
  const base = createInitialProjection("actor", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1", "duya.artifacts/v1"]);
  const paths = ["table.csv", "report.pdf"];
  const entry = (n: number, kind: string, data: StateEntryRecord["data"]): StateEntryRecord => ({
    actor_id: "actor", entry_id: "e" + n, entry_seq: n, parent_id: null, kind, data, created_at_ms: 0,
  });
  const entries = paths.map((path,i)=>entry(i+1,"artifacts.item",{
    kind:"artifacts.item", artifactKind:"file", artifactId:"file:"+path, path,
  }));
  entries.push(entry(3,"conversation.assistant_turn",{kind:"conversation.assistant_turn",sourceCallId:"c",
    modelProfile:"fixture",stopReason:"end_turn",content:[{type:"text",text:
      "[Table](artifact://file/table.csv)\n\n[Report](artifact://file/report.pdf)"}]}));
  const read=vi.fn(async () => new Uint8Array());
  const { container } = render(<ArtifactReader.Provider value={read}><UiSessionTimeline projection={{...base,entries}} /></ArtifactReader.Provider>);
  expect(container.querySelector('[data-duya-entry="artifacts.item"]')).toBeNull();
  const rows=container.querySelectorAll('[data-duya-artifact][data-block="true"]');
  expect(rows).toHaveLength(2);
  expect(rows[0]?.nextElementSibling).toBe(rows[1]);
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"Open table.csv"}));
  expect(await screen.findByRole("menuitem",{name:"Preview in Duya"})).toBeTruthy();
  expect(screen.getByRole("menuitem",{name:"Download copy"})).toBeTruthy();
  expect(screen.queryByRole("menuitem",{name:"Open in default app"})).toBeNull();
});

it("renders inline artifact images with a lightbox dialog and no duplicate zoom overlay", async () => {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
    HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  }
  const base = createInitialProjection("actor", "duya.coding/v1", "ACTIVE", ["duya.conversation/v1", "duya.artifacts/v1"]);
  const entries: StateEntryRecord[] = [
    { actor_id: "actor", entry_id: "img-art", entry_seq: 1, parent_id: null, kind: "artifacts.item", created_at_ms: 0,
      data: { kind: "artifacts.item", artifactKind: "file", artifactId: "file:plot.svg", path: "plot.svg" } },
    { actor_id: "actor", entry_id: "turn", entry_seq: 2, parent_id: null, kind: "conversation.assistant_turn", created_at_ms: 0,
      data: { kind: "conversation.assistant_turn", sourceCallId: "c", modelProfile: "fixture", stopReason: "end_turn",
        content: [{ type: "text", text: "![Station map](artifact://file/plot.svg)" }] } },
  ];
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="24"><rect width="40" height="24" fill="teal"/></svg>');
  const read = vi.fn(async () => svg);
  const { container } = render(
    <ArtifactReader.Provider value={read}>
      <UiSessionTimeline projection={{ ...base, entries }} />
    </ArtifactReader.Provider>,
  );
  const img = await screen.findByRole("img", { name: "Station map" });
  expect(container.querySelectorAll("img")).toHaveLength(1);
  expect(container.querySelector('[data-duya-artifact="image"]')).not.toBeNull();
  fireEvent.click(img);
  const dialog = await screen.findByRole("dialog", { name: "Station map" });
  expect(dialog.querySelector("img")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});
