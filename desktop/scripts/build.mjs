// Build the desktop shell with @electron/packager.
// Usage: node scripts/build.mjs [win32|linux]
import { packager } from '@electron/packager';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const platform = process.argv[2] || 'win32';
const iconIco = path.join(root, 'assets', 'icon.ico');
const iconPng = path.join(root, 'assets', 'icon.png');
// Icons are tracked as base64 text so the repo snapshot stays text-only;
// materialise the binaries when missing (fresh clone / CI).
for (const p of [iconIco, iconPng]) {
  if (!fs.existsSync(p) && fs.existsSync(p + '.b64')) {
    fs.writeFileSync(p, Buffer.from(fs.readFileSync(p + '.b64', 'utf8'), 'base64'));
  }
}

const opts = {
  dir: root,
  name: 'Dandi Render App',
  executableName: 'Dandi Render App',
  platform,
  arch: 'x64',
  out: path.join(root, 'out'),
  overwrite: true,
  asar: true,
  prune: true,
  ignore: [/^\/out($|\/)/, /^\/tests($|\/)/, /^\/scripts($|\/)/, /^\/\.git($|\/)/],
  appVersion: '1.0.0',
  win32metadata: {
    CompanyName: 'Dandi',
    ProductName: 'Dandi Render App',
    FileDescription: 'Dandi Render App — dashboard and render engine shell',
  },
};
// Icon embedding on Windows from Linux needs Wine/rcedit; try with icon,
// fall back without and say so plainly.
if (platform === 'win32' && fs.existsSync(iconIco)) opts.icon = iconIco;
else if (fs.existsSync(iconPng)) opts.icon = iconPng;

try {
  const paths = await packager(opts);
  console.log('packaged:', paths.join(', '));
} catch (e) {
  console.error(`packager with icon failed: ${e.message}`);
  if (!opts.icon) throw e;
  console.error('retrying without embedded icon (window/tray icon still ships in assets)...');
  delete opts.icon;
  delete opts.win32metadata;
  const paths = await packager(opts);
  console.log('packaged (no embedded exe icon):', paths.join(', '));
}
