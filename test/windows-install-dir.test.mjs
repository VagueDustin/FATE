// Discord detects games by comparing the end of every running program's path with its public list
// of detectable executables (GET https://discord.com/api/v9/applications/detectable). One entry is
// FATE, the 2005 action RPG (application 1124353106361204807), listed as `fate/fate.exe` on win32.
// 1.11.0 through 1.16.x installed to C:\Program Files\VagueDustin Enterprises\FATE\FATE.exe, so
// Discord showed everyone running the editor as "Playing FATE". These checks pin the move out of
// that folder. Everything is read as text: NSIS can't run here, and tests stay offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nsh = readFileSync(join(root, 'build', 'installer.nsh'), 'utf8');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const EXE = `${pkg.build.executableName}.exe`;

// Every win32 entry in Discord's list whose executable is fate.exe, as of 2026-11-27. Discord
// matches on the folder AND the file name, so these are the folder names to stay away from.
const DISCORD_FATE_EXE_ENTRIES = [
  'fate/fate.exe',
  'fate the cursed king/fate.exe',
  'fate undiscovered realms/fate.exe',
  'fate the traitor soul/fate.exe'
];

/** The Discord entries a FATE.exe installed in `dir` would match (lower-cased, forward slashes). */
const discordMatches = (dir) => {
  const exePath = `${dir}\\${EXE}`.replace(/\\/g, '/').toLowerCase();
  return DISCORD_FATE_EXE_ENTRIES.filter((entry) => exePath.endsWith(`/${entry}`));
};

const define = (name) => {
  const m = nsh.match(new RegExp(`^!define ${name} "([^"]+)"`, 'm'));
  assert.ok(m, `build/installer.nsh no longer defines ${name}`);
  return m[1];
};
const macro = (name) => {
  const m = nsh.match(new RegExp(`!macro ${name}\\b([\\s\\S]*?)!macroend`));
  assert.ok(m, `build/installer.nsh has no ${name} macro`);
  return m[1];
};

const INSTALL_DIR = define('FATE_INSTALL_DIR');
const DISCORD_DIR = define('FATE_DISCORD_DIR');

test('the default install folder is not one Discord detects as a game', () => {
  assert.equal(EXE, 'FATE.exe');
  assert.match(INSTALL_DIR, /^\$PROGRAMFILES64\\VagueDustin Enterprises\\[^\\]+$/);
  assert.deepEqual(discordMatches(INSTALL_DIR), []);
});

test('the installer will not append its own \\FATE folder to the default', () => {
  // electron-builder's instFilesPre (assistedInstaller.nsh) appends "\${APP_FILENAME}" to any
  // folder that doesn't contain it, ignoring case. APP_FILENAME is the productFilename, which is
  // executableName ("FATE") here. A default without "FATE" in it would install to <default>\FATE
  // and be detected again.
  assert.ok(INSTALL_DIR.toLowerCase().includes(pkg.build.executableName.toLowerCase()), INSTALL_DIR);
});

test('the folder being moved away from is the 1.11.0 to 1.16.x default, which Discord matches', () => {
  assert.equal(DISCORD_DIR, '$PROGRAMFILES64\\VagueDustin Enterprises\\FATE');
  assert.deepEqual(discordMatches(DISCORD_DIR), ['fate/fate.exe']);
});

test('first installs and pre-rename migrations are seeded with the new folder', () => {
  const preInit = macro('preInit');
  const seeds = [...preInit.matchAll(/WriteRegExpandStr (HKLM|HKCU) "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation "([^"]+)"/g)];
  assert.deepEqual(seeds.map((m) => m[1]).sort(), ['HKCU', 'HKLM']);
  for (const m of seeds) assert.equal(m[2], '${FATE_INSTALL_DIR}');
  // Nothing anywhere writes the old folder back as a remembered location.
  assert.doesNotMatch(nsh, /InstallLocation "\$PROGRAMFILES64\\VagueDustin Enterprises\\FATE"/);
});

test('an install in the old default folder moves to the new one when it is upgraded', () => {
  const customInit = macro('customInit');
  assert.match(customInit, /\$\{(?:If|AndIf)\} \$INSTDIR == "\$\{FATE_DISCORD_DIR\}"/);
  assert.match(customInit, /StrCpy \$INSTDIR "\$\{FATE_INSTALL_DIR\}"/);
});

test('the move happens after electron-builder reads InstallLocation, not by rewriting it', () => {
  // electron-builder's uninstallOldVersion runs the previous uninstaller against the folder named
  // by InstallLocation. Rewriting that value in preInit would point the old uninstaller at the
  // new, empty folder and leave the old FATE.exe behind. customInit runs after initMultiUser has
  // copied InstallLocation into $INSTDIR, so changing $INSTDIR there moves only the destination.
  assert.doesNotMatch(macro('preInit'), /FATE_DISCORD_DIR/);
});

test('an explicit /D= install folder is never overridden', () => {
  const customInit = macro('customInit');
  assert.match(customInit, /!insertmacro GetDParameter (\$R\d)[\s\S]*\$\{If\} \1 == ""/);
});
