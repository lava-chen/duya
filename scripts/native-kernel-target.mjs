import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { requireWindowsExecutableArch } from "./windows-pe.mjs";

const ARCHES = new Set(["x64", "arm64"]);
const ELF = new Map([[0x3e, "x64"], [0xb7, "arm64"]]);
const MACHO = new Map([[0x01000007, "x64"], [0x0100000c, "arm64"]]);

export function nativeKernelFilename(platform) {
  if (platform === "win32") return "duya-kerneld.exe";
  if (platform === "linux" || platform === "darwin") return "duya-kerneld";
  throw new Error("Unsupported native Kernel platform: " + platform);
}

/**
 * Build-side architecture guard only. Header checks do not establish the
 * executable's source commit, signature, integrity or runtime behavior.
 */
export function requireNativeKernelTarget(file, platform, arch) {
  nativeKernelFilename(platform);
  if (!ARCHES.has(arch)) throw new Error("Unsupported native Kernel architecture: " + arch);
  if (platform === "win32") return requireWindowsExecutableArch(file, arch);
  const fd = openSync(file, "r");
  try {
    const header = Buffer.alloc(platform === "linux" ? 64 : 32);
    if (!fstatSync(fd).isFile() || readSync(fd, header, 0, header.length, 0) !== header.length) {
      throw new Error("Incomplete native Kernel executable header");
    }
    let actual;
    if (platform === "linux") {
      if (header.readUInt32BE(0) !== 0x7f454c46 || header[4] !== 2 || header[5] !== 1 || header[6] !== 1 ||
          ![2, 3].includes(header.readUInt16LE(16)) || header.readUInt32LE(20) !== 1) {
        throw new Error("Expected a native little-endian ELF64 executable");
      }
      actual = ELF.get(header.readUInt16LE(18));
    } else {
      if (header.readUInt32LE(0) !== 0xfeedfacf || header.readUInt32LE(12) !== 2) {
        throw new Error("Expected a thin little-endian Mach-O 64-bit executable");
      }
      actual = MACHO.get(header.readUInt32LE(4));
    }
    if (actual !== arch) throw new Error("Native Kernel architecture is " + (actual ?? "unsupported") + "; expected " + arch);
  } finally {
    closeSync(fd);
  }
}
