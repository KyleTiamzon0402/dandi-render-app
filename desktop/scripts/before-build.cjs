// electron-builder beforeBuild hook: guarantee the NSIS dummy uninstaller
// exists and installer-custom.nsi points at it with a NATIVE path.
//
// CI run 49838994628: stage generated D:\a\...\desktop\build\
// dummy-uninstaller.bin, but the define carried forward slashes
// (D:/a/.../dummy-uninstaller.bin) and makensis File reported
// "no files found" (installSection.nsh installApplicationFiles).
// NSIS on Windows wants backslash paths. Regenerating here, immediately
// before packing, also covers any build/ cleaning between stage and
// electron-builder.
const fs = require('node:fs');
const path = require('node:path');

exports.default = async function beforeBuild() {
  const desktop = path.join(__dirname, '..');
  const dummyPath = path.join(desktop, 'build', 'dummy-uninstaller.bin');
  fs.mkdirSync(path.dirname(dummyPath), { recursive: true });
  fs.writeFileSync(dummyPath, 'DANDI-DUMMY-UNINSTALLER-PLACEHOLDER\n');
  const nsiPath = path.join(desktop, 'build', 'installer-custom.nsi');
  const nsi = fs.readFileSync(nsiPath, 'utf8');
  // Native separators: backslashes on Windows (makensis), forward on Linux.
  const fixed = nsi.replace(/!define UNINSTALLER_OUT_FILE ".*?"/,
    `!define UNINSTALLER_OUT_FILE "${dummyPath}"`);
  if (fixed === nsi && !nsi.includes(dummyPath)) {
    throw new Error('UNINSTALLER_OUT_FILE define not found in installer-custom.nsi');
  }
  fs.writeFileSync(nsiPath, fixed);
  console.log(`[beforeBuild] dummy uninstaller: ${dummyPath} (${fs.statSync(dummyPath).size} bytes)`);
  return true; // continue with default dependency handling
};
