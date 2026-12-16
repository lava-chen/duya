import { AIError } from "../core/errors.js";
import type { AccountStore, AuthAccount, AuthCredential, OAuthStrategy } from "./types.js";

/** Instance belongs to one Host. Store.modify additionally locks across Host processes. */
export class RefreshCoordinator {
  private readonly flights = new Map<string, Promise<AuthAccount>>();

  constructor(private readonly store: AccountStore, private readonly now = Date.now) {}

  async resolve(accountId: string, providerId: string, strategy?: OAuthStrategy,
    rejectedToken?: string, signal?: AbortSignal): Promise<AuthAccount> {
    signal?.throwIfAborted();
    const read = await waitFor(this.store.read(accountId), signal);
    this.validate(read, providerId);
    if (!this.needsRefresh(read, rejectedToken)) return read;
    const existing = this.flights.get(accountId);
    if (existing) {
      const account = await waitFor(existing, signal);
      this.validate(account, providerId);
      if (!this.needsRefresh(account, rejectedToken)) return account;
      // An ordinary resolution must not swallow a forced refresh of the same token.
      return this.resolve(accountId, providerId, strategy, rejectedToken, signal);
    }
    const operation = this.store.modify(accountId, async (account) => {
      this.validate(account, providerId);
      if (!this.needsRefresh(account, rejectedToken)) return account;
      if (account.credential.type !== "oauth" || !strategy?.refresh) {
        throw new AIError("auth_expired", "Model account requires login");
      }
      // Shared refresh has its own deadline: cancelling one waiter must not cancel others.
      const refreshSignal = AbortSignal.timeout(60_000);
      const refreshed = await waitFor(strategy.refresh(account.credential, refreshSignal), refreshSignal);
      return { meta: { ...account.meta, status: "ready", authType: refreshed.type,
        expiresAt: refreshed.type === "oauth" ? refreshed.expiresAt : undefined }, credential: refreshed };
    }).then((account) => {
      this.validate(account, providerId);
      return account;
    });
    const flight = operation.finally(() => {
      if (this.flights.get(accountId) === flight) this.flights.delete(accountId);
    });
    this.flights.set(accountId, flight);
    return waitFor(flight, signal);
  }

  private validate(account: AuthAccount | undefined, providerId: string): asserts account is AuthAccount {
    if (!account || account.meta.providerId !== providerId) {
      throw new AIError("auth_invalid", "Model account is missing or belongs to another provider");
    }
    if (account.meta.status === "needs_reauth") throw new AIError("auth_expired", "Model account requires login");
  }

  private needsRefresh(account: AuthAccount, rejectedToken?: string): boolean {
    return account.credential.type === "oauth" && (rejectedToken === undefined
      ? account.credential.expiresAt <= this.now() + 300_000
      : account.credential.accessToken === rejectedToken);
  }

}

export function credentialToken(credential: AuthCredential): string {
  return credential.type === "api_key" ? credential.key : credential.accessToken;
}

/** Abort one wait without cancelling or leaving an unhandled shared operation. */
function waitFor<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}
