// Local end-to-end tests for Dandi Render App v3. Runs supervisor+worker on
// 127.0.0.1 in a temp copy; never touches Kyle's laptop.
// Usage: node run-tests.mjs   (exit 0 = all pass)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = path.join(HERE, '..', 'DandiRenderApp');
const PUSH = path.join(HERE, '..', '..', 'push-update.sh');
const PORT = 18791;
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log(`PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { failed++; console.log(`FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function req(method, p, body) {
  const r = await fetch(BASE + p, { method, body });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
async function waitFor(name, fn, timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    await sleep(400);
  }
  throw new Error(`timeout waiting for ${name}`);
}
const health = async () => (await req('GET', '/health')).json;

// ---- parser unit checks (import without starting the server) ----
const { parseProgress, isAllowedIp, parseGpuCsv, escapeHtml, connectionStatus } = await import(path.join(APP_SRC, 'app/current/worker.mjs'));
{
  const j = { phase: 'bundling' };
  parseProgress(j, 'Bundling...\n', 1000);
  check('parser: bundling phase', j.phase === 'bundling');
  parseProgress(j, 'Rendered 50/200\n', 2000);
  check('parser: remotion rendered frames', j.phase === 'rendering' && j.progressPct === 25 && j.framesDone === 50);
  parseProgress(j, 'Rendered 100/200\n', 12000);
  check('parser: eta derived', j.etaSec === 20, `eta=${j.etaSec}`);
  parseProgress(j, 'Encoded 180/200\n', 20000);
  check('parser: encoding phase', j.phase === 'encoding' && j.progressPct === 90);
  const j2 = { phase: 'installing' };
  parseProgress(j2, 'added 412 packages in 38s\n', 1000);
  check('parser: npm done', j2.progressPct === 100);
  const j3 = { phase: 'rendering' };
  parseProgress(j3, '\r96/340 rendered', 1000);
  check('parser: render-fast frames', j3.framesDone === 96 && j3.framesTotal === 340);
  check('allowlist: muse/localhost/bind allowed, stranger denied',
    isAllowedIp('100.100.1.2','100.100.1.3',true,'100.100.1.2') && isAllowedIp('127.0.0.1','100.100.1.3',true,'100.100.1.2') &&
    isAllowedIp('100.100.1.3','100.100.1.3',true,'100.100.1.2') && !isAllowedIp('192.168.1.50','100.100.1.3',true,'100.100.1.2') &&
    !isAllowedIp('100.99.0.1','100.100.1.3',true,'100.100.1.2'));
  const gpu = parseGpuCsv('NVIDIA GeForce MX110, 42, 512, 2048, 61\n');
  check('gpu csv parsed', gpu.available && gpu.utilPct === 42 && gpu.vramTotalMB === 2048 && gpu.tempC === 61);
  check('gpu csv garbage -> null', parseGpuCsv('nope') === null && parseGpuCsv('') === null);
  check('escapeHtml neutralises script tag',
    escapeHtml('<script>alert(1)</script>') === '&lt;script&gt;alert(1)&lt;/script&gt;');
  // v3.3.0 connection status + unpaired allowlist (explicit paired arg, so
  // the import-time env default does not matter here)
  check('allowlist unpaired: default muse IP denied, localhost/bind allowed',
    !isAllowedIp('100.100.1.2', '127.0.0.1', false) &&
    isAllowedIp('127.0.0.1', '127.0.0.1', false) &&
    !isAllowedIp('100.100.1.3', '127.0.0.1', false));
  const connUp = connectionStatus('127.0.0.1', false, '100.100.1.2');
  const connOk = connectionStatus('100.100.1.3', true, '100.100.1.2');
  const connDown = connectionStatus('127.0.0.1', true, '100.100.1.2');
  check('connectionStatus states + museIp hidden while unpaired',
    connUp.state === 'not-set-up' && connUp.paired === false && connUp.museIp === null &&
    connUp.bind === '127.0.0.1' &&
    connOk.state === 'connected' && connOk.museIp === '100.100.1.2' &&
    connDown.state === 'tailscale-disconnected' && connDown.paired === true,
    JSON.stringify([connUp.state, connOk.state, connDown.state]));
}

// ---- set up temp install ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dandi-app-test-'));
const root = path.join(tmp, 'DandiRenderApp');
fs.cpSync(APP_SRC, root, { recursive: true });
// v2 sibling cache to migrate
const v2cache = path.join(tmp, 'dandi-render-worker', 'remotion-cache', 'deadbeefcafe0001');
fs.mkdirSync(v2cache, { recursive: true });
fs.writeFileSync(path.join(v2cache, '.install-complete'), 'test');
// 25 stale job folders for prune test (keep last 20, drop >7d)
for (let i = 0; i < 25; i++) {
  const d = path.join(root, 'data/jobs', `oldjob${String(i).padStart(2, '0')}`);
  fs.mkdirSync(d, { recursive: true });
  const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  fs.utimesSync(d, old, old);
}
fs.writeFileSync(path.join(root, 'data/keep.txt'), 'preserve me');

const sup = spawn(process.execPath, [path.join(root, 'app/supervisor.mjs')], {
  cwd: root,
  env: { ...process.env,
    WORKER_BIND: '127.0.0.1', WORKER_PORT: String(PORT),
    WORKER_MUSE_IP: '100.100.1.2', WORKER_PAIRED: '1', // fixture pairing
    CHROME: '/bin/true', // sandbox has no Chrome; fake jobs don't launch it
    WORKER_STALL_MS: '3000',
    WORKER_NVIDIA_SMI: '/nonexistent/nvidia-smi',
    WORKER_RESTART_MIN_UPTIME_MS: '0',
    WORKER_MAX_UPLOAD_BYTES: String(5 * 1024 * 1024),
    DANDI_HEALTH_TIMEOUT_MS: '15000',
  },
});
let supLog = '';
sup.stdout.on('data', (d) => { supLog += d; });
sup.stderr.on('data', (d) => { supLog += d; });

function makeJobZip(name, script) {
  const stage = path.join(tmp, `job-${name}`);
  fs.mkdirSync(path.join(stage, 'project'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'render-fast.mjs'), script);
  fs.writeFileSync(path.join(stage, 'project/lines.json'), '{}');
  const zip = path.join(tmp, `job-${name}.zip`);
  const r = spawnSync('zip', ['-qr', zip, '.'], { cwd: stage });
  if (r.status !== 0) throw new Error('zip failed');
  return fs.readFileSync(zip);
}
const longScript = `
import fs from 'node:fs'; import path from 'node:path';
const out = process.argv[3];
let n = 0;
const t = setInterval(() => { n += 10; console.log(n + '/100 rendered'); }, 400);
setTimeout(() => { clearInterval(t); fs.mkdirSync(path.dirname(out), {recursive:true}); fs.writeFileSync(out, 'fake'); }, 60000);
`;
const quickScript = `
import fs from 'node:fs'; import path from 'node:path';
console.log('100/100 rendered');
fs.mkdirSync(path.dirname(process.argv[3]), {recursive:true});
fs.writeFileSync(process.argv[3], 'fake-mp4');
`;
const silentScript = `setTimeout(() => {}, 60000);\n`;

try {
  const h = await waitFor('health', async () => { const x = await health(); return x?.ok && x; });
  check('health reports v3.3.0 + update support', h.version === '3.3.0' && h.update?.supported === true,
    `version=${h.version} diskFreeGB=${h.diskFreeGB}`);
  // No WORKER_PAIRED in the test env: default stays paired (pre-wizard
  // behaviour); loopback bind therefore reads as tailscale-disconnected.
  check('health connection field (paired fixture, loopback bind)',
    h.connection?.paired === true && h.connection?.bind === '127.0.0.1' &&
    h.connection?.state === 'tailscale-disconnected' &&
    typeof h.connection?.museIp === 'string',
    JSON.stringify(h.connection));
  check('v2 remotion cache migrated', h.remotionCaches.includes('deadbeefcafe0001'),
    JSON.stringify(h.remotionCaches));
  const jobDirs = fs.readdirSync(path.join(root, 'data/jobs'));
  check('startup prune keeps <=20 job folders', jobDirs.length <= 20, `${jobDirs.length} left`);

  // ---- v3.3.0 dashboard + API ----
  const dash = await req('GET', '/');
  check('dashboard HTML served with buttons + version',
    dash.status === 200 && dash.text.includes('Dandi') && dash.text.includes('v3.3.0') &&
    dash.text.includes('btnPause') && dash.text.includes('btnRestart') &&
    dash.text.includes('Copy diagnostics') && dash.text.includes('function esc(') &&
    dash.text.includes('connPill') && dash.text.includes('Connected to Muse') &&
    dash.text.includes('Not set up — open Connection setup in the app menu') &&
    dash.text.includes('Tailscale disconnected'));
  const st0 = (await req('GET', '/api/status')).json;
  check('/api/status shape', st0.version === '3.3.0' && st0.paused === false &&
    st0.connection?.paired === true && st0.connection?.bind === '127.0.0.1' &&
    st0.connection?.state === 'tailscale-disconnected' &&
    typeof st0.ram.totalGB === 'number' && 'pct' in st0.cpu &&
    Array.isArray(st0.queue) && Array.isArray(st0.history) && typeof st0.logTail === 'string',
    `cpu=${st0.cpu.pct} ram=${st0.ram.usedGB}/${st0.ram.totalGB} disk=${st0.diskFreeGB}`);
  const stGpu = await waitFor('gpu absent graceful', async () => {
    const x = (await req('GET', '/api/status')).json;
    return x.gpu && x.gpu.available === false && /not available/.test(x.gpu.note || '') && x;
  });
  check('gpu absent reported gracefully', stGpu.gpu.available === false, stGpu.gpu.note);
  // Fast boot: versions refresh async into DATA_DIR/versions-cache.json;
  // health then serves the cached ffmpeg string without probing.
  const hVer = await waitFor('versions cache populated', async () => {
    const x = await health();
    return x?.ffmpeg && fs.existsSync(path.join(root, 'data/versions-cache.json')) && x;
  });
  check('versions cached on disk + served by health', typeof hVer.ffmpeg === 'string',
    `ffmpeg=${hVer.ffmpeg} npm=${hVer.npm}`);
  const prune0 = await req('POST', '/api/prune');
  check('prune endpoint works', prune0.status === 200 && typeof prune0.json.removed === 'number',
    `removed=${prune0.json.removed}`);

  // upload cap
  const big = Buffer.alloc(6 * 1024 * 1024, 1);
  const r413 = await req('POST', '/jobs?name=big', big);
  check('upload cap returns 413', r413.status === 413, r413.json?.error);

  // long job: progress, update-409, cancel
  const sub = await req('POST', '/jobs?name=long', makeJobZip('long', longScript));
  const longId = sub.json.id;
  const prog = await waitFor('progress', async () => {
    const j = (await req('GET', `/jobs/${longId}`)).json;
    return j.progressPct >= 20 && j;
  });
  check('live progress phase/pct/eta', prog.phase === 'rendering' && prog.framesTotal === 100 && prog.etaSec !== null,
    `phase=${prog.phase} pct=${prog.progressPct} eta=${prog.etaSec}`);
  const r409 = await req('POST', '/update', Buffer.from('whatever'));
  check('update refused 409 while job running', r409.status === 409, r409.json?.error);
  // queued job can be cancelled while another runs
  const subQ = await req('POST', '/jobs?name=queued', makeJobZip('queued', quickScript));
  const delQ = await req('DELETE', `/jobs/${subQ.json.id}`);
  const qState = (await req('GET', `/jobs/${subQ.json.id}`)).json.state;
  check('queued job cancelled', delQ.status === 200 && qState === 'cancelled');
  const del = await req('DELETE', `/jobs/${longId}`);
  check('cancel accepted', del.status === 202);
  const cancelled = await waitFor('cancelled state', async () => {
    const j = (await req('GET', `/jobs/${longId}`)).json;
    return j.state === 'cancelled' && j;
  });
  check('job cancelled, queue freed', cancelled.state === 'cancelled' && (await health()).running === null);

  // quick job completes after cancel (queue really free) + out.mp4 download
  const sub2 = await req('POST', '/jobs?name=quick', makeJobZip('quick', quickScript));
  const done = await waitFor('quick job done', async () => {
    const j = (await req('GET', `/jobs/${sub2.json.id}`)).json;
    return j.state === 'done' && j;
  });
  check('quick job done at 100%', done.progressPct === 100);
  const out = await fetch(`${BASE}/jobs/${sub2.json.id}/out.mp4`);
  check('out.mp4 downloadable', out.status === 200 && (await out.text()) === 'fake-mp4');
  const hist1 = (await req('GET', '/api/status')).json.history;
  check('history recorded finished jobs with download link',
    hist1.some((x) => x.id === sub2.json.id && x.state === 'done' && x.downloadUrl),
    JSON.stringify(hist1.map((x) => x.state)));
  const histDl = await fetch(BASE + hist1.find((x) => x.id === sub2.json.id).downloadUrl);
  check('history download serves out.mp4', histDl.status === 200 && (await histDl.text()) === 'fake-mp4');

  // pause blocks queued start; XSS job name; resume releases
  await req('POST', '/api/pause');
  const xssName = '<script>alert(1)</script>';
  const subP = await req('POST', '/jobs?name=' + encodeURIComponent(xssName),
    makeJobZip('paused', quickScript));
  await sleep(1500);
  const pausedJob = (await req('GET', `/jobs/${subP.json.id}`)).json;
  const stP = (await req('GET', '/api/status')).json;
  check('pause blocks queued job start', pausedJob.state === 'queued' && stP.paused === true &&
    stP.queue.length === 1 && stP.running === null);
  const dash2 = await req('GET', '/');
  check('dashboard HTML contains no raw XSS job name',
    !dash2.text.includes(xssName) && stP.queue[0].name === xssName);
  await req('POST', '/api/resume');
  const resumed = await waitFor('paused job completes after resume', async () => {
    const j = (await req('GET', `/jobs/${subP.json.id}`)).json;
    return j.state === 'done' && j;
  });
  check('resume releases queued job', resumed.state === 'done');

  // restart (idle) + history survives worker restart
  const pidBefore = (await health()).pid;
  const rst = await req('POST', '/api/restart');
  check('restart accepted while idle', rst.status === 202);
  const hRst = await waitFor('worker back after restart (new pid)', async () => {
    const x = await health();
    return x?.ok && x.version === '3.3.0' && x.pid && x.pid !== pidBefore && x;
  });
  const hist2 = (await req('GET', '/api/status')).json.history;
  check('history persisted across worker restart',
    hist2.some((x) => x.id === sub2.json.id) && hist2.some((x) => x.id === subP.json.id),
    `${hist2.length} entries, uptime=${hRst.uptimeSec}s`);
  const clr = await req('POST', '/api/history/clear');
  const hist3 = (await req('GET', '/api/status')).json.history;
  check('history clear works', clr.status === 200 && clr.json.cleared >= 2 && hist3.length === 0);

  // stall watchdog
  const sub3 = await req('POST', '/jobs?name=silent', makeJobZip('silent', silentScript));
  const stalled = await waitFor('stall failure', async () => {
    const j = (await req('GET', `/jobs/${sub3.json.id}`)).json;
    return j.state === 'failed' && j;
  }, 20000);
  check('stall watchdog kills silent job', /stalled/.test(stalled.error || ''), stalled.error);

  // ---- signed update end-to-end via push-update.sh ----
  const workerSrc = fs.readFileSync(path.join(root, 'app/current/worker.mjs'), 'utf8');
  const v301 = path.join(tmp, 'worker-3.0.1.mjs');
  fs.writeFileSync(v301, workerSrc.replace("const VERSION = '3.3.0'", "const VERSION = '3.3.1-test'"));
  const push = spawnSync('bash', [PUSH, v301, '3.3.1-test'], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, WORKER: BASE, NO_PROXY_WORKER: '1' },
  });
  check('push-update.sh signed update installs', push.status === 0 && (await health()).version === '3.3.1-test',
    (push.stdout || '').trim().split('\n').slice(-2).join(' | '));
  check('data preserved across update',
    fs.readFileSync(path.join(root, 'data/keep.txt'), 'utf8') === 'preserve me' &&
    fs.existsSync(path.join(root, 'data/remotion-cache/deadbeefcafe0001/.install-complete')));
  check('previous/ rollback copy saved', fs.existsSync(path.join(root, 'app/previous/worker.mjs')));

  // ---- tampered bundle rejected ----
  const build = spawnSync('bash', [PUSH, v301, '3.3.1-test', '--build-only'], {
    encoding: 'utf8', env: { ...process.env, OUT: path.join(tmp, 'bundle.zip') },
  });
  check('build-only mode works', build.status === 0 && fs.existsSync(path.join(tmp, 'bundle.zip')));
  const tamperDir = path.join(tmp, 'tamper');
  fs.mkdirSync(tamperDir);
  spawnSync('unzip', ['-qo', path.join(tmp, 'bundle.zip'), '-d', tamperDir]);
  fs.appendFileSync(path.join(tamperDir, 'worker.mjs'), '\n// tampered\n');
  spawnSync('zip', ['-qr', path.join(tmp, 'tampered.zip'), '.'], { cwd: tamperDir });
  await req('POST', '/update', fs.readFileSync(path.join(tmp, 'tampered.zip')));
  await sleep(4000);
  const hAfterTamper = await health();
  check('tampered bundle rejected, old version still running',
    hAfterTamper.version === '3.3.1-test' && /UPDATE REJECTED/.test(supLog));

  // ---- bad signature rejected ----
  const sigDir = path.join(tmp, 'badsig');
  fs.mkdirSync(sigDir);
  spawnSync('unzip', ['-qo', path.join(tmp, 'bundle.zip'), '-d', sigDir]);
  const sig = fs.readFileSync(path.join(sigDir, 'manifest.sig'), 'utf8').trim();
  fs.writeFileSync(path.join(sigDir, 'manifest.sig'),
    (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1) + '\n');
  spawnSync('zip', ['-qr', path.join(tmp, 'badsig.zip'), '.'], { cwd: sigDir });
  await req('POST', '/update', fs.readFileSync(path.join(tmp, 'badsig.zip')));
  await sleep(4000);
  check('bad-signature bundle rejected, old version still running',
    (await health()).version === '3.3.1-test' && /SIGNATURE INVALID/.test(supLog));

  // ---- broken signed update rolls back ----
  const broken = path.join(tmp, 'worker-broken.mjs');
  fs.writeFileSync(broken,
    "const VERSION = '3.1.2-test';\nthrow new Error('boom on start');\n");
  const buildBroken = spawnSync('bash', [PUSH, broken, '3.1.2-test', '--build-only'], {
    encoding: 'utf8', env: { ...process.env, OUT: path.join(tmp, 'broken.zip') },
  });
  check('broken bundle builds+signs', buildBroken.status === 0);
  await req('POST', '/update', fs.readFileSync(path.join(tmp, 'broken.zip')));
  const rolled = await waitFor('rollback to 3.3.1-test', async () => {
    if (!/ROLLBACK/.test(supLog)) return null; // old worker still up pre-swap
    const x = await health();
    return x?.version === '3.3.1-test' && x;
  }, 60000);
  check('crashing update rolls back to previous', rolled.version === '3.3.1-test' && /ROLLBACK/.test(supLog));
} catch (e) {
  failed++;
  console.log('FAIL  harness error:', e.message);
} finally {
  sup.kill('SIGTERM');
  await sleep(800);
  try { sup.kill('SIGKILL'); } catch { /* gone */ }
  fs.writeFileSync(path.join(HERE, 'last-run.log'), supLog);
  console.log(`\n${passed} passed, ${failed} failed. Supervisor log: tests/last-run.log`);
  process.exit(failed ? 1 : 0);
}
