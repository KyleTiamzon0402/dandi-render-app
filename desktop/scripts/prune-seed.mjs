// Prune Remotion seed cache: type-only / doc / test payload the bundler
// never loads at render time. Deliberately NOT pruned: typescript +
// @typescript (kept whole, incl. lib *.d.ts), @babel, @rspack,
// @remotion/studio, and any examples/ dir (three/examples/jsm is a
// runtime import path). LICENSE*/NOTICE* markdown kept for provenance.
// Node, not python3: Windows Git Bash runners have no python3 (CI exit 127).
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

const root = process.argv[2];
if (!root) { console.error('usage: prune-seed.mjs <remotion-seed-dir>'); process.exit(1); }

const removed = {};
const size = (p) => statSync(p).isFile()
  ? statSync(p).size
  : walk(p).filter((f) => statSync(f).isFile()).reduce((a, f) => a + statSync(f).size, 0);
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) walk(p, out);
  }
  return out;
}
const drop = (p, cat) => {
  removed[cat] = (removed[cat] || 0) + size(p);
  rmSync(p, { recursive: true, force: true });
};
const protectedPath = (nm, p) =>
  ['typescript', '@typescript'].includes(relative(nm, p).split(sep)[0]);
const byDepth = (a, b) => a.split(sep).length - b.split(sep).length;

const seedDirs = readdirSync(root, { withFileTypes: true })
  .filter((e) => e.isDirectory()).map((e) => join(root, e.name)).sort();
for (const seed of seedDirs) {
  const nm = join(seed, 'node_modules');
  if (!existsSync(nm)) continue;
  const dirsNamed = (name) => walk(nm)
    .filter((p) => basename(p) === name && statSync(p).isDirectory()).sort(byDepth);
  for (const p of dirsNamed('@types'))
    if (existsSync(p) && !protectedPath(nm, p)) drop(p, '@types dirs');
  for (const name of ['test', 'tests', '__tests__', 'fixtures', '__fixtures__'])
    for (const p of dirsNamed(name))
      if (existsSync(p) && !protectedPath(nm, p)) drop(p, 'test/tests/fixtures dirs');
  for (const p of walk(nm)) {
    if (!existsSync(p) || !statSync(p).isFile() || protectedPath(nm, p)) continue;
    const name = basename(p);
    if (name.endsWith('.map')) drop(p, '*.map');
    else if (/\.d\.(ts|cts|mts)$/.test(name)) drop(p, '*.d.ts/cts/mts');
    else if (name.endsWith('.md') && !/^(LICENSE|LICENCE|NOTICE|COPYRIGHT)/i.test(name))
      drop(p, '*.md (excl. licence files)');
  }
}
let total = 0;
for (const [cat, n] of Object.entries(removed)) {
  total += n;
  console.log(`seed prune ${cat}: ${(n / 1048576).toFixed(1)}MiB (${n} B)`);
}
console.log(`seed prune total: ${(total / 1048576).toFixed(1)}MiB (${total} B)`);

// Native binaries the renderer cannot start without
const all = walk(root);
const checks = [
  ['@remotion/compositor-win32*/**/*.exe',
   (p) => /node_modules[\\/]@remotion[\\/]compositor-win32[^\\/]*[\\/].*\.exe$/.test(p)],
  ['@rspack/binding-win32*/*.node',
   (p) => /node_modules[\\/]@rspack[\\/]binding-win32[^\\/]*[\\/][^\\/]*\.node$/.test(p)],
  ['@esbuild/win32-x64/esbuild.exe',
   (p) => /node_modules[\\/]@esbuild[\\/]win32-x64[\\/]esbuild\.exe$/.test(p)],
];
for (const [pat, test] of checks) {
  const hits = all.filter(test);
  if (!hits.length) { console.error(`missing after prune: ${pat}`); process.exit(1); }
  console.log(`seed binary ok: ${pat} -> ${basename(hits[0])}`);
}
