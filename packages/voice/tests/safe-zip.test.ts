import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractZipWithoutSymlinks as extractVoiceZip } from '../src/safe-zip';

const normalZip = 'UEsDBBQAAAAAAFy3fF3O4YnpDAAAAAwAAAAOAAAAc2tpbGwvU0tJTEwubWRzYWZlIGNvbnRlbnRQSwECFAMUAAAAAABct3xdzuGJ6QwAAAAMAAAADgAAAAAAAAAAAAAAgAEAAAAAc2tpbGwvU0tJTEwubWRQSwUGAAAAAAEAAQA8AAAAOAAAAAAA';
const maliciousZip = 'UEsDBBQAAAAAAAAAIQAGUP3wCgAAAAoAAAAEAAAAbGluay4uL291dHNpZGVQSwMEFAAAAAAAXLd8XXVgFbYGAAAABgAAAAoAAABsaW5rL3B3bmVkZGFuZ2VyUEsBAhQDFAAAAAAAAAAhAAZQ/fAKAAAACgAAAAQAAAAAAAAAAAAAAP+hAAAAAGxpbmtQSwECFAMUAAAAAABct3xddWAVtgYAAAAGAAAACgAAAAAAAAAAAAAAgAEsAAAAbGluay9wd25lZFBLBQYAAAAAAgACAGoAAABaAAAAAAA=';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

for (const [name, extract] of [['voice', extractVoiceZip]] as const) {
  describe(`${name} ZIP extraction`, () => {
    function fixture(zip: string) {
      const root = mkdtempSync(join(tmpdir(), 'duya-safe-zip-'));
      roots.push(root);
      const archive = join(root, 'archive.zip');
      const destination = join(root, 'extracted');
      writeFileSync(archive, Buffer.from(zip, 'base64'));
      mkdirSync(destination);
      return { root, archive, destination };
    }

    it('extracts a normal archive', async () => {
      const { archive, destination } = fixture(normalZip);
      await extract(archive, destination);
      expect(readFileSync(join(destination, 'skill', 'SKILL.md'), 'utf8')).toBe('safe content');
    });

    it('rejects a symlink before it can write outside the directory', async () => {
      const { root, archive, destination } = fixture(maliciousZip);
      mkdirSync(join(root, 'outside'));
      await expect(extract(archive, destination)).rejects.toThrow('symbolic links');
      expect(existsSync(join(root, 'outside', 'pwned'))).toBe(false);
      expect(existsSync(join(destination, 'link'))).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('rejects a destination containing a pre-existing symlink', async () => {
      const { root, archive, destination } = fixture(normalZip);
      symlinkSync(root, join(destination, 'skill'));
      await expect(extract(archive, destination)).rejects.toThrow('must be empty');
      expect(existsSync(join(root, 'SKILL.md'))).toBe(false);
    });
  });
}
