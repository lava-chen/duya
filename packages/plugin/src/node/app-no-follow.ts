import { closeSync, constants, fstatSync, openSync, opendirSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

function checkPlatform() {
  if (process.platform !== "linux" || !constants.O_NOFOLLOW || !constants.O_DIRECTORY || !constants.O_NONBLOCK) {
    throw new Error("Verified App inspection requires retained Linux file descriptors.");
  }
}

const fdPath = (fd: number) => `/proc/self/fd/${fd}`;
const childPath = (fd: number, name: string) => {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new Error("Invalid App file component.");
  }
  return `${fdPath(fd)}/${name}`;
};

export function withAppChild<T>(parent: number, name: string, task: (fd: number) => T): T {
  const fd = openSync(childPath(parent, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return task(fd); }
  finally { closeSync(fd); }
}

export function withAppDirectory<T>(directory: string, task: (fd: number) => T): T {
  checkPlatform();
  if (!isAbsolute(directory)) throw new Error("App inspection requires an absolute directory.");
  const parts = directory.split("/").slice(1);
  let fd = openSync("/", constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    for (const name of parts) {
      const child = openSync(childPath(fd, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(fd);
      fd = child;
    }
    return task(fd);
  } finally { closeSync(fd); }
}

export function appDirectoryEntries(fd: number, limit: number): string[] {
  const stream = opendirSync(fdPath(fd), { bufferSize: 16 });
  const result: string[] = [];
  try {
    for (;;) {
      const next = stream.readSync();
      if (!next) return result.sort();
      if (result.length >= limit) throw new Error("App artifact exceeds its entry bound.");
      result.push(next.name);
    }
  } finally { stream.closeSync(); }
}

export function readBoundedAppFd(fd: number, limit: number): Buffer {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.size > BigInt(limit)) throw new Error("Expected a bounded regular App file.");
  const buffer = Buffer.alloc(Number(before.size) + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (!count) break;
    offset += count;
  }
  const after = fstatSync(fd, { bigint: true });
  if (offset !== Number(before.size) || after.size !== before.size || after.ino !== before.ino || after.dev !== before.dev ||
      after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
    throw new Error("App file changed during inspection.");
  }
  return buffer.subarray(0, offset);
}
