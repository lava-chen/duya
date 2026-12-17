import { describe, expect, it, vi } from "vitest";
import { ModelRuntime, type ProviderDefinition } from "../../runtime/model-runtime.js";
import type { AccountStore, AuthAccount } from "../../auth/types.js";
import { Decision, DecisionBatch, type DecisionBatchRequest } from "../../inference/decision/index.js";
import type { ProviderRoute } from "../../inference/governance.js";
import type { ModelProfile } from "../../core/schema.js";

const key = "qa-only-key";
const request = {
  state: { kind: "json", value: { ticket: "render takes a long time", attempts: 2 } },
  questions: [
    { id: "team", kind: "choice", instructions: "Route to a team", choices: [{ value: "render" }, { value: "support", description: "general" }] },
    { id: "retry", kind: "predicate", instructions: "Has already tried twice" },
    { id: "urgency", kind: "score", instructions: "Estimate urgency", levels: ["low", "high"] },
  ],
} satisfies DecisionBatchRequest;
const answers = {
  team: { type: "choice", choice: "render", confidence: 0.86, probabilities: { render: 0.91, support: 0.09 } },
  retry: { type: "noul", noul: 0.97 },
  urgency: { type: "score", score: 0.26, legend: { "0": "low", "1": "high" }, probabilities: { "0": 0.74, "1": 0.26 } },
};
function setup(modelId = "typesafe/jev-1.14", wrongAccount?: Partial<AuthAccount["meta"]>) {
  const profile = { id: "decision-profile", accountId: "or-qa", providerId: "openrouter", modelId } satisfies ModelProfile;
  const route = { profileId: profile.id, model: { providerId: profile.providerId, modelId },
    accountId: profile.accountId, revision: "approved-r1", capabilityId: DecisionBatch.id,
    endpoint: "https://openrouter.ai/api/v1/decisions" } satisfies ProviderRoute;
  const read = vi.fn<AccountStore["read"]>().mockResolvedValue({
    meta: { accountId: profile.accountId, providerId: profile.providerId, label: "QA", authType: "api_key", status: "ready", ...wrongAccount },
    credential: { type: "api_key", key },
  });
  const runtime = new ModelRuntime({ read, delete: vi.fn(), modify: vi.fn() });
  const fetch = vi.fn<typeof globalThis.fetch>();
  const controller = new AbortController();
  const reportUsage = vi.fn();
  const authorize = vi.fn(() => ({ signal: controller.signal, reportUsage }));
  const mount = () => runtime.registerDecisionBatchRoute(profile, route, { fetch });
  const resolve = () => runtime.capability(DecisionBatch, route, { authorize });
  const wire = (values: unknown = answers, extra: Record<string, unknown> = {}) =>
    Response.json({ model: modelId, id: "gen-dec-fixture", answers: values, ...extra });
  return { runtime, profile, route, read, fetch, controller, authorize, reportUsage, mount, resolve, wire };
}

describe("versioned batch decision route", () => {
  it.each(["typesafe/jev-1.14", "liquid/d1.2"])("dispatches three question kinds in one call on %s", async model => {
    const f = setup(model);
    f.mount();
    f.fetch.mockResolvedValue(f.wire(answers, { usage: { input_tokens: 84, output_tokens: 0 } }));
    const service = await f.resolve();
    expect(service.features.questionKinds).toEqual(["choice", "predicate", "score"]);
    const res = await service.decideBatch(request);
    expect(f.authorize).toHaveBeenCalledExactlyOnceWith(f.route);
    expect(res.answers.map(({ id, answer }) => [id, answer.kind])).toEqual([["team", "choice"], ["retry", "predicate"], ["urgency", "score"]]);
    expect(res.answers[2]?.answer).toMatchObject({
      value: 0.26, probabilities: [{ value: "low", probability: 0.74 }, { value: "high", probability: 0.26 }],
    });
    expect(res.usage).toMatchObject({ status: "complete", operationId: "gen-dec-fixture" });
    expect(f.reportUsage).toHaveBeenCalledOnce();
    expect(f.fetch).toHaveBeenCalledOnce();
    const [url, init] = f.fetch.mock.calls[0]!;
    expect(url).toBe(f.route.endpoint);
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(init?.body as string)).toEqual({
      model, state: request.state.value, questions: {
        team: { type: "choice", instructions: "Route to a team", criteria: { render: null, support: "general" } },
        retry: { type: "noul", instructions: "Has already tried twice" },
        urgency: { type: "score", instructions: "Estimate urgency", criteria: ["low", "high"] },
      },
    });
  });

  it("does not dispatch under another revision, endpoint, capability, account or denied authorization", async () => {
    const f = setup();
    f.mount();
    for (const change of [{ revision: "stale" }, { endpoint: "https://example.invalid" }, { accountId: "other" }])
      await expect(f.runtime.capability(DecisionBatch, { ...f.route, ...change }, { authorize: f.authorize })).rejects.toThrow();
    await expect(f.runtime.capability(Decision, { ...f.route, capabilityId: Decision.id }, { authorize: f.authorize })).rejects.toThrow();
    await expect(f.runtime.capability(DecisionBatch, f.route, { authorize: () => { throw Error("denied"); } })).rejects.toThrow("denied");
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("does not borrow custom endpoints, arbitrary model IDs or another provider’s keys", async () => {
    const f = setup("typesafe/jev-1.14", { providerId: "openai" });
    expect(f.runtime.decisionBatchFeatures({ ...f.profile, modelId: "anything/else" })).toBeUndefined();
    expect(() => f.runtime.registerDecisionBatchRoute({ ...f.profile, baseUrlOverride: "https://example.invalid" }, f.route)).toThrow();
    f.mount();
    await expect((await f.resolve()).decideBatch(request)).rejects.toMatchObject({ code: "auth_invalid" });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("reports refused, missing and invalid answers per question, without exposing upstream text", async () => {
    const f = setup();
    f.mount();
    f.fetch.mockResolvedValue(f.wire({
      team: { ...answers.team, probabilities: { render: 0.91, support: 0.4 } },
      retry: { type: "refusal", explanation: "private" },
      invented: { type: "noul", noul: 1 },
    }, { usage: { input_tokens: 84 } }));
    const res = await (await f.resolve()).decideBatch(request);
    expect(res.answers).toEqual([
      { id: "team", answer: { kind: "unknown", reason: "invalid_response" } },
      { id: "retry", answer: { kind: "unknown", reason: "refused" } },
      { id: "urgency", answer: { kind: "unknown", reason: "missing" } },
    ]);
    expect(res.usage).toMatchObject({ status: "partial", measurements: [{ dimension: "reported.input", value: 84 }] });
  });

  it("rejects wrong model receipts, truncation and wrong score labels", async () => {
    const f = setup();
    f.mount();
    f.fetch.mockResolvedValueOnce(f.wire(answers, { model: "other/model" }))
      .mockResolvedValueOnce(f.wire(answers, { truncated: true }))
      .mockResolvedValueOnce(f.wire({ ...answers, urgency: { ...answers.urgency, legend: { "0": "high", "1": "low" } } }));
    const service = await f.resolve();
    expect((await service.decideBatch(request)).answers.every(x => x.answer.kind === "unknown")).toBe(true);
    expect((await service.decideBatch(request)).answers.every(x => x.answer.kind === "unknown" && x.answer.reason === "truncated")).toBe(true);
    expect((await service.decideBatch(request)).answers[2]?.answer).toEqual({ kind: "unknown", reason: "invalid_response" });
  });

  it("rejects duplicate question IDs, over-limit inputs, unregistered formats and request-supplied model overrides", async () => {
    const f = setup();
    f.mount();
    const service = await f.resolve();
    for (const invalid of [
      { ...request, questions: [request.questions[0], request.questions[0]] },
      { ...request, questions: Array.from({ length: 17 }, (_, i) => ({ ...request.questions[0], id: "x" + i })) },
      { ...request, state: { kind: "text", text: "雨".repeat(7000) } },
      { ...request, state: { kind: "image", url: "https://not-used.invalid" } },
      { ...request, model: "other/model" },
    ]) await expect(service.decideBatch(invalid as DecisionBatchRequest)).rejects.toMatchObject({ code: "invalid_request" });
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it("discards late results on revocation and does not record their usage", async () => {
    const f = setup();
    f.mount();
    let upstream!: (response: Response) => void;
    let started!: () => void;
    const invoked = new Promise<void>(resolve => { started = resolve; });
    f.fetch.mockImplementationOnce(() => new Promise(resolve => { upstream = resolve; started(); }));
    const service = await f.resolve();
    const pending = service.decideBatch(request);
    const rejected = expect(pending).rejects.toThrow("revoked");
    await invoked;
    f.controller.abort(new Error("revoked"));
    upstream(f.wire(answers, { usage: { input_tokens: 84, output_tokens: 0 } }));
    await rejected;
    expect(f.fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(f.reportUsage).not.toHaveBeenCalled();
  });

  it("routes v2 to a different wire protocol without pretending Luna has OpenRouter features", async () => {
    const profile = { id: "single-v2", providerId: "openai", accountId: "oai-qa", modelId: "gpt-6-luna" };
    const route = { profileId: profile.id, model: { providerId: profile.providerId, modelId: profile.modelId },
      capabilityId: DecisionBatch.id, accountId: profile.accountId, revision: "r1",
      endpoint: "https://api.openai.com/v1/decisions" };
    const read = vi.fn<AccountStore["read"]>().mockResolvedValue({
      meta: { accountId: profile.accountId, providerId: profile.providerId, label: "QA", authType: "api_key", status: "ready" },
      credential: { type: "api_key", key },
    });
    const runtime = new ModelRuntime({ read, delete: vi.fn(), modify: vi.fn() });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ answers: [{
      type: "choice", name: "team", choice: "render", confidence: 0.86,
      probabilities: [{ value: "render", probability: 0.91 }, { value: "support", probability: 0.09 }],
    }] }));
    runtime.registerDecisionBatchRoute(profile, route, { fetch });
    const service = await runtime.capability(DecisionBatch, route, { authorize: () => ({ signal: new AbortController().signal }) });
    expect(service.features).toMatchObject({ stateKinds: ["text"], questionKinds: ["choice"], maxQuestions: 1 });
    await expect(service.decideBatch(request)).rejects.toMatchObject({ code: "invalid_request" });
    expect(fetch).not.toHaveBeenCalled();
    const [choice] = request.questions;
    await expect(service.decideBatch({ state: { kind: "text", text: "render issue" }, questions: [choice!] })).resolves.toMatchObject({
      answers: [{ id: "team", answer: { kind: "choice", value: "render" } }],
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string)).toMatchObject({
      model: "gpt-6-luna", input: "render issue", questions: [{ type: "choice", name: "team" }],
    });
  });

  it("supports a non-OpenAI v1 provider without adding runtime cases", async () => {
    const decide = vi.fn().mockResolvedValue({ type: "unknown", reason: "refused" });
    const provider: ProviderDefinition = {
      id: "other", baseUrl: "https://example.invalid", family: "openai-chat",
      decision: { endpoint: "https://example.invalid/judge", single: { supportsModel: model => model === "judge", decide } },
    };
    const profile = { id: "v1", providerId: "other", accountId: "v1-account", modelId: "judge" };
    const read = vi.fn<AccountStore["read"]>().mockResolvedValue({
      meta: { accountId: profile.accountId, providerId: "other", label: "QA", authType: "api_key", status: "ready" },
      credential: { type: "api_key", key },
    });
    const runtime = new ModelRuntime({ read, delete: vi.fn(), modify: vi.fn() }, [provider]);
    const single = { input: "same interface", question: { name: "r", instructions: "choose", choices: [{ value: "a" }, { value: "b" }] } };
    await expect(runtime.decide(profile, single)).resolves.toEqual({ type: "unknown", reason: "refused" });
    expect(decide).toHaveBeenCalledExactlyOnceWith("judge", single, { apiKey: key });
  });
});
