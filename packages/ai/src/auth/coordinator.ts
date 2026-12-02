import { AIError } from "../errors.js";
import type { AccountStore, AuthAccount, AuthCredential, OAuthStrategy } from "./types.js";

/** Instance belongs to one Host. Store.modify additionally locks across Host processes. */
export class RefreshCoordinator {
  private readonly flights = new Map<string, Promise<AuthAccount>>();

  constructor(private readonly store: AccountStore, private readonly now = Date.now) {}

  async resolve(accountId: string, providerId: string, strategy?: OAuthStrategy,
    rejectedToken?: string): Promise<AuthAccount> {
    const existing = this.flights.get(accountId);
    if (existing) {
      const account = await existing;
      if (account.meta.providerId !== providerId) throw new AIError("auth_invalid", "Model account belongs to another provider");
      return account;
    }
    const operation = this.store.modify(accountId, async (account) => {
      if (!account || account.meta.providerId !== providerId) {
        throw new AIError("auth_invalid", "Model account is missing or belongs to another provider");
      }
      if (account.meta.status === "needs_reauth") throw new AIError("auth_expired", "Model account requires login");
      const credential = account.credential;
      if (credential.type === "api_key") return account;
      // A parallel request may already have replaced the rejected access token.
      if (rejectedToken !== undefined && rejectedToken !== credential.accessToken) return account;
      if (rejectedToken === undefined && credential.expiresAt > this.now() + 300_000) return account;
      if (!strategy?.refresh) throw new AIError("auth_expired", "Model account requires login");
      const refreshed = await strategy.refresh(credential);
      return { meta: { ...account.meta, status: "ready", authType: refreshed.type,
        expiresAt: refreshed.type === "oauth" ? refreshed.expiresAt : undefined }, credential: refreshed };
    }).then((account) => {
      if (!account) throw new AIError("auth_invalid", "Model account is missing");
      return account;
    });
    this.flights.set(accountId, operation);
    try { return await operation; }
    finally { if (this.flights.get(accountId) === operation) this.flights.delete(accountId); }
  }
}

export function credentialToken(credential: AuthCredential): string {
  return credential.type === "api_key" ? credential.key : credential.accessToken;
}
