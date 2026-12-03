import type { UiTerminalPort } from "@duya/ui/extensions";

interface DesktopTerminalBridge {
  terminal: {
    spawn(options: { id: string; cwd: string; cols: number; rows: number }): Promise<{ ok: boolean; [key: string]: unknown }>;
    write(id: string, data: string): Promise<{ ok: boolean }>;
    resize(id: string, cols: number, rows: number): Promise<{ ok: boolean }>;
    kill(id: string): Promise<{ ok: boolean }>;
  };
  onTerminalOutput(callback: (event: { id: string; data: string }) => void): () => void;
  onTerminalExit(callback: (event: { id: string; code: number | null }) => void): () => void;
}

export function createDesktopWorkbenchTerminal(bridge: DesktopTerminalBridge): UiTerminalPort {
  return {
    async open(options) {
      const id = `workbench:${crypto.randomUUID()}`;
      const offOutput = bridge.onTerminalOutput((event) => { if (event.id === id) options.onData(event.data); });
      const offExit = bridge.onTerminalExit((event) => { if (event.id === id) options.onExit(event.code); });
      const unsubscribe = () => { offOutput(); offExit(); };
      try {
        const result = await bridge.terminal.spawn({ id, cwd: options.workspace, cols: options.cols, rows: options.rows });
        if (!result.ok) throw new Error(typeof result.error === "string" ? result.error : "Unable to start terminal");
      } catch (error) {
        unsubscribe();
        throw error;
      }
      return {
        async write(data) { if (!(await bridge.terminal.write(id, data)).ok) throw new Error("Terminal write failed"); },
        async resize(cols, rows) { if (!(await bridge.terminal.resize(id, cols, rows)).ok) throw new Error("Terminal resize failed"); },
        async close() { unsubscribe(); if (!(await bridge.terminal.kill(id)).ok) throw new Error("Terminal close failed"); },
      };
    },
  };
}
