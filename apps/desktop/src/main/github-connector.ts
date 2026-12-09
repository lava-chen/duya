export const officialClientId = "Iv23liBK49Tafsp70umv";
const githubTokenEndpoint = "https://github.com/login/oauth/access_token";
const brokerEndpoint = "https://www.duya.dev/api/connectors/github/token";

export function githubBrokerFetch(direct: typeof fetch, exchange: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    // The official profile forwards read-only discovery directly. Every
    // credential-bearing POST must traverse the one fixed server-side broker.
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method === "GET") return direct(input, init);
    if (method !== "POST" || url !== githubTokenEndpoint || typeof init?.body !== "string") {
      throw new Error("Unapproved GitHub authorization endpoint.");
    }
    const form = new URLSearchParams(init.body);
    if (form.getAll("client_id").length !== 1 || form.get("client_id") !== officialClientId || form.has("client_secret")) {
      throw new Error("The credential is not for the official Duya GitHub App. Sign in again.");
    }
    const grant = form.get("grant_type");
    const fields = grant === "authorization_code"
      ? { grant_type: grant, code: form.get("code"), code_verifier: form.get("code_verifier") }
      : grant === "refresh_token" ? { grant_type: grant, refresh_token: form.get("refresh_token") } : null;
    if (!fields) throw new Error("Unsupported GitHub authorization request.");
    const deadline = AbortSignal.timeout(12_000);
    return exchange(brokerEndpoint, { method: "POST", redirect: "error", cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(fields), signal: init.signal ? AbortSignal.any([deadline, init.signal]) : deadline });
  };
}

/** Returns null for a request that must not consume state. A valid refusal consumes state too. */
export function inspectGithubLoopbackCallback(
  input: { method?: string; host?: string; target?: string },
  callback: URL,
  expectedState: string,
  expectedIssuer = "https://github.com/login/oauth",
): { code?: string } | null {
  if (input.method !== "GET" || input.host !== callback.host) return null;
  let url: URL;
  try { url = new URL(input.target ?? "/", callback); } catch { return null; }
  if (url.origin !== callback.origin || url.pathname !== callback.pathname) return null;
  const states = url.searchParams.getAll("state");
  const issuers = url.searchParams.getAll("iss");
  if (states.length !== 1 || states[0] !== expectedState ||
      (issuers.length > 0 && (issuers.length !== 1 || issuers[0] !== expectedIssuer))) return null;
  const codes = url.searchParams.getAll("code");
  if (url.searchParams.has("error") || codes.length !== 1 || !codes[0] || codes[0].length > 4096) return {};
  return { code: codes[0] };
}

export function githubInstallationStart(slug: string, state: string): URL {
  if (!/^[a-z0-9][a-z0-9-]{0,98}$/u.test(slug)) throw new Error("Invalid GitHub App slug.");
  const url = new URL("https://github.com/apps/" + slug + "/installations/new");
  url.searchParams.set("state", state);
  return url;
}

export function inspectGithubInstallationCallback(
  input: { method?: string; host?: string; target?: string },
  callback: URL,
  expectedState: string,
): number | null {
  if (input.method !== "GET" || input.host !== callback.host) return null;
  let url: URL;
  try { url = new URL(input.target ?? "/", callback); } catch { return null; }
  if (url.origin !== callback.origin || url.pathname !== callback.pathname) return null;
  const states = url.searchParams.getAll("state");
  const installations = url.searchParams.getAll("installation_id");
  const actions = url.searchParams.getAll("setup_action");
  if (states.length !== 1 || states[0] !== expectedState || installations.length !== 1 ||
    actions.length !== 1 || !["install", "update"].includes(actions[0]!) || !/^\d{1,16}$/u.test(installations[0]!)) return null;
  const id = Number(installations[0]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}
