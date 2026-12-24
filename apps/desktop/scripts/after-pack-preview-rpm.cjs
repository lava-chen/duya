const { lstatSync } = require('node:fs');
const { join } = require('node:path');
const verifyPackaged = require('./after-pack.cjs');

module.exports = async function afterPackPreviewRpm(context) {
  const { appOutDir, electronPlatformName, packager, targets } = context;
  if (electronPlatformName !== 'linux' || targets.length !== 1 || targets[0].name !== 'rpm' ||
      packager.executableName !== 'duya-preview' || packager.appInfo.sanitizedProductName !== 'DUYA-Preview' ||
      packager.config.extraMetadata?.duyaPackagedProfile !== 'linux-rpm-preview-v1') {
    throw new Error('Preview RPM config requires its isolated Linux RPM packaging identity.');
  }
  const sandbox = lstatSync(join(appOutDir, 'chrome-sandbox'));
  if (!sandbox.isFile() || (sandbox.mode & 0o111) === 0) {
    throw new Error('Preview RPM packaging must preserve the real chrome-sandbox executable.');
  }
  await verifyPackaged(context);
};
