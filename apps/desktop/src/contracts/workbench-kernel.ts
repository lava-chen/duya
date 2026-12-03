/** Narrow, renderer-owned connection to the local Kernel control plane. */
export interface WorkbenchKernelAPI {
  connect(): Promise<string>;
  call(id: string, operation: string, payload: unknown): Promise<unknown>;
  watch(id: string, key: string, request: unknown): Promise<void>;
  unwatch(id: string, key: string): Promise<void>;
  close(id: string): Promise<void>;
  onEvent(callback: (event: unknown) => void): () => void;
}
