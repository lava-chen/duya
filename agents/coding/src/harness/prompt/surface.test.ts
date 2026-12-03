import { describe, expect, it } from "vitest";
import { detectDuyaSurface, surfaceLabel } from "./surface.js";

describe("detectDuyaSurface", () => {
  it("prefers an explicit DUYA_SURFACE", () => {
    expect(detectDuyaSurface({ DUYA_SURFACE: "desktop" })).toBe("desktop");
    expect(detectDuyaSurface({ DUYA_SURFACE: " TUI " })).toBe("tui");
  });

  it("defaults invalid or missing values to CLI", () => {
    expect(detectDuyaSurface({})).toBe("cli");
    expect(detectDuyaSurface({ DUYA_SURFACE: "unknown" })).toBe("cli");
  });
});

describe("surfaceLabel", () => {
  it("renders human-readable labels", () => {
    expect(surfaceLabel("cli")).toBe("CLI");
    expect(surfaceLabel("tui")).toBe("terminal UI (TUI)");
    expect(surfaceLabel("desktop")).toBe("desktop app");
    expect(surfaceLabel("web")).toBe("web app");
  });
});
