/** An isolated synthetic Generation → finite plan → local Dexter prediction proof. */
import { readFile, stat } from "node:fs/promises";
import { ModelRuntime } from "@duya/ai";
import { FileAccountStore } from "../../packages/client/dist/host/account-store.js";
import { runDexterSmoke } from "../../packages/ai/src/testing/dexter/real-smoke.mjs";

const INPUT = "This is a synthetic fixture. Goal: locate the cool-colored circle. "
  + "The only two colors available are red and blue. Return only RED or BLUE.";
const pinned = {
  "local-qwen": { providerId: "openai-compatible", modelId: "qwen4-35b-a3b-compact",
    baseUrlOverride: "http://127.0.0.1:18876/v1" },
  "codex": { providerId: "openai-codex", modelId: "gpt-6-luna",
    baseUrlOverride: "https://chatgpt.com/backend-api" },
};
const [route, accountId, dataDir, source, python, checkpoint] = process.argv.slice(2);
if (route === "--resume") {
  try {
    if (!accountId || !dataDir || !source || !python || checkpoint || (await stat(accountId)).size > 4096) throw new Error();
    const proof = JSON.parse(await readFile(accountId, "utf8"));
    if (proof.stage !== "generation" || !Object.hasOwn(pinned, proof.route)
      || pinned[proof.route].modelId !== proof.model || proof.expected_target !== "blue"
      || !["red", "blue"].includes(proof.target) || !Number.isFinite(proof.wall_ms)
      || proof.wall_ms < 0 || proof.wall_ms > 35_000 || proof.physical_actions !== 0) throw new Error();
    console.log(JSON.stringify({ stage: "generation_reused", route: proof.route, model: proof.model, target: proof.target }));
    await runDexterSmoke(["--run", dataDir, source, python], proof.target);
  } catch {
    console.error("Could not resume the synthetic Dexter probe from the saved Generation result.");
    process.exitCode = 2;
  }
} else {
  const generationOnly = source === "--generation-only" && !python && !checkpoint;
  if (!Object.hasOwn(pinned, route) || !accountId || !dataDir || (!generationOnly && (!source || !python || !checkpoint))) {
    console.error("Usage: node run.mjs <local-qwen|codex> <account-id> <duya-data-dir> [--generation-only | <pinned-dexter-source> <python3.13> <verified-checkpoint>]");
    process.exitCode = 2;
  } else {
    let stage = "read_account";
    try {
      const profile = { ...pinned[route], accountId, id: `synthetic-combo-${route}` };
      const existing = new FileAccountStore(dataDir);
      const authorized = (await existing.list()).find(meta => meta.accountId === accountId);
      if (!authorized || authorized.status !== "ready" || authorized.providerId !== profile.providerId) {
        throw new Error("Existing route is not ready");
      }
      // Deliberately no authentication changes or refresh side effects in this proof.
      const store = {
        read: id => id === accountId ? existing.read(id) : Promise.resolve(undefined),
        modify: () => Promise.reject(new Error("Account mutations are disabled")),
        delete: () => Promise.reject(new Error("Account mutations are disabled")),
      };
      const runtime = new ModelRuntime(store);
      stage = "generation_request";
      const start = performance.now();
      const result = await runtime.complete(profile, {
        messages: [{ role: "user", content: [{ type: "text", text: INPUT }] }],
        maxTokens: 32,
      }, { signal: AbortSignal.timeout(30_000), requiredModelEndpoint: profile.baseUrlOverride });
      stage = "finite_output";
      const text = result.content.filter(item => item.type === "text").map(item => item.text).join("").trim();
      if (text !== "BLUE" && text !== "RED") throw new Error("Plan was invalid for the synthetic fixture");
      console.log(JSON.stringify({
        stage: "generation", route, model: profile.modelId, target: text.toLowerCase(), expected_target: "blue",
        wall_ms: Math.round((performance.now() - start) * 10) / 10, physical_actions: 0,
      }));
      stage = "dexter";
      if (!generationOnly) await runDexterSmoke(["--run", source, python, checkpoint], text.toLowerCase());
    } catch (error) {
      const allowedCodes = ["invalid_request", "auth_invalid", "auth_required", "timeout", "aborted", "provider_unavailable", "network", "rate_limited"];
      const code = allowedCodes.includes(error?.code) ? error.code : "unclassified";
      console.error(JSON.stringify({ stage, outcome: "failed", code }));
      process.exitCode = 2;
    }
  }
}
