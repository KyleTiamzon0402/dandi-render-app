import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const lib = createRequire(import.meta.url)('../src/lib.cjs');

test('isTailscaleIp accepts 100.64.0.0/10 only', () => {
  assert.equal(lib.isTailscaleIp('100.100.1.3'), true);
  assert.equal(lib.isTailscaleIp('100.64.0.1'), true);
  assert.equal(lib.isTailscaleIp('100.127.255.255'), true);
  assert.equal(lib.isTailscaleIp('100.128.0.1'), false);
  assert.equal(lib.isTailscaleIp('100.63.0.1'), false);
  assert.equal(lib.isTailscaleIp('192.168.1.5'), false);
  assert.equal(lib.isTailscaleIp(''), false);
  assert.equal(lib.isTailscaleIp(null), false);
});

test('findTailscaleIp picks the tailnet IPv4', () => {
  const ifs = {
    Ethernet: [{ family: 'IPv4', internal: false, address: '192.168.1.5' }],
    Tailscale: [
      { family: 'IPv6', internal: false, address: 'fd7a:115c:a1e0::1' },
      { family: 'IPv4', internal: false, address: '100.100.1.3' },
    ],
    Loopback: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
  };
  assert.equal(lib.findTailscaleIp(ifs), '100.100.1.3');
  assert.equal(lib.findTailscaleIp({}), null);
  assert.equal(lib.findTailscaleIp(null), null);
});

test('dashboardUrl', () => {
  assert.equal(lib.dashboardUrl('100.100.1.3'), 'http://100.100.1.3:8791/');
  assert.equal(lib.dashboardUrl('100.100.1.3', 9000), 'http://100.100.1.3:9000/');
  assert.equal(lib.dashboardUrl(null), null);
});

test('install root resolution requires supervisor + worker', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dandi-root-'));
  const root = path.join(tmp, 'DandiRenderApp');
  fs.mkdirSync(path.join(root, 'app', 'current'), { recursive: true });
  assert.equal(lib.isInstallRoot(root), false);
  fs.writeFileSync(path.join(root, 'app', 'supervisor.mjs'), '');
  assert.equal(lib.isInstallRoot(root), false);
  fs.writeFileSync(path.join(root, 'app', 'current', 'worker.mjs'), '');
  assert.equal(lib.isInstallRoot(root), true);
  assert.equal(lib.resolveInstallRoot(['/nope', null, root]), root);
  assert.equal(lib.resolveInstallRoot(['/nope']), null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('parseStatus normalises health and status payloads', () => {
  assert.equal(lib.parseStatus(null), null);
  assert.equal(lib.parseStatus({ ok: false }), null);
  const idle = lib.parseStatus({ ok: true, version: '3.1.0', host: 'DESKTOP-X', running: null, queued: 0 });
  assert.equal(idle.version, '3.1.0');
  assert.equal(idle.state, 'idle');
  assert.equal(idle.port, 8791);
  const busy = lib.parseStatus({ ok: true, version: '3.1.0', bind: '100.100.1.3', port: 8791,
    state: 'rendering', paused: false, queue: [{}, {}],
    running: { name: 'demo', progressPct: 42 } });
  assert.equal(busy.state, 'rendering');
  assert.equal(busy.runningJob.name, 'demo');
  assert.equal(busy.runningJob.progressPct, 42);
  assert.equal(busy.queued, 2);
});

test('navigation restricted to dashboard origin + file pages', () => {
  const dash = 'http://100.100.1.3:8791/';
  assert.equal(lib.isAllowedNavigation('http://100.100.1.3:8791/', dash), true);
  assert.equal(lib.isAllowedNavigation('http://100.100.1.3:8791/api/history/x/out.mp4', dash), true);
  assert.equal(lib.isAllowedNavigation('file:///app/src/splash.html', dash), true);
  assert.equal(lib.isAllowedNavigation('https://example.com/', dash), false);
  assert.equal(lib.isAllowedNavigation('http://100.100.1.3:9999/', dash), false);
  assert.equal(lib.isAllowedNavigation('not a url', dash), false);
});

test('updateDecision: never interrupt a running render', () => {
  assert.equal(lib.updateDecision({ downloaded: false, status: null }), 'none');
  assert.equal(lib.updateDecision({ downloaded: true, status: null }), 'prompt-restart');
  assert.equal(lib.updateDecision({ downloaded: true, status: { runningJob: null } }), 'prompt-restart');
  assert.equal(lib.updateDecision({ downloaded: true, status: { runningJob: { name: 'demo' } } }), 'defer-rendering');
});
