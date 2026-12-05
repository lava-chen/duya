/** @vitest-environment jsdom */
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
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
