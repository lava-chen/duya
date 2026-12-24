const { lstatSync, readFileSync } = require('node:fs');
const path = require('node:path');

const entries = [
  ['LICENSE', 'DUYA-LICENSE.txt'],
  ['packages/client/src/browser-host/assets/provider-logos/NOTICE.txt', 'PROVIDER-LOGOS-NOTICE.txt'],
];

function verifyDistributionNotices(resources, projectDir) {
  const repo = path.resolve(projectDir, '../..');
  for (const [source, member] of entries) {
    const target = path.join(resources, 'legal', member);
    const expected = readFileSync(path.join(repo, source));
    if (!expected.length || !lstatSync(target).isFile() || !readFileSync(target).equals(expected)) {
      throw new Error(`Incorrect or non-regular distribution notice: ${member}`);
    }
  }
}

if (require.main === module) {
  if (process.argv.length !== 4) throw new Error('Expected resources and desktop project paths');
  verifyDistributionNotices(process.argv[2], process.argv[3]);
}
module.exports = { verifyDistributionNotices };
