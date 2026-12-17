import { AIError, fetchResponse, responseError } from "../core/errors.js";
import {
  generatePkcePair,
  randomToken,
  safeUrl,
  validateLoopbackOrHttpsCallback,
} from "./pkce.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const RESOURCE = "https://api.openai.com/v1";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
const EXPIRY_SKEW_MS = 3 * 60 * 1000;

function parseTokenResponse(
  raw: unknown,
  now: () => number,
): Extract<AuthCredential, { type: "oauth" }> {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const access = obj.access_token;
  const refresh = obj.refresh_token;
  const scope = obj.scope;
  const expiresIn = obj.expires_in;

  if (
    typeof access !== "string" ||
    !access ||
    typeof refresh !== "string" ||
    !refresh ||
    typeof scope !== "string" ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new AIError("auth_invalid", "OpenAI ChatGPT OAuth token response is invalid");
  }
  const scopes = scope.trim().split(/\s+/);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE)) {
    throw new AIError("auth_invalid", `OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE}`);
  }
  return {
    type: "oauth",
    accessToken: access,
    refreshToken: refresh,
    expiresAt: now() + expiresIn * 1000 - EXPIRY_SKEW_MS,
  };
}

/**
 * OpenAI ChatGPT direct API OAuth strategy (`https://api.openai.com/v1`).
 * Host driver supplies `ext_agent_host_id` via `hostId` option or generates a UUID per install.
 */
export function openAIChatGPTOAuth(
  fetchImpl: typeof fetch = fetch,
  options?: { hostId?: string; agentName?: string; now?: () => number },
): OAuthStrategy {
  const now = options?.now ?? Date.now;
  const hostId = options?.hostId ?? `urn:uuid:${crypto.randomUUID()}`;
  const agentName = options?.agentName ?? "Duya";

  return {
    async login(driver, callbackUrl, signal) {
      signal?.throwIfAborted();
      const callback = validateLoopbackOrHttpsCallback(callbackUrl);
      const { verifier, challenge } = await generatePkcePair();
      const state = randomToken(24);
      const nonce = randomToken(24);

      const authUrl = new URL(AUTHORIZE_URL);
      authUrl.search = new URLSearchParams({
        client_id: DYNAMIC_CLIENT_ID,
        agent_name_hint: agentName,
        ext_agent_host_id: hostId,
        response_type: "code",
        redirect_uri: callback.href,
        resource: RESOURCE,
        scope: SCOPE,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        nonce,
      }).toString();

      const result = safeUrl(await driver.authorize(authUrl.href, callback.href, signal));
      signal?.throwIfAborted();
      if (
        result.origin !== callback.origin ||
        result.pathname !== callback.pathname ||
        result.searchParams.get("state") !== state
      ) {
        throw new AIError("auth_invalid", "OAuth callback did not match this login");
      }
      const code = result.searchParams.get("code");
      const clientId = result.searchParams.get("client_id")?.trim() || DYNAMIC_CLIENT_ID;
      if (!code || result.searchParams.has("error")) {
        throw new AIError("auth_invalid", "OpenAI ChatGPT authorization was denied");
      }

      const resp = await fetchResponse(fetchImpl, TOKEN_URL, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          code_verifier: verifier,
          redirect_uri: callback.href,
          resource: RESOURCE,
        }),
      });
      if (!resp.ok) throw await responseError(resp);
      const parsed = await resp.json().catch(() => {
        throw new AIError("protocol_error", "OpenAI ChatGPT OAuth returned invalid JSON");
      });
      return parseTokenResponse(parsed, now);
    },

    async refresh(credential, signal) {
      signal?.throwIfAborted();
      const resp = await fetchResponse(fetchImpl, TOKEN_URL, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: DYNAMIC_CLIENT_ID,
          refresh_token: credential.refreshToken,
          resource: RESOURCE,
        }),
      });
      if (!resp.ok) throw await responseError(resp);
      const parsed = await resp.json().catch(() => {
        throw new AIError("protocol_error", "OpenAI ChatGPT OAuth refresh returned invalid JSON");
      });
      return parseTokenResponse(parsed, now);
    },
  };
}
