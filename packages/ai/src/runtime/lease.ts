/** Stop the caller waiting on revocation. Provider-owned operations must also close underlying IO. */
export async function awaitLease<T>(signal: AbortSignal, call: () => Promise<T> | T): Promise<T> {
  signal.throwIfAborted();
  let remove = () => {};
  try {
    const revoked = new Promise<never>((_, reject) => {
      const listener = () => reject(signal.reason);
      signal.addEventListener("abort", listener, { once: true });
      remove = () => signal.removeEventListener("abort", listener);
    });
    const result = await Promise.race([revoked, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return call();
    })]);
    signal.throwIfAborted();
    return result;
  } finally {
    remove();
  }
}
