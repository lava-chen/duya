import { connectClient } from '@duya/client-sdk';
import type { WorkbenchFilesAccess } from './workbench-files.js';

/** Consult the live kernel on every request so removed mounts cannot be reused. */
export function createKernelWorkspaceAccess(socketPath: string): WorkbenchFilesAccess {
  return {
    async roots() {
      const client = await connectClient(socketPath);
      try {
        const { actors } = await client.actors.list({ limit: 1000 });
        return actors.flatMap((actor) => {
          const envRoots = actor.environment?.workspace.roots.map((entry) => entry.path) ?? [];
          if (envRoots.length > 0) return envRoots;
          const mount = actor.mounts.find((entry) => entry.virtual_path === '/workspace') ?? actor.mounts[0];
          return mount ? [mount.host_path] : [];
        });
      } finally { client.close(); }
    },
  };
}
