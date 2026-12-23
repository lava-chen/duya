'use strict';

const { strict: assert } = require('node:assert');
const { test } = require('node:test');
const guard = require('./guard-appimage-sandbox.cjs');

const refusal = /AppImage packaging blocked: the current launcher does not preserve Electron sandboxing/;

test('refuses the known stock target before artifact creation even with a changed filename', () => {
  assert.throws(() => guard({ targetPresentableName: 'AppImage', file: '/release/renamed.bin' }), refusal);
  assert.throws(() => guard({ targetPresentableName: 'appImage' }), refusal);
});

test('refuses an AppImage artifact path even when a target name is renamed or missing', () => {
  assert.throws(() => guard({ targetPresentableName: 'unknown', file: '/release/DUYA-x86_64.AppImage' }), refusal);
  assert.throws(() => guard({ file: '/release/DUYA-arm64.APPIMAGE' }), refusal);
});

test('does not block explicitly selected deb, rpm, dmg, zip, or nsis artifacts', () => {
  for (const [targetPresentableName, file] of [
    ['deb', '/release/DUYA-amd64.deb'], ['rpm', '/release/DUYA-x86_64.rpm'],
    ['dmg', '/release/DUYA-arm64.dmg'], ['zip', '/release/DUYA-arm64.zip'],
    ['nsis', '/release/DUYA.Setup.x64.exe'],
  ]) {
    assert.doesNotThrow(() => guard({ targetPresentableName, file }));
  }
});
