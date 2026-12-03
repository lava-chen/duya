/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../../renderer/workbench-root", () => ({
  default: () => React.createElement("div", null, "workbench"),
}));

import { DesktopRoot } from "../../../renderer/desktop-root";

afterEach(cleanup);

it("loads the Workbench by default", async () => {
  render(React.createElement(DesktopRoot, { onReady: () => {} }));
  expect(await screen.findByText("workbench")).toBeTruthy();
});
