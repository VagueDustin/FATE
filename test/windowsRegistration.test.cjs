'use strict';
// The decision only: nothing here touches the registry.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldSelfRegister,
  isIsolatedProfile,
  APP_USER_MODEL_ID,
  appUserModelIdFor,
  isStalePinnedShortcut,
} = require('../electron/windowsRegistration.cjs');
const pkg = require('../package.json');

const EXE = 'C:\\Program Files\\FATE - Formatted Article & Text Editor\\FATE.exe';
const installed = { platform: 'win32', isPackaged: true, isWindowsStore: false, env: {}, argv: [EXE] };

test('an everyday launch of the installed build registers', () => {
  assert.equal(shouldSelfRegister(installed), true);
  // Opened from Explorer with a file, or with Chromium flags of its own.
  assert.equal(shouldSelfRegister({ ...installed, argv: [EXE, 'C:\\notes\\a.md', '--original-process-start-time=1'] }), true);
  // A per-user install somewhere else (the installer lets the user pick the folder).
  assert.equal(shouldSelfRegister({ ...installed, argv: ['D:\\Apps\\FATE\\FATE.exe'] }), true);
});

test('Linux, unpackaged runs and the Store package never register', () => {
  assert.equal(shouldSelfRegister({ ...installed, platform: 'linux' }), false);
  assert.equal(shouldSelfRegister({ ...installed, isPackaged: false }), false);
  assert.equal(shouldSelfRegister({ ...installed, isWindowsStore: true }), false);
});

test('a launch on its own profile (FATE_USER_DATA) does not register', () => {
  assert.equal(shouldSelfRegister({ ...installed, env: { FATE_USER_DATA: 'C:\\scratch\\profile' } }), false);
  // Set but empty is not an override: main.cjs ignores it too and uses the real profile.
  assert.equal(shouldSelfRegister({ ...installed, env: { FATE_USER_DATA: '' } }), true);
});

test('a launch with --user-data-dir does not register, in either spelling', () => {
  assert.equal(shouldSelfRegister({ ...installed, argv: [EXE, '--user-data-dir=C:\\scratch\\profile'] }), false);
  assert.equal(shouldSelfRegister({ ...installed, argv: [EXE, '--user-data-dir', 'C:\\scratch\\profile', 'a.md'] }), false);
  // Only the switch itself counts: not a file that happens to be named like it, nor a lookalike.
  assert.equal(shouldSelfRegister({ ...installed, argv: [EXE, 'C:\\notes\\--user-data-dir.md'] }), true);
  assert.equal(shouldSelfRegister({ ...installed, argv: [EXE, '--user-data-directory=x'] }), true);
});

test('isIsolatedProfile tolerates missing input', () => {
  assert.equal(isIsolatedProfile(), false);
  assert.equal(isIsolatedProfile({ env: {}, argv: null }), false);
  assert.equal(shouldSelfRegister(), false);
});

test('the installed build runs under the installer shortcut\'s ID; others keep Electron\'s default', () => {
  // electron-builder stamps the shortcuts with build.appId; the two must agree.
  assert.equal(APP_USER_MODEL_ID, pkg.build.appId);
  assert.equal(appUserModelIdFor(installed), pkg.build.appId);
  assert.equal(appUserModelIdFor({ ...installed, isWindowsStore: true }), null);
  assert.equal(appUserModelIdFor({ ...installed, isPackaged: false }), null);
  assert.equal(appUserModelIdFor({ ...installed, platform: 'linux' }), null);
  assert.equal(appUserModelIdFor({ ...installed, env: { FATE_USER_DATA: 'C:\\scratch\\profile' } }), null);
});

test('only the shortcut Windows made for a pinned FATE window counts as stale', () => {
  const target = 'C:\\Program Files\\VagueDustin Enterprises\\FATE Editor\\FATE.exe';
  // What this machine had: Windows-made, Electron's default ID, the installed FATE.exe.
  assert.equal(isStalePinnedShortcut({ target, appUserModelId: 'electron.app.FATE - Formatted Article & Text Editor' }), true);
  assert.equal(isStalePinnedShortcut({ target: target.toLowerCase(), appUserModelId: 'Electron.App.FATE - Markdown Viewer' }), true);
  // The installer's own shortcut, one the user made by hand, other Electron apps, odd input.
  assert.equal(isStalePinnedShortcut({ target, appUserModelId: 'com.vaguedustin.fate' }), false);
  assert.equal(isStalePinnedShortcut({ target, appUserModelId: '' }), false);
  assert.equal(isStalePinnedShortcut({ target }), false);
  assert.equal(isStalePinnedShortcut({ target: 'C:\\Apps\\Fatenames\\Fatenames.exe', appUserModelId: 'electron.app.FATE - Formatted Article & Text Editor' }), false);
  assert.equal(isStalePinnedShortcut({ target: 'C:\\x\\NotFATE.exe', appUserModelId: 'electron.app.FATE - Formatted Article & Text Editor' }), false);
  assert.equal(isStalePinnedShortcut({ target, appUserModelId: 'electron.app.Fatenames' }), false);
  assert.equal(isStalePinnedShortcut(null), false);
});

test('the shortcuts are named short enough for a Start menu tile', () => {
  assert.equal(pkg.build.nsis.shortcutName, 'FATE Text Editor');
});
