import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { extractTarGz } from '../src/runtime-manager';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tarEntry(name: string, type: '0' | '2' | '5', content = '', link = ''): Buffer {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write(data.length.toString(8).padStart(11, '0'), 124, 11, 'ascii');
  header.write(type, 156, 1, 'ascii');
  header.write(link, 157, 100, 'utf8');
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

function fixture(entries: Buffer[]) {
  const root = mkdtempSync(join(tmpdir(), 'duya-safe-tar-'));
  roots.push(root);
  const archive = join(root, 'runtime.tar.gz');
  const destination = join(root, 'extracted');
  mkdirSync(destination);
  writeFileSync(archive, gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
  return { root, archive, destination };
}

describe('voice runtime TAR extraction', () => {
  it('extracts a normal file', async () => {
    const { archive, destination } = fixture([tarEntry('bin/whisper-cli', '0', 'binary')]);
    await extractTarGz(archive, destination);
    expect(readFileSync(join(destination, 'bin', 'whisper-cli'), 'utf8')).toBe('binary');
  });

  it.skipIf(process.platform === 'win32')('preserves a relative library link within its directory', async () => {
    const { archive, destination } = fixture([
      tarEntry('lib/libfoo.so.1', '0', 'library'),
      tarEntry('lib/libfoo.so', '2', '', 'libfoo.so.1'),
    ]);
    await extractTarGz(archive, destination);
    expect(lstatSync(join(destination, 'lib', 'libfoo.so')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(destination, 'lib', 'libfoo.so'), 'utf8')).toBe('library');
  });

  it.each(['../pwned', '/tmp/duya-absolute-pwned'])('rejects unsafe archive path %s', async (name) => {
    const { root, archive, destination } = fixture([tarEntry(name, '0', 'danger')]);
    await expect(extractTarGz(archive, destination)).rejects.toThrow(/TAR entry/);
    expect(existsSync(join(root, 'pwned'))).toBe(false);
  });

  it.each(['../../outside', '/tmp/duya-outside', 'nested/../outside'])('rejects unsafe link target %s', async (link) => {
    const { archive, destination } = fixture([tarEntry('link', '2', '', link)]);
    await expect(extractTarGz(archive, destination)).rejects.toThrow(/TAR symbolic link/);
    expect(existsSync(join(destination, 'link'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('rejects writes through an earlier symlink', async () => {
    const { root, archive, destination } = fixture([
      tarEntry('directory', '5'),
      tarEntry('link', '2', '', 'directory'),
      tarEntry('link/pwned', '0', 'danger'),
    ]);
    await expect(extractTarGz(archive, destination)).rejects.toThrow('traverses a symbolic link');
    expect(existsSync(join(destination, 'directory', 'pwned'))).toBe(false);
    expect(existsSync(join(root, 'pwned'))).toBe(false);
  });
});
