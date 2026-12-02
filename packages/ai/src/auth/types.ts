import type { AuthAccountMeta } from "../schema.js";

export type AuthCredential =
  | { type: "api_key"; key: string }
  | { type: "oauth"; accessToken: string; refreshToken: string; expiresAt: number };

export interface AuthAccount {
  meta: AuthAccountMeta;
  credential: AuthCredential;
}

/** Host supplies encryption and cross-process serialization. Never implement this in a renderer. */
export interface AccountStore {
  read(accountId: string): Promise<AuthAccount | undefined>;
  modify(accountId: string, update: (current: AuthAccount | undefined) => Promise<AuthAccount | undefined>): Promise<AuthAccount | undefined>;
  delete(accountId: string): Promise<void>;
}

export interface OAuthInteractionDriver {
  /** Host opens a browser and returns the full callback URL after validating its listener/path. */
  authorize(url: string, callbackUrl: string, signal?: AbortSignal): Promise<string>;
}

export interface OAuthStrategy {
  login(driver: OAuthInteractionDriver, callbackUrl: string, signal?: AbortSignal): Promise<AuthCredential>;
  refresh?(credential: Extract<AuthCredential, { type: "oauth" }>, signal?: AbortSignal): Promise<AuthCredential>;
}
