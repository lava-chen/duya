import fs from "node:fs";

const MACHINE = new Map([[0x8664, "x64"], [0xaa64, "arm64"]]);

// Validate only the headers needed for native architecture matching. A valid
// header does not prove the program is runnable, signed, or trustworthy.
export function windowsExecutableArch(file) {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    const dos = Buffer.alloc(64);
    if (!stat.isFile() || fs.readSync(fd, dos, 0, dos.length, 0) !== dos.length ||
        dos.readUInt16LE(0) !== 0x5a4d) {
      throw new Error("Expected a Windows PE executable (missing DOS header)");
    }
    const offset = dos.readUInt32LE(0x3c);
    const header = Buffer.alloc(26);
    if (offset < dos.length || offset > stat.size - header.length ||
        fs.readSync(fd, header, 0, header.length, offset) !== header.length ||
        header.readUInt32LE(0) !== 0x00004550) {
      throw new Error("Expected a Windows PE executable (invalid PE header)");
    }
    const machine = MACHINE.get(header.readUInt16LE(4));
    const flags = header.readUInt16LE(22);
    if (!machine || header.readUInt16LE(20) < 112 || header.readUInt16LE(24) !== 0x20b ||
        offset + 24 + header.readUInt16LE(20) > stat.size ||
        (flags & 0x0002) === 0 || (flags & 0x2000) !== 0) {
      throw new Error("Expected a native x64 or ARM64 Windows executable (PE32+, not a DLL)");
    }
    return machine;
  } finally {
    fs.closeSync(fd);
  }
}

export function requireWindowsExecutableArch(file, expected) {
  if (!["x64", "arm64"].includes(expected)) throw new Error(`Unsupported Windows target architecture: ${expected}`);
  const actual = windowsExecutableArch(file);
  if (actual !== expected) throw new Error(`Windows executable architecture is ${actual}; expected ${expected}`);
}
