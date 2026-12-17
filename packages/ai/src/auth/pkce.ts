import { AIError } from "../core/errors.js";

export function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function randomToken(byteLength = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function generatePkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return {
    verifier,
    challenge: base64url(new Uint8Array(digest)),
  };
}

export function safeUrl(raw: string, message = "OAuth callback URL is invalid"): URL {
  try {
    return new URL(raw);
  } catch {
    throw new AIError("invalid_request", message);
  }
}

export function validateLoopbackOrHttpsCallback(callbackUrl: string): URL {
  const callback = safeUrl(callbackUrl);
  if (
    callback.protocol !== "https:" &&
    !(
      callback.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(callback.hostname)
    )
  ) {
    throw new AIError("invalid_request", "OAuth callback must use HTTPS or loopback HTTP");
  }
  return callback;
}
