import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelCatalogClient } from "../models.mjs";

test("models.list forwards a narrow query to the configured Host", async () => {
  const query = { interface: "decision", capabilities: { batch: true, questionKind: "predicate" } };
  const fixture = [{ providerId: "fake", modelId: "decision", connections: [] }];
  const client = createModelCatalogClient({ async listCapabilities(input) {
    assert.deepEqual(input, query);
    return fixture;
  } });
  assert.deepEqual(await client.models.list(query), fixture);
});

test("malformed capability filters and authority requests fail before reaching the Host", async () => {
  const client = createModelCatalogClient({ async listCapabilities() { assert.fail("unexpected catalog call"); } });
  for (const query of [
    { interface: "realtime", capabilities: { batch: true } },
    { interface: "action", capabilities: { episodeReset: "false" } },
    { interface: "decision", capabilities: { questionKind: "unknown" } },
    { interface: "decision", accountId: "other" },
    { interface: "generation", endpoint: "http://127.0.0.1:9999" },
    JSON.parse('{"capabilities":{"__proto__":true},"interface":"decision"}'),
  ]) await assert.rejects(client.models.list(query), TypeError);
});
