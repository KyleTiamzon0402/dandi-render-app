// Dandi Render App — supervisor (trust root).
// This file is NEVER updated remotely. It starts the worker, restarts it if
// it crashes, and is the only component allowed to install a remote update:
// it verifies an ed25519 signature (public key embedded below) plus the
// sha256 in the signed manifest before swapping app/current, and rolls back
// to app/previous if the new worker does not prove itself healthy.
//
// Layout (relative to the DandiRenderApp folder):
//   app/supervisor.mjs   this file
//   app/current/worker.mjs   the running worker (remotely updatable)
//   app/previous/            last known-good worker (rollback copy)
//   app/staging/             where the worker stages a downloaded update
//   data/jobs, data/remotion-cache   persistent across updates
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url)); // .../app or resources/engine
const ROOT = path.dirname(APP_DIR); // loose-folder root (legacy layout)
// Standalone install: supervisor ships in the read-only app folder while
// current/previous/staging live in writable AppData (DANDI_ENGINE_DIR),
// seeded by the shell. Legacy loose layout keeps them beside this file.
const ENGINE_DIR = process.env.DANDI_ENGINE_DIR || APP_DIR;
const CURRENT = path.join(ENGINE_DIR, 'current');
const PREVIOUS = path.join(ENGINE_DIR, 'previous');
const STAGING = path.join(ENGINE_DIR, 'staging');
const DATA = process.env.DANDI_DATA_DIR || path.join(ROOT, 'data');
const MARKER = path.join(ENGINE_DIR, 'update-request.json');
const STATUS_FILE = path.join(DATA, 'status.json');
const HEARTBEAT_FILE = path.join(DATA, 'heartbeat.json');

// Public half of the update-signing key. The private half lives only in
// Muse's sandbox (~/workspace/render-worker/signing/), never on this laptop.
const UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEANsYYO/vyDES9ARmElK0h8Xx0dbl+sv+FvvJKtPgdydg=
-----END PUBLIC KEY-----
`;

const HEALTH_TIMEOUT_MS = +(process.env.DANDI_HEALTH_TIMEOUT_MS || 60000);
const CRASH_LIMIT = +(process.env.DANDI_CRASH_LIMIT || 3);
const CRASH_WINDOW_MS = +(process.env.DANDI_CRASH_WINDOW_MS || 120000);

for (const d of [CURRENT, STAGING, DATA, path.join(DATA, 'jobs'), path.join(DATA, 'remotion-cache')])
  fs.mkdirSync(d, { recursive: true });

function log(s) { console.log(`[supervisor] ${s}`); }
function writeStatus(extra = {}) {
  try {
    fs.writeFileSync(STATUS_FILE, JSON.stringify({
      supervisorPid: process.pid, updatedAt: new Date().toISOString(), ...extra,
    }, null, 2));
  } catch { /* status file is best-effort */ }
}

// First run after upgrading from the v2 folder: reuse its Remotion engine
// cache so Kyle does not re-download hundreds of MB.
function migrateV2Cache() {
  const dest = path.join(DATA, 'remotion-cache');
  const destHas = fs.existsSync(dest) && fs.readdirSync(dest).length > 0;
  if (destHas) return;
  const candidates = [
    path.join(path.dirname(ROOT), 'dandi-render-worker', 'remotion-cache'),
    path.join(ROOT, '..', 'dandi-render-worker', 'remotion-cache'),
  ];
  for (const src of candidates) {
    if (fs.existsSync(src) && fs.readdirSync(src).length > 0) {
      log(`first run: copying Remotion cache from old v2 folder (${src}) so the engine is not re-downloaded...`);
      fs.cpSync(src, dest, { recursive: true });
      log('Remotion cache migrated.');
      return;
    }
  }
}

function readHeartbeat() {
  try { return JSON.parse(fs.readFileSync(HEARTBEAT_FILE, 'utf8')); } catch { return null; }
}
function currentVersion() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(CURRENT, 'manifest.json'), 'utf8'));
    if (m.version) return m.version;
  } catch { /* fall through */ }
  try {
    const src = fs.readFileSync(path.join(CURRENT, 'worker.mjs'), 'utf8');
    const m = src.match(/const VERSION = '([^']+)'/);
    if (m) return m[1];
  } catch { /* ignore */ }
  return 'unknown';
}

// Verify a staged update bundle. Returns {ok, version} or {ok:false, reason}.
// Bundle zip contains: worker.mjs, manifest.json, manifest.sig (base64
// ed25519 signature over the exact bytes of manifest.json).
function verifyStagedUpdate() {
  const zip = path.join(STAGING, 'update.zip');
  if (!fs.existsSync(zip)) return { ok: false, reason: 'no staged update.zip' };
  const extracted = path.join(STAGING, 'extracted');
  fs.rmSync(extracted, { recursive: true, force: true });
  fs.mkdirSync(extracted, { recursive: true });
  // Reject zip-slip entries before extracting (same check as the worker).
  const list = spawnSync('tar', ['-tf', zip], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (list.status === 0) {
    for (const entry of list.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      const norm = entry.replace(/\\/g, '/');
      if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.split('/').includes('..'))
        return { ok: false, reason: `unsafe zip entry rejected: ${entry}` };
    }
  }
  const attempts = [
    ['tar', ['-xf', zip, '-C', extracted]],
    ['powershell', ['-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${extracted}' -Force`]],
    ['unzip', ['-o', zip, '-d', extracted]],
  ];
  for (const [cmd, args] of attempts) {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    if (fs.readdirSync(extracted).length > 0) break;
    if (r.error && r.error.code !== 'ENOENT') log(`extract via ${cmd} failed: ${r.error.message}`);
  }
  const manifestPath = path.join(extracted, 'manifest.json');
  const sigPath = path.join(extracted, 'manifest.sig');
  const workerPath = path.join(extracted, 'worker.mjs');
  for (const p of [manifestPath, sigPath, workerPath])
    if (!fs.existsSync(p)) return { ok: false, reason: `bundle is missing ${path.basename(p)}` };

  const manifestBytes = fs.readFileSync(manifestPath);
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch { return { ok: false, reason: 'manifest.json is not valid JSON' }; }
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.-]+)?$/.test(manifest.version || ''))
    return { ok: false, reason: `bad version in manifest: ${manifest.version}` };

  const sig = Buffer.from(fs.readFileSync(sigPath, 'utf8').trim(), 'base64');
  let sigOk = false;
  try {
    sigOk = crypto.verify(null, manifestBytes,
      crypto.createPublicKey(UPDATE_PUBLIC_KEY_PEM), sig);
  } catch (e) { return { ok: false, reason: `signature check error: ${e.message}` }; }
  if (!sigOk) return { ok: false, reason: 'SIGNATURE INVALID — update was not signed by Dandi. Discarding.' };

  const actualSha = crypto.createHash('sha256').update(fs.readFileSync(workerPath)).digest('hex');
  if (actualSha !== manifest.sha256)
    return { ok: false, reason: 'worker.mjs sha256 does not match signed manifest. Discarding.' };

  return { ok: true, version: manifest.version, extracted };
}

function swapInUpdate(extracted) {
  fs.rmSync(PREVIOUS, { recursive: true, force: true });
  if (fs.existsSync(path.join(CURRENT, 'worker.mjs')))
    fs.cpSync(CURRENT, PREVIOUS, { recursive: true });
  fs.rmSync(CURRENT, { recursive: true, force: true });
  fs.mkdirSync(CURRENT, { recursive: true });
  fs.copyFileSync(path.join(extracted, 'worker.mjs'), path.join(CURRENT, 'worker.mjs'));
  fs.copyFileSync(path.join(extracted, 'manifest.json'), path.join(CURRENT, 'manifest.json'));
}
function rollback(reason) {
  log(`ROLLBACK: ${reason}`);
  if (!fs.existsSync(path.join(PREVIOUS, 'worker.mjs'))) {
    log('ROLLBACK IMPOSSIBLE: no previous version saved. Keeping current and retrying.');
    return false;
  }
  fs.rmSync(CURRENT, { recursive: true, force: true });
  fs.cpSync(PREVIOUS, CURRENT, { recursive: true });
  log(`rolled back to version ${currentVersion()}`);
  writeStatus({ state: 'rolled-back', version: currentVersion(), reason });
  return true;
}
function clearStaging() {
  fs.rmSync(STAGING, { recursive: true, force: true });
  fs.mkdirSync(STAGING, { recursive: true });
  fs.rmSync(MARKER, { force: true });
}

let child = null;
let stopping = false;
let crashTimes = [];
let restartDelayMs = 1000;
// After an update swap, the new version is on probation until it writes a
// healthy heartbeat naming the new version.
let probation = null; // {version, deadline}

function spawnWorker() {
  const workerPath = path.join(CURRENT, 'worker.mjs');
  if (!fs.existsSync(workerPath)) {
    log(`ERROR: ${workerPath} not found. The app folder is incomplete — tell Dandi.`);
    writeStatus({ state: 'missing-worker' });
    setTimeout(spawnWorker, 10000);
    return;
  }
  const startedAt = Date.now();
  log(`starting worker version ${currentVersion()}${probation ? ' (on probation after update)' : ''}`);
  writeStatus({ state: 'starting', version: currentVersion(), probation: !!probation });
  child = spawn(process.execPath, [workerPath], {
    cwd: DATA,
    windowsHide: false,
    env: {
      ...process.env,
      DANDI_DATA_DIR: DATA,
      DANDI_APP_ROOT: ROOT,
      DANDI_STAGING_DIR: STAGING,
      DANDI_UPDATE_MARKER: MARKER,
      DANDI_SUPERVISED: '1',
    },
  });
  child.stdout.on('data', (d) => process.stdout.write(d));
  child.stderr.on('data', (d) => process.stderr.write(d));

  // Probation health gate.
  let healthTimer = null;
  if (probation) {
    healthTimer = setInterval(() => {
      const hb = readHeartbeat();
      if (hb && hb.healthy && hb.version === probation.version &&
          Date.parse(hb.ts) >= startedAt - 1000) {
        log(`update to ${probation.version} confirmed healthy.`);
        writeStatus({ state: 'running', version: probation.version });
        probation = null;
        crashTimes = [];
        clearInterval(healthTimer);
      } else if (Date.now() > probation.deadline) {
        clearInterval(healthTimer);
        const v = probation.version;
        probation = null;
        log(`new version ${v} never reported healthy within ${HEALTH_TIMEOUT_MS / 1000}s.`);
        try { child.kill(); } catch { /* already dead */ }
        if (rollback(`version ${v} failed health check`)) {
          // exit handler will respawn; make sure it respawns the old code.
        }
      }
    }, 500);
  }

  child.on('exit', (code, signal) => {
    if (healthTimer) clearInterval(healthTimer);
    child = null;
    if (stopping) return;
    log(`worker exited code=${code} signal=${signal || '-'}`);

    if (code === 42 && fs.existsSync(MARKER)) {
      // Worker staged an update and asked us to install it.
      const res = verifyStagedUpdate();
      if (res.ok) {
        log(`update verified (signature + sha256 ok): installing version ${res.version}`);
        swapInUpdate(res.extracted);
        clearStaging();
        probation = { version: res.version, deadline: Date.now() + HEALTH_TIMEOUT_MS };
        crashTimes = [];
        restartDelayMs = 1000;
        writeStatus({ state: 'updating', version: res.version });
        setTimeout(spawnWorker, 300);
      } else {
        log(`UPDATE REJECTED: ${res.reason} Keeping version ${currentVersion()}.`);
        writeStatus({ state: 'update-rejected', version: currentVersion(), reason: res.reason });
        clearStaging();
        setTimeout(spawnWorker, 300);
      }
      return;
    }

    const ranMs = Date.now() - startedAt;
    if (ranMs > CRASH_WINDOW_MS) { crashTimes = []; restartDelayMs = 1000; }
    crashTimes.push(Date.now());
    crashTimes = crashTimes.filter((t) => Date.now() - t < CRASH_WINDOW_MS);

    if (probation && crashTimes.length >= CRASH_LIMIT) {
      const v = probation.version;
      probation = null;
      crashTimes = [];
      rollback(`version ${v} crashed ${CRASH_LIMIT} times within ${CRASH_WINDOW_MS / 1000}s`);
      setTimeout(spawnWorker, 500);
      return;
    }
    log(`restarting worker in ${restartDelayMs / 1000}s (crashes in window: ${crashTimes.length})`);
    writeStatus({ state: 'restarting', version: currentVersion(), crashes: crashTimes.length });
    setTimeout(spawnWorker, restartDelayMs);
    restartDelayMs = Math.min(restartDelayMs * 2, 30000);
  });
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    log(`supervisor stopping (${sig})`);
    if (child) { try { child.kill(); } catch { /* ignore */ } }
    setTimeout(() => process.exit(0), 500);
  });
}

console.log('==============================================');
console.log('  DANDI RENDER APP');
console.log(`  Host: ${os.hostname()}  Worker version: ${currentVersion()}`);
console.log('  Leave this window open. Dandi connects over');
console.log('  your private Tailscale network and can update');
console.log('  the worker remotely (signed updates only).');
console.log('  To stop: close this window.');
console.log('==============================================');
migrateV2Cache();
writeStatus({ state: 'starting', version: currentVersion() });
spawnWorker();
