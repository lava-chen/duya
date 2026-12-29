import { describe, expect, it, vi } from "vitest";
import type { ToolInvokeContext } from "../shared.js";
import { readTextPage } from "./read.js";
import {
  assertReadablePath,
  BLOCKED_DEVICE_PATHS,
  isBlockedDevicePath,
  isWindowsReservedDeviceName,
} from "./read-guards.js";

function fixture(output: unknown) {
  const invoke = vi.fn(async () => ({ output, call_id: "read-1" })) as unknown as ToolInvokeContext["kernel"]["invoke"];
  return { invoke };
}

describe("read device guards", () => {
  it("blocks every listed special device path and allows /dev/null", () => {
    for (const devicePath of BLOCKED_DEVICE_PATHS) {
      expect(isBlockedDevicePath(devicePath), devicePath).toBe(true);
    }
    expect(BLOCKED_DEVICE_PATHS.has("/dev/null")).toBe(false);
    expect(isBlockedDevicePath("/dev/null")).toBe(false);
  });

  it("normalizes trailing slashes, duplicate slashes, and parent segments", () => {
    expect(isBlockedDevicePath("/dev/zero/")).toBe(true);
    expect(isBlockedDevicePath("//dev//urandom///")).toBe(true);
    expect(isBlockedDevicePath("/dev/../dev/random")).toBe(true);
    expect(isBlockedDevicePath("/tmp/../dev/stdin")).toBe(true);
    expect(isBlockedDevicePath("/dev/fd/0/")).toBe(true);
    expect(isBlockedDevicePath("/dev/fd/1")).toBe(true);
    expect(isBlockedDevicePath("/dev/fd/2")).toBe(true);
  });

  it("blocks /proc/<pid|self>/fd/[012] without blocking other procfs paths", () => {
    expect(isBlockedDevicePath("/proc/self/fd/0")).toBe(true);
    expect(isBlockedDevicePath("/proc/self/fd/1")).toBe(true);
    expect(isBlockedDevicePath("/proc/self/fd/2/")).toBe(true);
    expect(isBlockedDevicePath("/proc/42/fd/0")).toBe(true);
    expect(isBlockedDevicePath("//proc//12345//fd//2")).toBe(true);

    expect(isBlockedDevicePath("/proc/self/fd/3")).toBe(false);
    expect(isBlockedDevicePath("/proc/42/fd/10")).toBe(false);
    expect(isBlockedDevicePath("/proc/self/status")).toBe(false);
    expect(isBlockedDevicePath("/proc/abc/fd/0")).toBe(false);
    expect(isBlockedDevicePath("/dev/fd/3")).toBe(false);
    expect(isBlockedDevicePath("/dev/fd/00")).toBe(false);
    expect(isBlockedDevicePath("/dev/zerofile")).toBe(false);
  });

  it("detects Windows reserved device names regardless of case or extension", () => {
    const reserved = [
      "CON", "con", "PRN", "Prn", "AUX", "aux", "NUL", "nul",
      "COM1", "com5", "COM9", "LPT1", "lpt4", "LPT9",
      "CON.txt", "nul.tar.gz", "aux.js", "COM1.log", "lpt9.", "CON ",
    ];
    for (const name of reserved) {
      expect(isWindowsReservedDeviceName(name), name).toBe(true);
    }

    const allowed = [
      "COM0", "COM10", "LPT0", "LPT10", "config.ts", "auxiliary.md",
      ".nul", ".con.txt", "my_con.txt", " con", "null.ts", "console.ts",
    ];
    for (const name of allowed) {
      expect(isWindowsReservedDeviceName(name), name).toBe(false);
    }
  });

  it("throws recoverable errors from assertReadablePath and respects checkWindowsReserved", () => {
    expect(() => assertReadablePath("/dev/zero")).toThrow(/special device path/i);
    expect(() => assertReadablePath("/proc/self/fd/0")).toThrow(/special device path/i);
    expect(() => assertReadablePath("/dev/null")).not.toThrow();
    expect(() => assertReadablePath("/workspace/src/index.ts")).not.toThrow();

    expect(() => assertReadablePath("/workspace/CON.txt")).not.toThrow();
    expect(() => assertReadablePath("/workspace/CON.txt", { checkWindowsReserved: false })).not.toThrow();
    expect(() => assertReadablePath("/workspace/CON.txt", { checkWindowsReserved: true }))
      .toThrow(/reserved Windows device name/i);
    expect(() => assertReadablePath("/workspace/config.ts", { checkWindowsReserved: true })).not.toThrow();
  });

  it("rejects blocked device paths in readTextPage before invoking Kernel /fs read", async () => {
    const kernel = fixture({
      kind: "text_page",
      mode: "line",
      encoding: "utf8",
      data: "",
      offset: 0,
      eof: true,
      bytes_read: 0,
      total_size: 0,
      version: "v1",
    });

    for (const blocked of ["/dev/zero", "/dev/urandom/", "//dev//tty", "/proc/self/fd/0"]) {
      await expect(readTextPage(kernel, { path: blocked })).rejects.toThrow(/special device path/i);
    }
    expect(kernel.invoke).not.toHaveBeenCalled();

    await expect(readTextPage(kernel, { path: "/dev/null" })).resolves.toMatchObject({
      output: { data: "", eof: true },
    });
    expect(kernel.invoke).toHaveBeenCalledTimes(1);
  });
});
