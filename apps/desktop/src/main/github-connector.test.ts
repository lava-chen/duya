import { expect, test, vi } from "vitest";
import { githubBrokerFetch, githubInstallationStart, inspectGithubInstallationCallback, inspectGithubLoopbackCallback, officialClientId } from "./github-connector";

const endpoint = "https://github.com/login/oauth/access_token";
const request = (body: Record<string, string>) => ({ method: "POST", body: new URLSearchParams(body).toString() });

test("forwards only the official app's code and PKCE proof to the fixed broker", async () => {
  const direct = vi.fn<typeof fetch>();
  const exchange = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  await githubBrokerFetch(direct, exchange)(endpoint, request({ client_id: officialClientId, grant_type: "authorization_code",
    code: "test-code", code_verifier: "test-proof", resource: "https://example.org", redirect_uri: "http://127.0.0.1:43131/mcp/oauth-callback" }));
  expect(direct).not.toHaveBeenCalled();
  const [url, options] = exchange.mock.calls[0]!;
  expect(url).toBe("https://www.duya.dev/api/connectors/github/token");
  expect(options?.redirect).toBe("error");
  expect(JSON.parse(options?.body as string)).toEqual({ grant_type: "authorization_code", code: "test-code", code_verifier: "test-proof" });
});

test("exchanges only the official client's refresh against the fixed endpoint", async () => {
  const direct = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const exchange = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const fetcher = githubBrokerFetch(direct, exchange);
  const refresh = (client_id: string) => request({ client_id, grant_type: "refresh_token", refresh_token: "synthetic" });
  await fetcher(endpoint, refresh(officialClientId));
  await expect(fetcher(endpoint, refresh("old-client"))).rejects.toThrow("Sign in again");
  await expect(fetcher("https://github.com/other", refresh(officialClientId))).rejects.toThrow("Unapproved");
  expect(direct).not.toHaveBeenCalled();
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(JSON.parse(exchange.mock.calls[0]![1]?.body as string)).toEqual({ grant_type: "refresh_token", refresh_token: "synthetic" });
});

test("only the exact loopback callback can consume a unique matching state", () => {
  const target = new URL("http://127.0.0.1:43131/mcp/oauth-callback");
  const valid = { method: "GET", host: target.host, target: target.pathname + "?state=valid&code=test-code" };
  expect(inspectGithubLoopbackCallback(valid, target, "valid")).toEqual({ code: "test-code" });
  expect(inspectGithubLoopbackCallback({ ...valid, method: "POST" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, host: "elsewhere.example" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&state=valid" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&iss=https://elsewhere.example" }, target, "valid")).toBeNull();
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&code=other" }, target, "valid")).toEqual({});
  expect(inspectGithubLoopbackCallback({ ...valid, target: valid.target + "&error=access_denied" }, target, "valid")).toEqual({});
});

test("keeps GitHub repository selection separate from OAuth and checks its unique state", () => {
  const start = githubInstallationStart("duya-connector-write-lab", "install-nonce");
  expect(start.href).toBe("https://github.com/apps/duya-connector-write-lab/installations/new?state=install-nonce");
  const callback = new URL("http://127.0.0.1:43131/mcp/github-installation");
  const valid = { method: "GET", host: callback.host,
    target: callback.pathname + "?state=install-nonce&installation_id=57&setup_action=install" };
  expect(inspectGithubInstallationCallback(valid, callback, "install-nonce")).toBe(57);
  expect(inspectGithubInstallationCallback(valid, callback, "oauth-nonce")).toBeNull();
  for (const target of [valid.target + "&installation_id=12", valid.target + "&state=second",
    valid.target.replace("setup_action=install", "setup_action=request"), valid.target.replace("=57", "=9007199254740993"),
    "https://github.com" + valid.target, valid.target.replace("/github-installation", "/oauth-callback")]) {
    expect(inspectGithubInstallationCallback({ ...valid, target }, callback, "install-nonce")).toBeNull();
  }
});
