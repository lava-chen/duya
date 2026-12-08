import { expect, it } from "vitest";
import { editorText, vaultText } from "./folder-vault.js";

it("keeps the disk baseline separate from the editor text and preserves its newline convention", () => {
  const disk = "第一段\r\n\r\n第二段\r\n";
  expect(editorText(disk)).toBe("第一段\n\n第二段\n");
  expect(vaultText(editorText(disk) + "追加\n", disk)).toBe(disk + "追加\r\n");
  expect(vaultText("甲\n乙\n", "甲\r乙\r")).toBe("甲\r乙\r");
  expect(vaultText("甲\n乙\n", "一行")).toBe("甲\n乙\n");
});
