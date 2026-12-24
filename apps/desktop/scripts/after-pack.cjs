const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { Arch } = require('electron-builder');

// Reject an incomplete target before electron-builder signs or publishes it.
// Do not infer the output directory from the build machine's architecture.
module.exports = async function afterPack({ appOutDir, arch, electronPlatformName, packager }) {
  const resources = electronPlatformName === 'darwin'
    ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  execFileSync(process.execPath, [
    path.join(__dirname, 'verify-distribution-notices.cjs'), resources, packager.projectDir,
  ], { stdio: 'inherit' });
  execFileSync(process.execPath, [
    path.join(__dirname, 'verify-packaged-kernel.mjs'), resources, packager.projectDir, electronPlatformName, Arch[arch],
  ], { stdio: 'inherit' });
  execFileSync(process.execPath, [
    path.join(__dirname, 'verify-packaged-parity.mjs'),
    '--project-root', packager.projectDir,
    '--resources', path.resolve(resources),
    '--platform', electronPlatformName,
    '--arch', Arch[arch],
  ], { stdio: 'inherit' });
  execFileSync(process.execPath, [
    path.join(__dirname, 'verify-bundled-coding.mjs'), resources, packager.projectDir,
  ], { stdio: 'inherit' });
  if (electronPlatformName === 'win32') {
    execFileSync(process.execPath, [
      path.join(__dirname, 'windows-provider-runtime.mjs'), 'verify',
      packager.projectDir, resources, Arch[arch],
    ], { stdio: 'inherit' });
  }
  if (electronPlatformName === 'darwin' || electronPlatformName === 'linux') {
    execFileSync(process.execPath, [
      path.join(__dirname, 'verify-packaged-posix-worker.mjs'), resources, packager.projectDir,
    ], { stdio: 'inherit' });
  }
};
