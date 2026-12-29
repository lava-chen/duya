export type DesktopNodeRuntime = {
  readonly program: string;
  readonly env: Record<string, string>;
};

export function resolveDesktopNodeRuntime(input: {
  isPackaged: boolean;
  execPath: string;
  env?: NodeJS.ProcessEnv;
}): DesktopNodeRuntime {
  const override = input.env?.DUYA_NODE_BIN?.trim();
  if (override) {
    return { program: override, env: {} };
  }
  if (input.isPackaged) {
    return { program: input.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  }
  // Split on both POSIX and Windows separators so cross-platform paths classify identically.
  const base = input.execPath.split(/[\\/]/).pop() ?? input.execPath;
  if (/^electron(?:\.exe)?$/i.test(base)) {
    return { program: input.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
  }
  return { program: input.execPath, env: {} };
}
