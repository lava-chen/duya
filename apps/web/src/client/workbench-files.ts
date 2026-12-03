import type { UiFileEntry, UiFilesPort } from '@duya/ui/extensions';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createWebWorkbenchFiles(fetchImpl: typeof fetch = fetch): UiFilesPort {
  async function request(endpoint: string, workspace: string, path: string): Promise<unknown> {
    const params = new URLSearchParams({ workspace, path });
    const response = await fetchImpl(`${endpoint}?${params}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Workspace files unavailable');
    return response.json() as Promise<unknown>;
  }
  return {
    async list(workspace, path) {
      const value = await request('/api/workbench/files', workspace, path);
      if (!record(value) || !Array.isArray(value.entries)) throw new Error('Invalid file listing');
      return value.entries.map((entry: unknown): UiFileEntry => {
        if (!record(entry) || typeof entry.name !== 'string' || typeof entry.path !== 'string' || (entry.kind !== 'directory' && entry.kind !== 'file')) throw new Error('Invalid file entry');
        return { name: entry.name, path: entry.path, kind: entry.kind };
      });
    },
    async read(workspace, path) {
      const value = await request('/api/workbench/file', workspace, path);
      if (!record(value) || typeof value.content !== 'string') throw new Error('Invalid file content');
      return value.content;
    },
  };
}
