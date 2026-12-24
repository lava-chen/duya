const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { verifyDistributionNotices } = require('./verify-distribution-notices.cjs');

const project = path.resolve(__dirname, '..');
const root = path.resolve(project, '../..');

function staging(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duya-legal-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const legal = path.join(tmp, 'legal');
  fs.mkdirSync(legal);
  fs.copyFileSync(path.join(root, 'LICENSE'), path.join(legal, 'DUYA-LICENSE.txt'));
  fs.copyFileSync(path.join(root, 'packages/client/src/browser-host/assets/provider-logos/NOTICE.txt'),
    path.join(legal, 'PROVIDER-LOGOS-NOTICE.txt'));
  return tmp;
}
test('exact project license and scoped logo attribution pass', t => {
  assert.doesNotThrow(() => verifyDistributionNotices(staging(t), project));
});
for (const member of ['DUYA-LICENSE.txt', 'PROVIDER-LOGOS-NOTICE.txt']) {
  test(`missing ${member} is rejected`, t => {
    const tmp = staging(t);
    fs.unlinkSync(path.join(tmp, 'legal', member));
    assert.throws(() => verifyDistributionNotices(tmp, project), { code: 'ENOENT' });
  });
  test(`same-size changed ${member} is rejected`, t => {
    const tmp = staging(t);
    const file = path.join(tmp, 'legal', member);
    const data = fs.readFileSync(file);
    data[0] ^= 1;
    fs.writeFileSync(file, data);
    assert.throws(() => verifyDistributionNotices(tmp, project), /Incorrect/);
  });
}
test('symlink cannot substitute for distributed license bytes', t => {
  const tmp = staging(t);
  const file = path.join(tmp, 'legal', 'DUYA-LICENSE.txt');
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(root, 'LICENSE'), file);
  assert.throws(() => verifyDistributionNotices(tmp, project), /non-regular/);
});
