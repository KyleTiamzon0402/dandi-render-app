// Stage build-resources/ for the standalone installer: everything the app
// needs, bundled. Vendor zips live in ../../standalone/vendor (downloaded
// once; see standalone/README.md for URLs + checksums).
//
// Pure Node stdlib, no shell tools: GitHub's Windows runner Git Bash has
// no unzip/du/python3 (CI exit 127, runs #2-#4). Node is guaranteed —
// setup-node runs before this in the release workflow, and the app
// itself is Node. Zip reading is a minimal central-directory reader
// (store + deflate, zip64 sizes) over node:zlib.
import { createHash } from 'node:crypto';
import {
  cpSync, createReadStream, createWriteStream, existsSync, mkdirSync,
  openSync, readFileSync, readdirSync, readSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';
import { execFileSync } from 'node:child_process';

const HERE = join(dirname(fileURLToPath(import.meta.url)), '..');
const RW = join(HERE, '..');
const VENDOR = join(RW, 'standalone', 'vendor');
const OUT = join(HERE, 'build-resources');

// ---------- minimal zip reader (store + deflate, zip64) ----------
function zipEntries(zipPath) {
  const fd = openSync(zipPath, 'r');
  const fileSize = statSync(zipPath).size;
  const tailLen = Math.min(fileSize, 65557); // EOCD (22) + max comment
  const tail = Buffer.alloc(tailLen);
  readSync(fd, tail, 0, tailLen, fileSize - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error(`not a zip: ${zipPath}`);
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // Zip64 EOCD locator sits 20 bytes before the EOCD.
    const loc = eocd - 20;
    if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) {
      throw new Error(`zip64 locator missing: ${zipPath}`);
    }
    const z64Offset = Number(tail.readBigUInt64LE(loc + 8));
    const z64 = Buffer.alloc(56);
    readSync(fd, z64, 0, 56, z64Offset);
    if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error(`bad zip64 EOCD: ${zipPath}`);
    count = Number(z64.readBigUInt64LE(32));
    cdSize = Number(z64.readBigUInt64LE(40));
    cdOffset = Number(z64.readBigUInt64LE(48));
  }
  const cd = Buffer.alloc(cdSize);
  readSync(fd, cd, 0, cdSize, cdOffset);
  const entries = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central directory in ${zipPath}`);
    const method = cd.readUInt16LE(p + 10);
    let compressed = cd.readUInt32LE(p + 20);
    let size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    let localOffset = cd.readUInt32LE(p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    // Zip64 extra field (0x0001): 8-byte values in order size, compressed,
    // localOffset, for whichever central fields are 0xffffffff.
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.readUInt16LE(e);
      const len = cd.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) { size = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (compressed === 0xffffffff) { compressed = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (localOffset === 0xffffffff) { localOffset = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      e += 4 + len;
    }
    entries.push({ name, method, compressed, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { fd, entries };
}

async function extractEntry(fd, zipPath, entry, dest) {
  const head = Buffer.alloc(30);
  readSync(fd, head, 0, 30, entry.localOffset);
  if (head.readUInt32LE(0) !== 0x04034b50) throw new Error(`bad local header: ${entry.name}`);
  const dataStart = entry.localOffset + 30
    + head.readUInt16LE(26) + head.readUInt16LE(28);
  mkdirSync(dirname(dest), { recursive: true });
  if (entry.compressed === 0) { // empty file entry
    writeFileSync(dest, '');
    return;
  }
  const src = createReadStream(zipPath, {
    start: dataStart, end: dataStart + entry.compressed - 1,
  });
  if (entry.method === 0) {
    await pipeline(src, createWriteStream(dest));
  } else if (entry.method === 8) {
    await pipeline(src, createInflateRaw(), createWriteStream(dest));
  } else {
    throw new Error(`unsupported zip method ${entry.method}: ${entry.name}`);
  }
  const got = statSync(dest).size;
  if (got !== entry.size) throw new Error(`size mismatch ${entry.name}: ${got} != ${entry.size}`);
}

// Extract entries whose name passes `pick(name)`; `map(name)` gives the
// destination path relative to destDir, or null to skip.
async function extractZip(zipPath, destDir, pick, map) {
  const { entries } = zipEntries(zipPath);
  const fd = openSync(zipPath, 'r');
  let n = 0;
  for (const entry of entries) {
    if (entry.name.endsWith('/') || !pick(entry.name)) continue;
    const rel = map(entry.name);
    if (!rel) continue;
    // Zip-slip guard: never write outside destDir.
    const dest = join(destDir, rel);
    if (!dest.startsWith(destDir + sep)) throw new Error(`unsafe zip path: ${entry.name}`);
    await extractEntry(fd, zipPath, entry, dest);
    n++;
  }
  return n;
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function dirSize(p) {
  if (!statSync(p).isDirectory()) return statSync(p).size;
  return readdirSync(p, { withFileTypes: true }).reduce(
    (a, e) => a + dirSize(join(p, e.name)), 0);
}
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out.push(p);
    if (e.isDirectory()) walk(p, out);
  }
  return out;
}

// ---------- stage ----------
rmSync(OUT, { recursive: true, force: true });
for (const d of ['runtime/node', 'runtime/ffmpeg', 'runtime/chromium',
  'engine', 'engine-seed', 'remotion-seed', 'licenses']) {
  mkdirSync(join(OUT, d), { recursive: true });
}

console.log('== Node runtime (win x64, includes npm) ==');
{
  const prefix = 'node-v24.19.0-win-x64/';
  const n = await extractZip(join(VENDOR, 'node-win.zip'), OUT,
    (name) => name === `${prefix}node.exe`
      || name === `${prefix}LICENSE`
      || name.startsWith(`${prefix}node_modules/npm/`),
    (name) => name === `${prefix}node.exe` ? 'runtime/node/node.exe'
      : name === `${prefix}LICENSE` ? 'licenses/Node-LICENSE.txt'
        : `runtime/node/${name.slice(prefix.length)}`);
  if (!n || !existsSync(join(OUT, 'runtime/node/node.exe'))) {
    throw new Error('node.exe not extracted from node-win.zip');
  }
  // npm trim: bundled docs/man are only read by `npm help`/`npm help-search`;
  // ci/install/run never touch them. (~2.6MiB apparent)
  for (const d of ['docs', 'man']) {
    rmSync(join(OUT, 'runtime/node/node_modules/npm', d),
      { recursive: true, force: true });
  }
}

console.log('== ffmpeg (gyan.dev 9.1 essentials GPL win64; libx264+drawtext verified; ffmpeg+ffprobe only, no ffplay) ==');
{
  const zip = join(VENDOR, 'ffmpeg-essentials.zip');
  const pinned = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd';
  if (sha256File(zip) !== pinned) {
    throw new Error('ffmpeg-essentials.zip sha256 mismatch');
  }
  await extractZip(zip, OUT,
    (name) => /^[^/]+\/(bin\/(ffmpeg|ffprobe)\.exe|LICENSE|README\.txt)$/.test(name),
    (name) => name.endsWith('/bin/ffmpeg.exe') ? 'runtime/ffmpeg/ffmpeg.exe'
      : name.endsWith('/bin/ffprobe.exe') ? 'runtime/ffmpeg/ffprobe.exe'
        : name.endsWith('/LICENSE') ? 'licenses/ffmpeg-LICENSE.txt'
          // Build provenance (gyan README carries version + configure flags)
          : 'licenses/ffmpeg-README.txt');
  for (const f of ['ffmpeg.exe', 'ffprobe.exe']) {
    if (!existsSync(join(OUT, 'runtime/ffmpeg', f))) throw new Error(`${f} missing`);
  }
  if (existsSync(join(OUT, 'runtime/ffmpeg/ffplay.exe'))) {
    throw new Error('ffplay.exe must not be staged');
  }
}

console.log('== Chromium headless shell (Chrome for Testing win64) ==');
{
  const prefix = 'chrome-headless-shell-win64/';
  await extractZip(join(VENDOR, 'chrome-headless-shell.zip'),
    join(OUT, 'runtime/chromium'),
    (name) => name.startsWith(prefix),
    (name) => name.slice(prefix.length));
  // Keep en-US locale only. hyphen-data: KEPT deliberately (1.7MiB) — it is
  // used for CSS hyphens/text layout in rendered pages; dropping it risks
  // layout differences in user compositions for a trivial saving.
  const locales = join(OUT, 'runtime/chromium/locales');
  if (existsSync(locales)) {
    for (const f of readdirSync(locales)) {
      if (!f.startsWith('en-US')) rmSync(join(locales, f), { force: true });
    }
  }
  cpSync(join(OUT, 'runtime/chromium/LICENSE.headless_shell'),
    join(OUT, 'licenses/Chromium-LICENSE.txt'));
  // Licence lives once, in licenses/; drop the 2.3MiB runtime duplicate.
  rmSync(join(OUT, 'runtime/chromium/LICENSE.headless_shell'), { force: true });
}

console.log('== Engine: supervisor + worker seed ==');
cpSync(join(RW, 'app/DandiRenderApp/app/supervisor.mjs'), join(OUT, 'engine/supervisor.mjs'));
cpSync(join(RW, 'app/DandiRenderApp/app/current/worker.mjs'), join(OUT, 'engine-seed/worker.mjs'));
execFileSync(process.execPath,
  [join(HERE, 'scripts/stage-manifest.mjs'), join(OUT, 'engine-seed')],
  { stdio: 'inherit' });

console.log('== Remotion engine seed cache (win32 node_modules) ==');
{
  const seedSrc = join(RW, 'standalone/engine-seed-cache');
  for (const e of readdirSync(seedSrc, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const hash = e.name;
    const dest = join(OUT, 'remotion-seed', hash);
    mkdirSync(dest, { recursive: true });
    cpSync(join(seedSrc, hash, 'package.json'), join(dest, 'package.json'));
    if (existsSync(join(seedSrc, hash, 'package-lock.json'))) {
      cpSync(join(seedSrc, hash, 'package-lock.json'), join(dest, 'package-lock.json'));
    }
    cpSync(join(seedSrc, hash, 'node_modules'), join(dest, 'node_modules'),
      { recursive: true });
    writeFileSync(join(dest, '.install-complete'),
      `${new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')}\n`);
    console.log(`seeded cache ${hash}`);
  }
  // Seed prune: type-only / doc / test payload the bundler never loads at
  // render time (see prune-seed.mjs for the keep/drop rules).
  execFileSync(process.execPath,
    [join(HERE, 'scripts/prune-seed.mjs'), join(OUT, 'remotion-seed')],
    { stdio: 'inherit' });
}

console.log('== Licences + cert ==');
cpSync(join(HERE, 'THIRD-PARTY-LICENSES.txt'), join(OUT, 'THIRD-PARTY-LICENSES.txt'));
// Public cert tracked as base64 text (signing/ with private keys never in repo)
if (existsSync(join(RW, 'signing/codesign-cert.cer'))) {
  cpSync(join(RW, 'signing/codesign-cert.cer'), join(OUT, 'DandiRenderApp.cer'));
} else {
  const b64 = readFileSync(join(HERE, 'package-files/DandiRenderApp.cer.b64'), 'utf8');
  writeFileSync(join(OUT, 'DandiRenderApp.cer'),
    Buffer.from(b64.replace(/\s+/g, ''), 'base64'));
}
for (const f of ['Trust Dandi Certificate.bat', 'Remove Dandi Certificate.bat']) {
  cpSync(join(HERE, 'package-files', f), join(OUT, f));
}

console.log('== staged sizes ==');
for (const base of [OUT, join(OUT, 'runtime')]) {
  for (const e of readdirSync(base, { withFileTypes: true })) {
    const p = join(base, e.name);
    console.log(`${(dirSize(p) / 1048576).toFixed(1)}MiB\t${relative(RW, p)}`);
  }
}
// Hard guard: no private keys in staged resources, ever.
for (const p of walk(OUT)) {
  const name = p.split(sep).pop();
  if (name.endsWith('.pem') || name.includes('private')) {
    throw new Error(`key-like file staged: ${relative(OUT, p)}`);
  }
  if ((name.endsWith('.pem') || name.endsWith('.key'))
    && readFileSync(p, 'utf8').includes('PRIVATE KEY')) {
    throw new Error(`private key material in build-resources: ${relative(OUT, p)}`);
  }
}
// Custom NSIS script embeds a dummy uninstaller placeholder (real one is
// generated at install time; see build/installer-custom.nsi). The define
// must point at a file that exists ON THIS MACHINE: the committed script
// carried a sandbox-absolute path, which made makensis fail in CI
// (run 49834311700, installer step exit 1). Generate the dummy and
// rewrite the define to this machine's absolute NATIVE path (backslashes
// on Windows: makensis File reported "no files found" for the forward-
// slash form in CI run 49838994628). Runs in CI staging, before
// electron-builder, and locally — build-installer.sh no longer needs
// its own rewrite.
console.log('== NSIS dummy uninstaller ==');
const dummyPath = join(HERE, 'build', 'dummy-uninstaller.bin');
writeFileSync(dummyPath, 'DANDI-DUMMY-UNINSTALLER-PLACEHOLDER\n');
const nsiPath = join(HERE, 'build', 'installer-custom.nsi');
const nsi = readFileSync(nsiPath, 'utf8');
const nsiFixed = nsi.replace(/!define UNINSTALLER_OUT_FILE ".*?"/,
  `!define UNINSTALLER_OUT_FILE "${dummyPath}"`);
if (nsiFixed === nsi && !nsi.includes(dummyPath)) {
  throw new Error('UNINSTALLER_OUT_FILE define not found in installer-custom.nsi');
}
writeFileSync(nsiPath, nsiFixed);
console.log(`dummy uninstaller: ${dummyPath}`);
console.log(`stage ok: ${OUT}`);
