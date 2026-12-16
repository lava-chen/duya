import { AIError, fetchResponse, responseError } from "../core/errors.js";
import { pollDeviceCodeFlow, trustedHttpsUrl } from "./device-code.js";
import type { AuthCredential, OAuthStrategy } from "./types.js";

const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const XAI_DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3600;

function parseXaiToken(
  raw: unknown,
  now: () => number,
  previousRefreshToken?: string,
): Extract<AuthCredential, { type: "oauth" }> {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const access = obj.access_token;
  const refresh =
    obj.refresh_token === undefined && previousRefreshToken
      ? previousRefreshToken
      : obj.refresh_token;
  const expiresIn =
    typeof obj.expires_in === "number" && Number.isFinite(obj.expires_in) && obj.expires_in > 0
      ? obj.expires_in
      : DEFAULT_TOKEN_LIFETIME_SECONDS;

  if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh) {
    throw new AIError("auth_invalid", "xAI OAuth token response is invalid");
  }
  return {
    type: "oauth",
    accessToken: access,
    refreshToken: refresh,
    expiresAt: now() + expiresIn * 1000 - REFRESH_SKEW_MS,
  };
}

/** xAI (SuperGrok / X Premium) RFC 8628 device-code OAuth strategy with refresh. */
export function xaiOAuth(
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): OAuthStrategy {
  return {
    async login(driver, _callbackUrl, signal) {
      signal?.throwIfAborted();
      const deviceResp = await fetchResponse(fetchImpl, XAI_DEVICE_CODE_URL, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
        body: new URLSearchParams({
          client_id: XAI_CLIENT_ID,
          scope: XAI_SCOPE,
          referrer: "duya",
        }),
      });
      if (!deviceResp.ok) throw await responseError(deviceResp);

      const d = (await deviceResp.json().catch(() => {
        throw new AIError("protocol_error", "xAI device code returned invalid JSON");
      })) as Record<string, unknown>;
      const verificationUri = trustedHttpsUrl(d.verification_uri);
      const verificationUriComplete = trustedHttpsUrl(d.verification_uri_complete);
      if (typeof d.device_code !== "string" || typeof d.user_code !== "string" || !verificationUri) {
        throw new AIError("auth_invalid", "Invalid xAI device code response");
      }

      if (driver.onDeviceCode) {
        await driver.onDeviceCode(
          {
            providerId: "xai",
            userCode: d.user_code,
            verificationUri,
            verificationUriComplete,
            intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
            expiresInSeconds: typeof d.expires_in === "number" ? d.expires_in : undefined,
          },
          signal,
        );
      }

      return pollDeviceCodeFlow<Extract<AuthCredential, { type: "oauth" }>>({
        intervalSeconds: typeof d.interval === "number" ? d.interval : undefined,
        expiresInSeconds: typeof d.expires_in === "number" ? d.expires_in : undefined,
        waitBeforeFirstPoll: true,
        signal,
        poll: async () => {
          const resp = await fetchResponse(fetchImpl, XAI_TOKEN_URL, {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/x-www-form-urlencoded",
            },
            signal,
            body: new URLSearchParams({
              grant_type: "urn:ietf:params:oauth:grant-type:device_code",
              client_id: XAI_CLIENT_ID,
              device_code: String(d.device_code),
            }),
          });
          const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
          if (resp.ok && typeof body.access_token === "string") {
            return { status: "complete", value: parseXaiToken(body, now) };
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
            message: typeof body.error === "string" ? `xAI login failed: ${body.error}` : "xAI login denied",
          };
        },
      });
    },

    async refresh(credential, signal) {
      signal?.throwIfAborted();
      const resp = await fetchResponse(fetchImpl, XAI_TOKEN_URL, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        signal,
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: XAI_CLIENT_ID,
          refresh_token: credential.refreshToken,
        }),
      });
      if (!resp.ok) throw await responseError(resp);
      return parseXaiToken(
        await resp.json().catch(() => {
          throw new AIError("protocol_error", "xAI token refresh returned invalid JSON");
        }),
        now,
        credential.refreshToken,
      );
    },
  };
}
