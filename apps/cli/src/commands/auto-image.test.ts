import { afterEach, describe, expect, test } from "vitest";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveAutoImage } from "./auto-image.js";

const paths: string[] = [];
const image = "sha256:" + "0".repeat(64);
const override = "sha256:" + "a".repeat(64);

async function makeDataDir() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "duya-execution-config-"));
  paths.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(paths.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

describe("managed auto image selection", () => {
  test("loads owner-controlled config and prefers a caller-provided override", async () => {
    const dir = await makeDataDir();
    await writeFile(path.join(dir, "execution.json"), JSON.stringify({ auto: { image } }), { mode: 0o600 });
    await expect(resolveAutoImage(dir)).resolves.toBe(image);
    await expect(resolveAutoImage(dir, override)).resolves.toBe(override);
  });

  test("gives actionable guidance when missing or invalid", async () => {
    const dir = await makeDataDir();
    await expect(resolveAutoImage(dir)).rejects.toThrow(/auto\.image.*execution\.json.*DUYA_AUTO_IMAGE/);
    await expect(resolveAutoImage(dir, "latest")).rejects.toThrow(/full sha256 ID/);
  });

  test.skipIf(process.platform !== "linux")("refuses symlink and group-writable configuration", async () => {
    const dir = await makeDataDir();
    const config = path.join(dir, "execution.json");
    const target = path.join(dir, "other.json");
    await writeFile(target, JSON.stringify({ auto: { image } }));
    await symlink(target, config);
    await expect(resolveAutoImage(dir)).rejects.toThrow(/owner-controlled/);
    await rm(config);
    await writeFile(config, JSON.stringify({ auto: { image } }), { mode: 0o600 });
    const { chmod } = await import("node:fs/promises");
    await chmod(config, 0o620);
    await expect(resolveAutoImage(dir)).rejects.toThrow(/not writable by others/);
  });
});
