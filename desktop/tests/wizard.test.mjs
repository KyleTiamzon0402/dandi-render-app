// Wizard state machine + async setup (v2.1). Mocked tailscale fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const setup = createRequire(import.meta.url)('../src/setup.cjs');
const wizard = createRequire(import.meta.url)('../src/wizard.cjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dandi-wiz-'));
const status = (over = {}) => wizard.parseStatus({
  BackendState: 'Running',
  Self: { TailscaleIPs: ['100.100.1.2'] },
  Peer: {}, ...over,
});
const musePeer = (ip) => ({ HostName: 'muse', TailscaleIPs: [ip], Online: true });

test('wizard: not installed / stopped / needs login / no peer / one / multiple / paired', () => {
  assert.equal(wizard.evaluate({ installed: false, status: null, paired: false, started: false }).step, 'welcome');
  assert.equal(wizard.evaluate({ installed: false, status: null, paired: false, started: true }).step, 'install-tailscale');
  assert.equal(wizard.evaluate({ installed: true, status: status({ BackendState: 'Stopped' }), paired: false, started: true }).step, 'connect-tailscale');
  assert.equal(wizard.evaluate({ installed: true, status: status({ BackendState: 'NeedsLogin', Self: {} }), paired: false, started: true }).step, 'connect-tailscale');
  assert.equal(wizard.evaluate({ installed: true, status: status(), paired: false, started: true }).step, 'find-muse');
  const one = wizard.evaluate({ installed: true, paired: false, started: true,
    status: status({ Peer: { a: musePeer('100.100.1.2') } }) });
  assert.equal(one.step, 'pair'); assert.equal(one.peer.ip, '100.100.1.2');
  const multi = wizard.evaluate({ installed: true, paired: false, started: true,
    status: status({ Peer: { a: musePeer('100.100.1.2'), b: musePeer('100.90.1.1') } }) });
  assert.equal(multi.step, 'choose-peer'); assert.equal(multi.peers.length, 2);
  assert.equal(wizard.evaluate({ installed: false, status: null, paired: true, started: false }).step, 'done');
});

test('connectionState labels', () => {
  assert.equal(wizard.connectionState({ paired: false, status: null }), 'not-set-up');
  assert.equal(wizard.connectionState({ paired: true, status: null }), 'tailscale-disconnected');
  assert.equal(wizard.connectionState({ paired: true, status: status() }), 'muse-not-seen');
  assert.equal(wizard.connectionState({ paired: true,
    status: status({ Peer: { a: musePeer('100.100.1.2') } }) }), 'connected');
});

test('isPaired: fresh unpaired, migrated/history/cache/wizard paired', () => {
  const root = tmp();
  setup.essentialSetup(root, tmp(), null, []);
  assert.equal(setup.isPaired(root), false); // defaults only
  setup.saveConfig(root, { migratedFrom: 'C:\\old' });
  assert.equal(setup.isPaired(root), true);
  const root2 = tmp();
  setup.ensureLayout(root2);
  fs.writeFileSync(setup.layout(root2).history, '[]');
  assert.equal(setup.isPaired(root2), true);
  const root3 = tmp();
  setup.saveConfig(root3, { wizardCompleted: true, museIp: '100.90.1.1' });
  assert.equal(setup.isPaired(root3), true);
  assert.equal(setup.loadConfig(root3).museIp, '100.90.1.1'); // re-pair persists
});

test('async cache copy: progress, atomic complete, migration beats seed, idempotent', async () => {
  const root = tmp(), home = tmp(), seed = tmp();
  const mig = path.join(home, 'DandiRenderApp', 'data', 'remotion-cache', 'hash1');
  fs.mkdirSync(path.join(mig, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(mig, '.install-complete'), 'x');
  fs.writeFileSync(path.join(mig, 'node_modules', 'big.bin'), Buffer.alloc(200000, 1));
  const seedCache = path.join(seed, 'hash1');
  fs.mkdirSync(seedCache, { recursive: true });
  fs.writeFileSync(path.join(seedCache, '.install-complete'), 'seed');
  const plan = await setup.planCacheCopies(root, home, seed, []);
  assert.equal(plan.tasks.length, 1);
  assert.equal(plan.tasks[0].kind, 'migrate-cache'); // no duplicate seed work
  assert.ok(plan.totalBytes >= 200000);
  let lastPct = 0;
  const done = await setup.runCacheCopies(plan.tasks, {
    onProgress: (p) => { lastPct = p.total ? p.done / p.total : 1; } });
  assert.deepEqual(done, ['hash1']);
  assert.equal(lastPct, 1);
  const dest = path.join(setup.layout(root).remotionCache, 'hash1');
  assert.ok(fs.existsSync(path.join(dest, '.install-complete')));
  assert.ok(!fs.existsSync(dest + '.partial'));
  const plan2 = await setup.planCacheCopies(root, home, seed, []);
  assert.equal(plan2.tasks.length, 0); // warm boot: nothing to copy
});

test('upgrade preservation: essentials never clobber config/history/cache', () => {
  const root = tmp();
  setup.saveConfig(root, { museIp: '100.100.1.2', wizardCompleted: true, port: 8791 });
  fs.writeFileSync(setup.layout(root).history, '[{"name":"keep"}]');
  const cache = path.join(setup.layout(root).remotionCache, 'h1');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, '.install-complete'), 'x');
  setup.essentialSetup(root, tmp(), null, []);
  assert.equal(setup.loadConfig(root).wizardCompleted, true);
  assert.match(fs.readFileSync(setup.layout(root).history, 'utf8'), /keep/);
  assert.ok(fs.existsSync(path.join(cache, '.install-complete')));
  assert.equal(setup.isPaired(root), true);
});
