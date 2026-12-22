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

export const githubInstall = "https://github.com/apps/duya-github-connector/installations/new";

export async function githubAccess(get: (url: string, signal: AbortSignal) => Promise<unknown>, signal: AbortSignal) {
  try {
    const result = await get("https://api.github.com/user/installations?per_page=100",
      AbortSignal.any([signal, AbortSignal.timeout(6000)]));
    if (!result || typeof result !== "object" || !("installations" in result) || !Array.isArray(result.installations))
      return "unknown";
    for (const item of result.installations) {
      if (item?.app_id === 6126908 && !item.suspended_at && Number.isSafeInteger(item.id) && item.id > 0)
        return "installed";
    }
    return "choose";
  } catch { return "unknown"; }
}
