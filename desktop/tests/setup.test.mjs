// Standalone setup logic: AppData layout, config defaults, worker seeding
// (never downgrade), Remotion cache seeding, loose-install migration
// (copy only, never overwrite newer AppData), runtime path resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const setup = createRequire(import.meta.url)('../src/setup.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dandi-setup-'));
function writeWorker(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'worker.mjs'), `const VERSION = '${version}';\n`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version }));
}

test('layout puts data+engine under one root; config defaults start unpaired', () => {
  const root = tmp();
  const l = setup.ensureLayout(root);
  for (const d of [l.data, l.jobs, l.remotionCache, l.engine, l.current, l.staging])
    assert.ok(fs.existsSync(d), d);
  const cfg = setup.loadConfig(root);
  assert.equal(cfg.museIp, ''); // fresh installs start unpaired
  assert.equal(cfg.port, 8791);
  assert.equal(cfg.autoUpdate, true); // active once GitHub owner configured
  setup.saveConfig(root, { port: 9000 });
  assert.equal(setup.loadConfig(root).port, 9000);
  assert.equal(setup.loadConfig(root).museIp, ''); // defaults survive patch
});

test('semver compare incl prerelease', () => {
  assert.ok(setup.compareSemver('3.2.0', '3.1.0') > 0);
  assert.ok(setup.compareSemver('3.1.0', '3.2.0') < 0);
  assert.equal(setup.compareSemver('3.2.0', '3.2.0'), 0);
  assert.ok(setup.compareSemver('3.2.0', '3.2.0-beta') > 0);
});

test('seedWorker seeds, upgrades with rollback copy, never downgrades', () => {
  const root = tmp(), seed = tmp();
  writeWorker(seed, '3.2.0');
  assert.equal(setup.seedWorker(root, seed).action, 'seeded');
  assert.equal(setup.manifestVersion(setup.layout(root).current), '3.2.0');
  assert.equal(setup.seedWorker(root, seed).action, 'kept');
  // remote update installed something newer: bundle must not downgrade it
  writeWorker(setup.layout(root).current, '3.5.0');
  assert.equal(setup.seedWorker(root, seed).action, 'kept');
  assert.equal(setup.manifestVersion(setup.layout(root).current), '3.5.0');
  // newer bundle upgrades and keeps previous for rollback
  writeWorker(seed, '3.6.0');
  assert.equal(setup.seedWorker(root, seed).action, 'upgraded');
  assert.equal(setup.manifestVersion(setup.layout(root).current), '3.6.0');
  assert.equal(setup.manifestVersion(setup.layout(root).previous), '3.5.0');
});

test('seedRemotionCache copies missing, skips complete existing', () => {
  const root = tmp(), seed = tmp();
  fs.mkdirSync(path.join(seed, 'abc123', 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'abc123', '.install-complete'), 'x');
  assert.deepEqual(setup.seedRemotionCache(root, seed), ['abc123']);
  assert.deepEqual(setup.seedRemotionCache(root, seed), []); // idempotent
});

test('migration copies history+cache, leaves original, never overwrites newer', () => {
  const root = tmp(), home = tmp();
  const looseData = path.join(home, 'Desktop', 'DandiRenderApp', 'data');
  fs.mkdirSync(path.join(looseData, 'remotion-cache', 'hash1'), { recursive: true });
  fs.writeFileSync(path.join(looseData, 'remotion-cache', 'hash1', '.install-complete'), 'x');
  fs.writeFileSync(path.join(looseData, 'history.json'), '[{"name":"old"}]');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(looseData, 'history.json'), old, old);

  const r1 = setup.migrateLooseInstall(root, home);
  assert.equal(r1.history, 'copied');
  assert.deepEqual(r1.cachesCopied, ['hash1']);
  assert.ok(fs.existsSync(path.join(looseData, 'history.json')), 'original untouched');
  assert.ok(fs.existsSync(setup.layout(root).migrationLog));

  // AppData history now newer: second migration must keep it
  fs.writeFileSync(setup.layout(root).history, '[{"name":"newer"}]');
  const r2 = setup.migrateLooseInstall(root, home);
  assert.equal(r2.history, 'kept-newer-appdata');
  assert.match(fs.readFileSync(setup.layout(root).history, 'utf8'), /newer/);
  assert.deepEqual(r2.cachesCopied, []);
});

test('migration finds v2 worker cache at folder root; none found is clean', () => {
  const root = tmp(), home = tmp();
  assert.equal(setup.migrateLooseInstall(root, home).found, null);
  const v2 = path.join(home, 'dandi-render-worker', 'remotion-cache', 'h9');
  fs.mkdirSync(v2, { recursive: true });
  fs.writeFileSync(path.join(v2, '.install-complete'), 'x');
  const r = setup.migrateLooseInstall(root, home);
  assert.deepEqual(r.cachesCopied, ['h9']);
});

test('runtimePaths resolves win32 bundled paths, nulls when missing', () => {
  const res = tmp();
  for (const f of ['runtime/node/node.exe',
    'runtime/node/node_modules/npm/bin/npm-cli.js',
    'runtime/ffmpeg/ffmpeg.exe', 'runtime/ffmpeg/ffprobe.exe',
    'runtime/chromium/chrome-headless-shell.exe',
    'engine/supervisor.mjs', 'engine-seed/worker.mjs'])
    { fs.mkdirSync(path.dirname(path.join(res, f)), { recursive: true });
      fs.writeFileSync(path.join(res, f), 'x'); }
  fs.mkdirSync(path.join(res, 'remotion-seed'), { recursive: true });
  const p = setup.runtimePaths(res, 'win32');
  assert.ok(p.node.endsWith('node.exe') && p.chrome.endsWith('chrome-headless-shell.exe'));
  assert.ok(p.npmCli.endsWith('npm-cli.js') && p.supervisor.endsWith('supervisor.mjs'));
  const empty = setup.runtimePaths(tmp(), 'win32');
  assert.equal(empty.node, null);
  assert.equal(empty.supervisor, null);
});

test('resolveUpdateConfig: baked-in owner enables, legacy config enables, explicit off wins', () => {
  assert.equal(setup.resolveUpdateConfig({}).enabled, true);
  assert.equal(setup.resolveUpdateConfig({}).owner, 'KyleTiamzon0402');
  assert.equal(setup.resolveUpdateConfig({ githubOwner: 'someone' }).enabled, true);
  // legacy pre-GitHub persisted config + owner added later
  assert.equal(setup.resolveUpdateConfig({ autoUpdate: false, githubOwner: 'someone' }).enabled, true);
  assert.equal(setup.resolveUpdateConfig({ autoUpdate: 'off', githubOwner: 'someone' }).enabled, false);
  assert.equal(setup.resolveUpdateConfig({ githubOwner: 'someone' }).repo, 'dandi-render-app');
});
