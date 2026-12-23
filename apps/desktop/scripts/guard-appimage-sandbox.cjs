'use strict';

// The pinned electron-builder AppImage AppRun can disable the Electron sandbox
// after a failed user-namespace probe, even if the desktop entry has no extra
// arguments. There is no supported AppRun override in this builder. Reject the
// target before staging so build and publication cannot treat it as verified.
module.exports = function artifactBuildStarted({ targetPresentableName, file } = {}) {
  const appImageTarget = typeof targetPresentableName === 'string'
    && targetPresentableName.trim().toLowerCase() === 'appimage';
  const appImageFile = typeof file === 'string' && /\.appimage$/i.test(file);
  if (appImageTarget || appImageFile) {
    throw new Error(
      'AppImage packaging blocked: the current launcher does not preserve Electron sandboxing. ' +
      'Select explicit deb/rpm targets or adopt and verify a fail-closed AppImage launcher before re-enabling this target.'
    );
  }
};
