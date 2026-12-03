import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import * as os from 'node:os';
import * as path from 'node:path';
import { createWorkbenchKernelBridge } from './workbench-kernel';

export function registerWorkbenchKernelHandlers(allowSender: (event: IpcMainInvokeEvent) => boolean = () => true): void {
  const dataRoot = process.env.DUYA_DATA_ROOT?.trim() || path.join(os.homedir(), '.duya');
  const socket = process.env.DUYA_KERNEL_SOCKET?.trim() || path.join(dataRoot, 'kernel.sock');
  const bridge = createWorkbenchKernelBridge(socket);
  const handle = (channel: string, run: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!allowSender(event)) throw new Error('Workbench bridge is limited to the main window');
      return run(event, ...args);
    });
  };
  handle('workbench-kernel:connect', (event) => bridge.connect(event.sender));
  handle('workbench-kernel:call', (event, id: unknown, op: unknown, payload: unknown) => bridge.call(event.sender, id, op, payload));
  handle('workbench-kernel:watch', (event, id: unknown, key: unknown, input: unknown) => bridge.watch(event.sender, id, key, input));
  handle('workbench-kernel:unwatch', (event, id: unknown, key: unknown) => bridge.unwatch(event.sender, id, key));
  handle('workbench-kernel:close', (event, id: unknown) => bridge.close(event.sender, id));
}
