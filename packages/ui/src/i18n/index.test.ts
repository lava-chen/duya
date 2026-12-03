import { describe, expect, it } from "vitest";
import en from "./en";
import zh from "./zh";
import { translate } from "./index";
import { shellMessages } from "../shell-engine/messages";
import { fileMessages } from "../extensions/builtin/files/messages";

describe("renderer localization after retiring the legacy app", () => {
  it("keeps both compatibility catalogs synchronized and interpolates values", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    for (const locale of ["en", "zh"] as const) {
      const label = translate(locale, "wsl.checkout.ownerOther", { sessionId: "session-42" });
      expect(label).toContain("session-42");
      expect(label).not.toContain("{sessionId}");
    }
  });

  it("uses feature-local catalogs with an English fallback", () => {
    expect(shellMessages("zh-CN").sidebar).toBe("侧栏");
    expect(shellMessages("fr").sidebar).toBe("Sidebar");
    expect(fileMessages("zh-TW").title).toBe("文件");
    expect(fileMessages("en-US").title).toBe("Files");
  });
});
