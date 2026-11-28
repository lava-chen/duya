import { readdir } from 'node:fs/promises';
import extractZip from 'extract-zip';

/** Extract into a private, empty directory without accepting archive symlinks. */
export async function extractZipWithoutSymlinks(archivePath: string, directory: string): Promise<void> {
  if ((await readdir(directory)).length !== 0) {
    throw new Error('ZIP extraction directory must be empty');
  }
  await extractZip(archivePath, {
    dir: directory,
    onEntry(entry) {
      const fileType = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (fileType === 0o120000) {
        throw new Error('ZIP archives containing symbolic links are not supported');
      }
    },
  });
}
