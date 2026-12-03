export type KernelEndpoint = { wsUrl: string; token: string; mode: "embedded" | "external" };
export type Theme = "system" | "light" | "dark";

export interface DuyaHostApi {
  kernel: {
    getEndpoint(): Promise<KernelEndpoint>;
    restart(): Promise<KernelEndpoint>;
  };
  dialog: { pickDirectory(): Promise<string | null> };
  shell: { openExternal(url: string): Promise<void> };
  app: {
    getMeta(): Promise<{ version: string; platform: string; isDev: boolean; localCodingDev: boolean }>;
    setThemeSource(source: Theme): Promise<void>;
  };
}
export const ipc = {
  endpoint: "kernel:getEndpoint", restart: "kernel:restart",
  pickDirectory: "dialog:pickDirectory", openExternal: "shell:openExternal",
  meta: "app:getMeta", theme: "app:setThemeSource",
} as const;
