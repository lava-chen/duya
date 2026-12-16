/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInitialProjection } from "../presentation/projection";
import { activateUi, UiSessionTimeline } from "./workbench/runtime";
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
          content: ["[x] registry: Wire registry", "[~] tests: Add tests",
            "[ ] ship: Run full suite after changes", "[-] legacy: Obsolete step"],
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

    const todo = screen.getByRole("list", { name: "Tasks" });
    expect(todo.textContent).toBe("Wire registryAdd testsRun full suite after changesObsolete step");
    for (const status of ["Completed", "In progress", "Pending", "Cancelled"]) {
      expect(screen.getByRole("img", { name: status })).toBeTruthy();
    }

    fireEvent.click(screen.getByText("Full"));
    expect(respondInteraction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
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

    expect(screen.getByRole("status").textContent).toBe("1/2");
    expect(screen.queryByText("Staging")).toBeNull();
    fireEvent.click(screen.getByText("Web"));
    fireEvent.click(screen.getByText("CLI"));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(respondInteraction).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("2/2");
    expect(document.activeElement?.textContent).toBe("Target environment");
    fireEvent.click(screen.getByRole("button", { name: "Previous question" }));
    expect(screen.getByRole("button", { name: "Web" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "CLI" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Next question" }));
    fireEvent.click(screen.getByText("Staging"));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(respondInteraction).toHaveBeenCalledWith("q_2", {
      targets: ["Web", "CLI"],
      env: "Staging",
    });
  });

  it("opens a focused custom answer without treating the click as a submission", () => {
    const snap = {
      ...createInitialProjection("coding_custom", "duya.coding/v1", "ACTIVE"),
      pendingInteraction: {
        id: "q_custom", uiKind: "coding.question", assistantEntryId: "e", toolCallId: "call", toolName: "ask_user",
        payload: { questions: [{ id: "mode", question: "Choose mode", options: [{ label: "Fast" }] }] },
      },
    };
    const respondInteraction = vi.fn();
    render(<UiSessionTimeline activated={activateUi({ extraExtensions: [createCodingUiExtension()] })}
      projection={snap} respondInteraction={respondInteraction} />);
    expect(screen.queryByRole("textbox", { name: "Choose mode" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Fast" }));
    fireEvent.click(screen.getByRole("button", { name: "Write a different answer" }));
    const answer = screen.getByRole("textbox", { name: "Choose mode" });
    expect(document.activeElement).toBe(answer);
    fireEvent.change(answer, { target: { value: "Verify the schema only" } });
    expect(screen.getByRole("button", { name: "Fast" }).getAttribute("aria-pressed")).toBe("false");
    expect(respondInteraction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(respondInteraction).toHaveBeenCalledExactlyOnceWith("q_custom", { mode: "Verify the schema only" });
  });

});
