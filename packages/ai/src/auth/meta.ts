import { AIError, fetchResponse, responseError } from "../core/errors.js";
import { pollDeviceCodeFlow, trustedHttpsUrl } from "./device-code.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const META_CLIENT_ID = "1031625952748946";
const META_AUTH_HOST = "https://auth.meta.com";
const META_API_KEY_MINT_URL = "https://api.meta.ai/muse-code/key";
const META_KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;

async function mintMetaApiKey(
  identityToken: string,
  fetchImpl: typeof fetch,
  now: () => number,
  signal?: AbortSignal,
): Promise<Extract<AuthCredential, { type: "oauth" }>> {
  const resp = await fetchResponse(fetchImpl, META_API_KEY_MINT_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${identityToken}`,
      "content-type": "application/json",
      "x-api-version": "1.0.0",
    },
    body: "{}",
    signal,
  });
  if (!resp.ok) throw await responseError(resp);
  let raw: unknown;
  try {
    raw = await resp.json();
  } catch {
    throw new AIError("protocol_error", "Meta API key mint returned invalid JSON");
  }
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof obj.api_key !== "string" || !obj.api_key) {
    throw new AIError("auth_invalid", "Meta did not issue an API key");
  }
  return {
    type: "oauth",
    accessToken: obj.api_key,
    refreshToken: identityToken,
    expiresAt: now() + META_KEY_LIFETIME_MS,
  };
}

/** Meta Muse subscription device-code OAuth + short-lived API key minting. */
export function metaOAuth(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): OAuthStrategy {
  return {
    async login(driver, _callbackUrl, signal) {
      signal?.throwIfAborted();
      const deviceResp = await fetchResponse(fetchImpl, `${META_AUTH_HOST}/oidc/device/authorization/`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
        body: new URLSearchParams({ client_id: META_CLIENT_ID }),
      });
      if (!deviceResp.ok) throw await responseError(deviceResp);

      const d = (await deviceResp.json().catch(() => {
        throw new AIError("protocol_error", "Meta device authorization returned invalid JSON");
      })) as Record<string, unknown>;
      const verificationUri = trustedHttpsUrl(d.verification_uri_complete) ?? trustedHttpsUrl(d.verification_uri);
      if (typeof d.device_code !== "string" || typeof d.user_code !== "string" || !verificationUri) {
        throw new AIError("auth_invalid", "Invalid Meta device authorization response");
      }

      if (driver.onDeviceCode) {
        await driver.onDeviceCode(
          {
            providerId: "meta",
            userCode: d.user_code,
            verificationUri,
            intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
            expiresInSeconds: typeof d.expires_in === "number" ? d.expires_in : undefined,
          },
          signal,
        );
      }

      const identityToken = await pollDeviceCodeFlow<string>({
        intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
        expiresInSeconds: typeof d.expires_in === "number" ? d.expires_in : undefined,
        waitBeforeFirstPoll: true,
        signal,
        poll: async () => {
          const resp = await fetchResponse(fetchImpl, `${META_AUTH_HOST}/oidc/device/token/`, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/x-www-form-urlencoded",
            },
            signal,
            body: new URLSearchParams({
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              device_code: String(d.device_code),
              client_id: META_CLIENT_ID,
            }),
          });
          const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
          if (resp.ok && typeof body.access_token === "string" && body.access_token) {
            return { status: "complete", value: body.access_token };
          }
          if (body.error === "authorization_pending") return { status: "pending" };
          if (body.error === "slow_down") {
            return {
              status: "slow_down",
              intervalSeconds: typeof body.interval === "number" ? body.interval : undefined,
            };
          }
          return {
            status: "failed",
            message: typeof body.error === "string" ? `Meta login failed: ${body.error}` : "Meta login denied",
          };
        },
      });

      return mintMetaApiKey(identityToken, fetchImpl, now, signal);
    },

    refresh(credential, signal) {
      return mintMetaApiKey(credential.refreshToken, fetchImpl, now, signal);
    },
  };
}
