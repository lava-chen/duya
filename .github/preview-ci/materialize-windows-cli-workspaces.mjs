import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const parseJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const ordinary = (file, dir) => {
  const info = fs.lstatSync(file);
  assert(!info.isSymbolicLink() && (dir ? info.isDirectory() : info.isFile()), 'Not an ordinary package path: ' + file);
  return file;
};
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const safeComponents = rel => {
  assert(typeof rel === 'string' && /^[A-Za-z0-9@._/-]+$/.test(rel), 'Unsafe lock path');
  const segments = rel.split('/');
  assert(segments.every(s => s && s !== '.' && !s.endsWith('.')), 'Unsafe lock path component');
  return segments;
};
function locate(root, rel, dir) {
  const parts = safeComponents(rel);
  let next = root;
  for (const [i, part] of parts.entries()) next = ordinary(path.join(next, part), i < parts.length - 1 || dir);
  return next;
}
function tree(root, inspectLink) {
  for (const child of fs.readdirSync(root)) {
    const abs = path.join(root, child);
    const info = fs.lstatSync(abs);
    if (info.isSymbolicLink()) inspectLink(abs);
    else if (info.isDirectory()) tree(abs, inspectLink);
    else assert(info.isFile(), 'Non-file in CLI archive payload: ' + abs);
  }
}
function looksLikeWorkspaceLink(link, target, app, relative) {
  const raw = fs.readlinkSync(link);
  // Windows junctions may expose an extended drive path. UNC/device paths do
  // not match either of the expected private local destinations below.
  const normal = process.platform === 'win32' && raw.startsWith('\\\\?\\') ? raw.slice(4) : raw;
  const lexical = path.resolve(path.dirname(link), normal);
  if (samePath(lexical, target)) return true;
  const scratch = path.dirname(path.dirname(app));
  const before = path.relative(scratch, lexical).split(path.sep);
  return /^\.duya-cli-[A-Za-z0-9]{6}$/.test(before[0] ?? '') &&
    samePath(lexical, path.join(scratch, before[0], 'app', ...safeComponents(relative))) &&
    !fs.existsSync(path.join(scratch, before[0]));
}

/**
 * Convert only npm's known workspace links in the staged CLI to ordinary
 * directories. npm originally creates absolute Windows junctions inside the
 * pre-rename .duya-cli-* directory. We do not follow a junction or copy from
 * the original checkout; the same locked workspace already exists in app/.
 */
export function materializeWindowsCliWorkspaces(cli, expectedLockHash) {
  assert.match(expectedLockHash, /^[a-f0-9]{64}$/);
  const root = ordinary(path.resolve(cli), true);
  assert.equal(path.basename(root), 'duya-cli');
  const app = locate(root, 'app', true);
  const lockBytes = fs.readFileSync(locate(app, 'package-lock.json', false));
  assert.equal(digest(lockBytes), expectedLockHash, 'Staged npm lock differs from pinned source');
  const lock = JSON.parse(lockBytes);
  assert.equal(lock.lockfileVersion, 3);
  const locked = new Map();
  for (const [alias, entry] of Object.entries(lock.packages)) {
    if (entry.link !== true) continue;
    assert(/^node_modules\/(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(alias), 'Unrecognized workspace alias: ' + alias);
    const location = safeComponents(entry.resolved);
    assert(!location.some(component => component === 'node_modules'), 'Workspace points into node_modules');
    assert(lock.packages[entry.resolved] && !lock.packages[entry.resolved].link, 'No concrete workspace lock entry: ' + alias);
    locked.set(alias, { location: entry.resolved, name: alias.slice('node_modules/'.length) });
  }
  const plans = [];
  const visitedLinks = new Set();
  tree(root, link => {
    const rel = path.relative(app, link).split(path.sep).join('/');
    const workspace = locked.get(rel);
    assert(workspace, 'Unexpected link or junction in CLI archive payload: ' + link);
    assert(!visitedLinks.has(rel), 'Duplicate workspace link: ' + link);
    visitedLinks.add(rel);
    const target = locate(app, workspace.location, true);
    assert(looksLikeWorkspaceLink(link, target, app, workspace.location), 'Unexpected workspace junction target: ' + link);
    const manifestPath = locate(target, 'package.json', false);
    const manifest = parseJson(manifestPath);
    const lockRecord = lock.packages[workspace.location];
    assert.equal(manifest.name, workspace.name, 'Wrong staged workspace name');
    assert.equal(manifest.version, lockRecord.version, 'Wrong staged workspace version');
    plans.push({ link, target, manifestBytes: fs.readFileSync(manifestPath) });
  });

  const closure = new Set();
  const validateClosure = name => {
    if (closure.has(name)) return;
    const alias = 'node_modules/' + name;
    const workspace = locked.get(alias);
    assert(workspace, 'CLI missing locked workspace definition: ' + name);
    closure.add(name);
    const pkg = parseJson(locate(app, workspace.location + '/package.json', false));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, lock.packages[workspace.location].version);
    assert(visitedLinks.has(alias) || parseJson(locate(app, alias + '/package.json', false)).name === name,
      'CLI missing installed workspace: ' + name);
    for (const type of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const dependency of Object.keys(pkg[type] ?? {}))
        if (locked.has('node_modules/' + dependency)) validateClosure(dependency);
    }
  };
  validateClosure('@duya/cli');

  // Source directories were checked after enumeration of the complete payload.
  // No source or destination is a link now followed by the copy.
  for (const { link, target, manifestBytes } of plans) {
    fs.unlinkSync(link);
    fs.cpSync(target, link, { recursive: true, force: false, errorOnExist: true, dereference: false });
    assert(fs.readFileSync(locate(link, 'package.json', false)).equals(manifestBytes), 'Copied workspace manifest differs');
  }
  tree(root, link => assert.fail('Unexpected remaining link or junction: ' + link));
  return { materialized: plans.length, requiredWorkspaces: closure.size };
}
