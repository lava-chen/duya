import path from "node:path";
import { existsSync } from "node:fs";

export function cliPackageLayout(platform, arch) {
  if (!["linux", "darwin", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) {
    throw new Error(`Unsupported native CLI target: ${platform}-${arch}`);
  }
  const windows = platform === "win32";
  return {
    node: windows ? "node.exe" : "node",
    daemon: windows ? "duya-kerneld.exe" : "duya-kerneld",
    installer: windows ? "install.ps1" : "install.sh",
    releasePlatform: windows ? "win" : platform,
    arch,
  };
}

export function findNodeLicense(execPath, platform, exists = existsSync) {
  const exeDir = path.dirname(execPath);
  // Node's Windows zip contains LICENSE alongside node.exe; Unix tarballs
  // put the executable in bin/ and LICENSE at the distribution root.
  const names = platform === "win32" ? ["LICENSE", "LICENSE.txt"] : ["../LICENSE"];
  const license = names.map(name => path.resolve(exeDir, name)).find(exists);
  if (!license) throw new Error("Node distribution LICENSE is missing; use the official Node distribution.");
  return license;
}
