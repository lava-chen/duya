import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKernelHost } from "./kernel-host";

afterEach(() => vi.unstubAllEnvs());

test("inspecting an ordinary Desktop kernel does not start or expose App control", () => {
  const host = createKernelHost("/not-used/duya-kerneld");
  expect(host.inspectOwnedAppKernelControl()).toEqual({ available: false, reason: "APP_CONTROL_NOT_OPTED_IN" });
});
test("opted-in proof does not start, attach to, or grant control over an unowned kernel", () => {
  const host = createKernelHost("/not-used/duya-kerneld", { expectedExecutableSha256: "a".repeat(64) });
  expect(host.inspectOwnedAppKernelControl()).toEqual({ available: false, reason: "NO_VERIFIED_OWNED_KERNEL" });
});

const executable = process.env.DUYA_TEST_OWNED_APP_KERNEL;
const sha256 = process.env.DUYA_TEST_OWNED_APP_KERNEL_SHA256;
test.runIf(process.platform === "linux" && Boolean(executable && sha256))(
  "verified real kerneld remains blocked without protocol; adopted, stopped, mismatched and restarted proofs are distinct",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "duya-owned-app-kernel-"));
    vi.stubEnv("DUYA_DATA_DIR", root);
    vi.stubEnv("DUYA_DATA_ROOT", root);
    vi.stubEnv("DUYA_KERNEL_SOCKET", undefined);
    vi.stubEnv("DUYA_KERNEL_WS_URL", undefined);
    vi.stubEnv("DUYA_KERNEL_WS_TOKEN", undefined);
    const proof = { expectedExecutableSha256: sha256! };
    const owner = createKernelHost(executable!, proof);
    const adopted = createKernelHost(executable!, proof);
    const mismatch = createKernelHost(executable!, { expectedExecutableSha256: "0".repeat(64) });
    try {
      expect((await owner.getEndpoint()).mode).toBe("embedded");
      const first = owner.inspectOwnedAppKernelControl();
      expect(first).toMatchObject({ available: false, reason: "NO_PRIVATE_PINNED_LAUNCH_PROTOCOL", kernelEpoch: expect.any(String) });
      expect(Object.keys(first).sort()).toEqual(["available", "kernelEpoch", "reason"]);
      expect((await adopted.getEndpoint()).mode).toBe("external");
      expect(adopted.inspectOwnedAppKernelControl()).toEqual({ available: false, reason: "NO_VERIFIED_OWNED_KERNEL" });

      await owner.stop();
      expect(owner.inspectOwnedAppKernelControl()).toEqual({ available: false, reason: "NO_VERIFIED_OWNED_KERNEL" });
      await mismatch.getEndpoint();
      expect(mismatch.inspectOwnedAppKernelControl()).toEqual({ available: false, reason: "NO_VERIFIED_OWNED_KERNEL" });
      await mismatch.stop();

      await owner.getEndpoint();
      const second = owner.inspectOwnedAppKernelControl();
      expect(second).toMatchObject({ available: false, reason: "NO_PRIVATE_PINNED_LAUNCH_PROTOCOL", kernelEpoch: expect.any(String) });
      expect(second).not.toEqual(first);
    } finally {
      await owner.stop();
      await mismatch.stop();
      await adopted.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  30_000,
);
