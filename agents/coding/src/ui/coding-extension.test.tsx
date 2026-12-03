/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "@duya/client";
import { activateUi, UiSessionTimeline } from "../../../../packages/client/src/browser-host/index";
import { createCodingUiExtension } from "./coding-extension";
afterEach(cleanup);

describe("Coding plugin views", () => {
  it("specializes duya.coding/v1 todo widgets and coding.question interactions", () => {
    let snap = createInitialProjection("coding_1", "duya.coding/v1", "ACTIVE");
    snap = {
      ...snap,
      widgetsByKey: {
        todo: {
          key: "todo",
          content: {
            items: [
              { content: "Wire registry", status: "completed" },
              { content: "Add tests", status: "in_progress" },
            ],
          },
        },
      },
      pendingInteraction: {
        id: "q_1",
        uiKind: "coding.question",
        assistantEntryId: "e_1",
        toolCallId: "tc_1",
        toolName: "ask_user",
        payload: {
          questions: [
            {
              id: "mode",
              question: "Choose mode",
              options: [
                { label: "Fast", description: "Skip optional checks" },
                { label: "Full", description: "Run full suite" },
              ],
            },
          ],
        },
      },
    };

    const respondInteraction = vi.fn();
    render(
      <UiSessionTimeline activated={activateUi({extraExtensions:[createCodingUiExtension()]})} projection={snap} respondInteraction={respondInteraction} />,
    );

    expect(screen.getByText("Tasks")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.getByText("Wire registry")).toBeTruthy();

    fireEvent.click(screen.getByText("Full"));
    expect(respondInteraction).toHaveBeenCalledWith("q_1", { mode: "Full" });
  });

  it("supports multi-question and multiSelect coding.question payloads", () => {
    let snap = createInitialProjection("coding_2", "duya.coding/v1", "ACTIVE");
    snap = {
      ...snap,
      pendingInteraction: {
        id: "q_2",
        uiKind: "coding.question",
        assistantEntryId: "e_2",
        toolCallId: "tc_2",
        toolName: "ask_user",
        payload: {
          questions: [
            {
              id: "targets",
              question: "Select targets",
              multiSelect: true,
              options: [{ label: "Web" }, { label: "Desktop" }, { label: "CLI" }],
            },
            {
              id: "env",
              question: "Target environment",
              options: [{ label: "Staging" }, { label: "Production" }],
            },
          ],
        },
      },
    };

    const respondInteraction = vi.fn();
    render(
      <UiSessionTimeline activated={activateUi({extraExtensions:[createCodingUiExtension()]})} projection={snap} respondInteraction={respondInteraction} />,
    );

    fireEvent.click(screen.getByText("Web"));
    fireEvent.click(screen.getByText("CLI"));
    fireEvent.click(screen.getByText("Staging"));
    fireEvent.click(screen.getByText("Send"));
    expect(respondInteraction).toHaveBeenCalledWith("q_2", {
      targets: ["Web", "CLI"],
      env: "Staging",
    });
  });

});
