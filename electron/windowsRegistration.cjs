'use strict';
/**
 * windowsRegistration.cjs: whether THIS launch should run the Windows registration self-heal
 * (ensureWindowsRegistration in main.cjs), which points the FATE.* ProgIds, the Markdown open
 * command and "Edit in FATE" at process.execPath under HKCU.
 *
 * Only an everyday launch of a real build does. Skipped for:
 *  - anything but Windows, and unpackaged runs (`electron .` would register node_modules'
 *    electron.exe);
 *  - the Microsoft Store package, whose manifest declares its associations;
 *  - an isolated profile: FATE_USER_DATA, or Chromium's --user-data-dir. That is how a test or
 *    side-by-side copy is run (CONTRIBUTING → Setup). Such a copy has its own empty settings,
 *    so the registration stamp never matches and it re-registered on every start: a packaged
 *    test build launched from a worktree took the installed copy's associations over, pointing
 *    them at the worktree's exe. The installed copy's own stamp still matched, so its next
 *    launch did not take them back.
 *
 * An isolated profile is the signal rather than the exe's location: FATE installs anywhere the
 * user picks (allowToChangeInstallationDirectory), and an everyday launch never sets either.
 *
 * Free of Electron imports; test/windowsRegistration.test.cjs covers it under plain node.
 */

/** True when argv carries Chromium's --user-data-dir switch, as `--user-data-dir=X` or `--user-data-dir X`. */
function hasUserDataDirSwitch(argv) {
  return (Array.isArray(argv) ? argv : []).some(
    (arg) => typeof arg === 'string' && /^--user-data-dir(=|$)/i.test(arg)
  );
}

/** True when this process runs on a profile of its own rather than the installed FATE's. */
function isIsolatedProfile({ env = {}, argv = [] } = {}) {
  return Boolean(env.FATE_USER_DATA) || hasUserDataDirSwitch(argv);
}

function shouldSelfRegister({ platform, isPackaged, isWindowsStore, env, argv } = {}) {
  if (platform !== 'win32' || !isPackaged || isWindowsStore) return false;
  return !isIsolatedProfile({ env, argv });
}

/**
 * The AppUserModelID the installer's Start-menu and desktop shortcuts carry: electron-builder
 * stamps them with build.appId (package.json; test/windowsRegistration.test.cjs checks the two
 * agree). Windows uses it to tie a running window to its shortcut.
 */
const APP_USER_MODEL_ID = 'com.vaguedustin.fate';

/**
 * The ID this launch should give its windows, or null to leave Electron's default.
 *
 * Up to 1.17.0 FATE never set one, so its windows ran as Electron's default,
 * "electron.app.<productName>", which matches no shortcut. Pinning a running FATE to Start made
 * Windows write a per-user shortcut of its own for that ID, with no icon of its own: a second
 * "FATE" in All apps that no installer ever updates, so the pin kept the icon Start first cached
 * for it (the pre-1.17 badge) after the new icon shipped.
 *
 * Same launches as the registration self-heal: not the Store package (Windows gives it the
 * package's ID), not unpackaged runs, not a test copy on its own profile (it should stay apart
 * from the installed FATE on the taskbar).
 */
function appUserModelIdFor(launch) {
  return shouldSelfRegister(launch) ? APP_USER_MODEL_ID : null;
}

/** Electron's default IDs for FATE, before and after the 1.11.0 rename. */
const ELECTRON_DEFAULT_IDS = [
  'electron.app.FATE - Formatted Article & Text Editor',
  'electron.app.FATE - Markdown Viewer',
].map((id) => id.toLowerCase());

/**
 * True for a shortcut Windows made when a running FATE was pinned under Electron's default ID
 * (see above), given what shell.readShortcutLink returned for it. Such a shortcut sits in the
 * user's own Start Menu\Programs beside the installer's, so FATE deletes it on launch.
 *
 * Narrow on purpose: it must carry one of FATE's old default IDs AND start a FATE.exe. A shortcut
 * the user made by hand has no ID, and the installer's carry APP_USER_MODEL_ID; neither matches.
 */
function isStalePinnedShortcut(link) {
  if (!link || typeof link.appUserModelId !== 'string' || typeof link.target !== 'string') return false;
  return ELECTRON_DEFAULT_IDS.includes(link.appUserModelId.toLowerCase()) && /(^|[\\/])FATE\.exe$/i.test(link.target);
}

module.exports = { shouldSelfRegister, isIsolatedProfile, APP_USER_MODEL_ID, appUserModelIdFor, isStalePinnedShortcut };
