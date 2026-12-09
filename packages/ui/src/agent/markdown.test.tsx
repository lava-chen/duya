/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownView } from "./markdown";

afterEach(cleanup);

it("keeps native list semantics, nested bullets, and a non-default numbering start", () => {
  const { container } = render(<MarkdownView source={[
    "- **能力层**：内容会在换行后保持同一缩进。",
    "  - 内层条目",
    "",
    "4. 第四项",
    "5. 第五项",
  ].join("\n")} />);

  const prose = container.querySelector(".duya-markdown")!;
  expect(prose.querySelector(":scope > ul > li > strong")?.textContent).toBe("能力层");
  expect(prose.querySelector("ul ul > li")?.textContent).toBe("内层条目");
  expect(prose.querySelector(":scope > ol")?.getAttribute("start")).toBe("4");
  expect(prose.querySelectorAll(":scope > ol > li")).toHaveLength(2);
});

it("lets a GFM checkbox serve as the task marker without changing ordinary items", () => {
  const { container } = render(<MarkdownView source={"- [x] Done\n- Regular item"} />);
  const list = container.querySelector(".duya-markdown > ul")!;
  expect(list.querySelector("li.task-list-item input[type=checkbox]:checked")).not.toBeNull();
  expect(list.querySelector("li:not(.task-list-item)")?.textContent).toBe("Regular item");
});

it("uses CJK emphasis rules without processing escaped or code-contained markers", () => {
  const { container } = render(<MarkdownView source={[
    "- **打字时：尽量不打扰。**基础规则在本地运行",
    "- **（中文标点）**紧跟正文",
    "- 数学公式 $x^2$ 和 ~~删除线~~",
    "- `**原样保留。**`",
    "- \\*\\*字面星号\\*\\*",
    "",
    "```md",
    "**代码不加粗。**正文",
    "```",
  ].join("\n")} />);
  expect([...container.querySelectorAll("strong")].map(el => el.textContent))
    .toEqual(["打字时：尽量不打扰。", "（中文标点）"]);
  expect(container.querySelector("del")?.textContent).toBe("删除线");
  expect(container.querySelector(".katex")).not.toBeNull();
  expect(screen.getByText("**原样保留。**")).toHaveClass("duya-markdown-inline-code");
  expect(screen.getByText("**字面星号**")).toBeTruthy();
  expect(screen.getByText("**代码不加粗。**正文")).toBeTruthy();
});

it("shows complete workspace link labels as clickable prose and leaves bare code as code", () => {
  const open = vi.fn();
  const resolver = vi.fn((href: string) => href === "experiments/AGENTS.md#L4" ? open
    : href.startsWith("file:") ? null : undefined);
  const { container } = render(<MarkdownView source={[
    "[`experiments/AGENTS.md`](experiments/AGENTS.md#L4)",
    "`notes/summary.md`",
    "[External](https://example.com/docs)",
    "[Blocked](file:///etc/hosts)",
    "[Unsafe](javascript:alert%281%29)",
  ].join(" · ")} resolveFileLink={resolver} />);
  const file = screen.getByRole("button", { name: "experiments/AGENTS.md" });
  expect(file).toHaveClass("duya-markdown-file-link");
  expect(file).not.toHaveClass("duya-file-badge");
  fireEvent.click(file);
  expect(open).toHaveBeenCalledOnce();
  expect(resolver).toHaveBeenCalledWith("experiments/AGENTS.md#L4");
  expect(screen.getByText("notes/summary.md").tagName).toBe("CODE");
  expect(screen.getByRole("link", { name: "External" })).toHaveAttribute("href", "https://example.com/docs");
  expect(screen.getByText("Blocked").tagName).toBe("SPAN");
  expect(screen.getByText("Unsafe").tagName).toBe("SPAN");
  expect(container.querySelector(".duya-file-badge")).toBeNull();
});

it("does not enable local links in attachment previews", () => {
  const open = vi.fn();
  render(<MarkdownView inert source="[README.md](README.md)" resolveFileLink={() => open} />);
  expect(screen.queryByRole("button", { name: "README.md" })).toBeNull();
  expect(screen.getByText("README.md").tagName).toBe("SPAN");
  expect(open).not.toHaveBeenCalled();
});
