/** A single configured model-profile segment, never a resource path or provider URL. */
export function isWorkerModelProfile(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
}
